-- NextCrest migration 098
-- refresh_skip_owner_base() (migration 096) is now called by the app after each import commit, resume and discard.
-- Two changes so that a refresh cannot block the Skip Trace page or hit the 8-second limit for signed-in users:
--   1. CONCURRENTLY: readers keep using the old list while the new one builds. Needs the unique index on owner_key
--      (idx_skip_owner_base_owner, migration 096), which exists.
--   2. A 120-second statement timeout on the function only.
--
-- Apply with approval. CONCURRENTLY refreshes cannot run inside a transaction block that also changes the view, so this
-- file only redefines the function; it does not refresh the view itself.

BEGIN;

CREATE OR REPLACE FUNCTION refresh_skip_owner_base()
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '120s'
AS $$
  REFRESH MATERIALIZED VIEW CONCURRENTLY skip_owner_base;
$$;

REVOKE ALL ON FUNCTION refresh_skip_owner_base() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION refresh_skip_owner_base() TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
