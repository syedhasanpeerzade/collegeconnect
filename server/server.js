'use strict';
const path = require('path');
const fs = require('fs');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const morgan = require('morgan');
const { Client } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { errorHandler } = require('./middleware/errorHandler');

const app = express();

app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: false, // static site loads its own scripts
  crossOriginResourcePolicy: { policy: 'same-site' },
}));
app.use(cors({ origin: process.env.CORS_ORIGIN || true, credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
if (process.env.NODE_ENV !== 'test') app.use(morgan('dev'));

// Redirect legacy /myspace or /myspace.html to /dashboard.html
app.get(['/myspace', '/myspace.html'], (req, res) => res.redirect(301, '/dashboard.html'));
// Redirect removed /feed or /feed.html to /dashboard.html
app.get(['/feed', '/feed.html'], (req, res) => res.redirect(301, '/dashboard.html'));

// Static frontend
const clientDir = path.join(__dirname, '..', 'client');
app.use(express.static(clientDir, {
  extensions: ['html'],
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html') || filePath.endsWith('.js') || filePath.endsWith('.css')) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
  },
}));
app.get('/vendor/jsqr.js', (_req, res) => res.sendFile(require.resolve('jsqr')));
// Uploaded files served as static attachments (never executed)
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html') || filePath.endsWith('.js')) {
      res.setHeader('Content-Type', 'text/plain'); // neutralize uploaded scripts
    }
  },
}));

// API routes
app.use('/api/auth', require('./routes/authRoutes'));
app.use('/api/events', require('./routes/eventRoutes'));
app.use('/api/events', require('./routes/adminEventRoutes'));
app.use('/api/clubs', require('./routes/clubRoutes'));
app.use('/api/complaints', require('./routes/complaintRoutes'));
app.use('/api/announcements', require('./routes/announcementRoutes'));
app.use('/api/notifications', require('./routes/notificationRoutes'));
app.use('/api/interests', require('./routes/interestRoutes'));
app.use('/api/latest-results', require('./routes/latestResultsRoutes'));
app.use('/api/achievements', require('./routes/achievementRoutes'));
app.use('/api/qr', require('./routes/qrRoutes'));
// Bulk historical import (admin only). Mounted before /api/admin so
// /api/admin/import/* can never be shadowed by another admin route.
app.use('/api/admin/import', require('./routes/importRoutes'));
app.use('/api/admin', require('./routes/adminRoutes'));
app.use('/api/admin/content', require('./routes/adminContentRoutes'));
// Social layer (feed, posts, likes, comments, follows, polls, communities)
app.use('/api/social', require('./routes/socialRoutes'));
app.use('/api/reports', require('./routes/reportRoutes'));
// Event Ticketing system (two-sided: student tickets, coordinator verification, admin management)
app.use('/api/tickets', require('./routes/ticketRoutes'));
// Spec-compliant path aliases (event-requests, my-registrations, my-club-applications)
app.use('/api', require('./routes/specAliasRoutes'));

app.get('/api/health', async (_req, res) => {
  let dbStatus = 'unknown';
  let dbError = null;
  try {
    const db = require('./config/db');
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('Database connection probe timed out (5s)')), 5000));
    await Promise.race([db.query('SELECT 1'), timeout]);
    dbStatus = 'connected';
  } catch (err) {
    dbStatus = 'disconnected';
    dbError = err.message;
  }
  res.json({
    success: true,
    message: 'CollegeConnect API is running',
    data: {
      time: new Date().toISOString(),
      database: dbStatus,
      ...(dbError ? { databaseError: dbError } : {}),
    },
  });
});

// 404 for unknown API routes
app.use('/api', (req, res) => res.status(404).json({ success: false, message: 'API route not found' }));
// 404 for unknown pages -> friendly page
app.use((req, res) => res.status(404).sendFile(path.join(clientDir, '404.html')));

app.use(errorHandler);

