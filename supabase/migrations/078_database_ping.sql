-- A harmless check the signed-out app can call to tell whether the database is up and set up.
-- It reads nothing: it only reports whether the profiles table exists. This is the one function the signed-out role may run.
CREATE OR REPLACE FUNCTION db_ping()
RETURNS JSONB
LANGUAGE sql
STABLE
AS $$
  SELECT jsonb_build_object('ok', true, 'tables', to_regclass('public.profiles') IS NOT NULL)
$$;

REVOKE ALL ON FUNCTION db_ping() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION db_ping() TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
