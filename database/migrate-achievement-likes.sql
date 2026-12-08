-- =====================================================================
-- CollegeConnect — Achievement Likes Table Migration
-- Idempotent migration for single-heart likes with duplicate prevention
-- =====================================================================

CREATE TABLE IF NOT EXISTS achievement_likes (
  id             SERIAL PRIMARY KEY,
  achievement_id INTEGER NOT NULL REFERENCES achievements(id) ON DELETE CASCADE,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (achievement_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_ach_likes_achievement ON achievement_likes (achievement_id);
CREATE INDEX IF NOT EXISTS idx_ach_likes_user ON achievement_likes (user_id);

-- Deny direct PostgREST access to public client roles; accessed via Express API.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    ALTER TABLE public.achievement_likes ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS collegeconnect_backend_only ON public.achievement_likes;
    CREATE POLICY collegeconnect_backend_only
      ON public.achievement_likes
      AS RESTRICTIVE
      FOR ALL
      TO anon, authenticated
      USING (false)
      WITH CHECK (false);
  END IF;
END $$;