async function runBootMigrations() {
  // Build a connection string from DATABASE_URL or DB_* vars (same logic as db.js)
  function buildConnStr() {
    if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
    const { DB_HOST, DB_USER, DB_PASSWORD, DB_NAME, DB_PORT } = process.env;
    if (DB_USER && DB_NAME) {
      return `postgresql://${encodeURIComponent(DB_USER)}:${encodeURIComponent(DB_PASSWORD || '')}@${DB_HOST || 'localhost'}:${DB_PORT || 5432}/${DB_NAME}`;
    }
    return null;
  }

  const connectionString = buildConnStr();
  if (!connectionString) throw new Error('No database connection string configured.');

  const needsSsl = /supabase|neon|render|amazonaws|azure|heroku/i.test(connectionString);

  // Retry connection up to 4 times with backoff (handles Supabase cold-start TLS drops)
  async function connectWithRetry(attempts = 4, delayMs = 3000) {
    for (let i = 1; i <= attempts; i++) {
      const client = new Client({
        connectionString,
        ssl: needsSsl ? { rejectUnauthorized: false } : false,
        connectionTimeoutMillis: 20000,
      });
      try {
        await client.connect();
        return client; // success
      } catch (err) {
        const isRetryable = /ECONNRESET|TLS|socket disconnected|timeout|ECONNREFUSED|ENOTFOUND/i.test(err.message);
        if (i < attempts && isRetryable) {
          console.log(`[Migration] Connection attempt ${i}/${attempts} failed (${err.message}). Retrying in ${delayMs / 1000}s...`);
          await new Promise(res => setTimeout(res, delayMs));
          delayMs = Math.min(delayMs * 2, 10000); // exponential backoff, cap at 10s
        } else {
          throw err;
        }
      }
    }
  }

  // Use ONE shared client for all migrations to avoid cold-start connection storms.
  const client = await connectWithRetry();

  const sqlFiles = [
    { name: 'social',                  file: '../database/migrate-social.sql',                  checkTable: 'users' },
    { name: 'reports',                 file: '../database/migrate-reports.sql',                 checkTable: 'users' },
    { name: 'import',                  file: '../database/migrate-import.sql',                  checkTable: 'events' },
    { name: 'achievement-winners',     file: '../database/migrate-achievement-winners.sql',     checkTable: 'achievement_winners' },
    { name: 'achievement-management',  file: '../database/migrate-achievement-management.sql',  checkTable: 'achievements' },
    { name: 'achievement-likes',       file: '../database/migrate-achievement-likes.sql',       checkTable: 'achievements' },
    { name: 'ticketing',               file: '../database/migrate-ticketing.sql',               checkTable: 'event_registrations' },
  ];

  try {
    for (const m of sqlFiles) {
      // Skip migration if the prerequisite table doesn't exist yet
      const { rows } = await client.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=$1`,
        [m.checkTable]
      );
      if (rows.length === 0) {
        console.log(`Migration SKIP: ${m.name} (base schema not applied yet)`);
        continue;
      }
      const sql = fs.readFileSync(path.join(__dirname, m.file), 'utf8');
      await client.query(sql);
      console.log(`Migration OK: ${m.name}`);
    }

    // Ticketing backfill (needs JS logic): run only if event_tickets table now exists
    const { rows: ticketCheck } = await client.query(
      `SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='event_tickets'`
    );
    if (ticketCheck.length > 0) {
      const crypto = require('crypto');
      const { rows: unbackfilled } = await client.query(`
        SELECT r.id AS reg_id, r.event_id, r.student_id, r.status, r.registered_at
        FROM event_registrations r
        LEFT JOIN event_tickets t ON t.registration_id = r.id
        WHERE t.id IS NULL
      `);
      for (const r of unbackfilled) {
        const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
        const code = `CC-TKT-${r.event_id}-${r.reg_id}-${rand}`;
        const ticketStatus = r.status === 'CANCELLED' ? 'CANCELLED' : 'VALID';
        await client.query(`
          INSERT INTO event_tickets (ticket_code, registration_id, event_id, student_id, status, qr_code_data, created_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7)
          ON CONFLICT (registration_id) DO NOTHING
        `, [code, r.reg_id, r.event_id, r.student_id, ticketStatus, code, r.registered_at || new Date()]);
      }
      if (unbackfilled.length > 0) {
        console.log(`Migration OK: ticketing backfill (${unbackfilled.length} tickets)`);
      }
    }
  } finally {
    await client.end();
  }
}
app.runBootMigrations = runBootMigrations;

// PORT=0 (or blank) from the host environment falls back to 3000
const PORT = parseInt(process.env.PORT, 10) || 3000;
if (require.main === module) {
  // Idempotent schema migrations MUST run sequentially before the app boots.
  // Each runner exposes its migration function/promise.
  (async () => {
    try {
      await runBootMigrations();
      console.log('Boot migrations applied successfully.');
    } catch (e) {
      console.error('Boot migration warning:', e.message);
      if (/ENOTFOUND|tenant.*not found|timeout|ECONNREFUSED|ECONNRESET|TLS|socket disconnected/i.test(e.message)) {
        console.warn('--------------------------------------------------');
        console.warn('[Database] Supabase database appears unreachable or paused.');
        console.warn('[Database] Free-tier Supabase projects are automatically paused after 7 days of inactivity.');
        console.warn('[Database] Log in to https://app.supabase.com and click "Restore/Resume project" to restore database access.');
        console.warn('[Database] Server is continuing boot so frontend and API services remain accessible.');
        console.warn('--------------------------------------------------');
      } else {
        console.warn('[Database] The server will continue starting, but database queries may fail until connectivity is resolved.');
      }
    }
    const server = app.listen(PORT, () => {
      console.log(`CollegeConnect running at ${process.env.APP_URL || `http://localhost:${PORT}`} (port ${PORT})`);
    });
    const shutdown = (signal) => {
      console.log(`Received ${signal}, shutting down server on port ${PORT}...`);
      server.close(async () => {
        try { await require('./config/db').end(); } catch (_e) {}
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 5000).unref();
    };
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`Port ${PORT} is already in use. Stop the other program using it (or set PORT=3001 in .env) and run again.`);
        process.exit(1);
      }
      throw err;
    });
  })();
}

module.exports = app;
