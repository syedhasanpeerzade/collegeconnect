'use strict';
/**
 * Idempotent migration runner for the interests/priority-notifications feature.
 * Usage: node database/migrate-interests.js
 * (server.js also runs this automatically on boot.)
 */
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Client } = require('pg');

function getConnectionString() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const { DB_HOST, DB_USER, DB_PASSWORD, DB_NAME, DB_PORT } = process.env;
  if (DB_USER && DB_NAME) {
    return `postgresql://${encodeURIComponent(DB_USER)}:${encodeURIComponent(DB_PASSWORD || '')}@${DB_HOST || 'localhost'}:${DB_PORT || 5432}/${DB_NAME}`;
  }
  return null;
}

async function main() {
  const connectionString = getConnectionString();
  if (!connectionString) throw new Error('DATABASE_URL is not set (and DB_USER/DB_NAME are missing in .env)');
  const ssl = /supabase|neon|render|amazonaws|azure|heroku/i.test(connectionString)
    ? { rejectUnauthorized: false } : false;

  const client = new Client({ connectionString, ssl, connectionTimeoutMillis: 15000 });
  await client.connect();
  try {
    const tableCheck = await client.query(`
      SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'users'
    `);
    if (tableCheck.rows.length === 0) {
      console.log('Migration SKIP: student_interests (base schema not applied yet)');
      return;
    }
    const sql = fs.readFileSync(path.join(__dirname, 'migrate-interests.sql'), 'utf8');
    await client.query(sql);
    console.log('Migration OK: student_interests + notifications.priority/dedupe_key + users.interests_configured');
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('Migration failed:', e.message); process.exit(1); });
} else {
  module.exports = main;
}
