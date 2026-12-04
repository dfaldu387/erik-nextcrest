-- NextCrest migration 090
-- Faster row-level security on properties and every table that checks property access.
--
-- Problem: the policies use can_see_property(<id>) (migration 063). Postgres runs that function once for EVERY row it
-- reads, and each call looks up the user's role in profiles. On the Properties page (158,715 properties) this made
-- search_properties take ~5 s instead of ~0.8 s and property_filter_options ~12.5 s instead of ~0.5 s - over the 8 s
-- statement limit of signed-in users, so the page loaded slowly or failed.
--
-- Fix (the same one migration 079 made for the inbox tables): each policy becomes
--     (SELECT sc_sees_all_accounts()) OR can_see_property(<id>)
-- The (SELECT ...) is evaluated once per query (an InitPlan), not once per row. For admin, data_manager and read_only
-- users it is true, and the per-row function is skipped. For everyone else it is false and the same can_see_property()
-- check as before runs. sc_sees_all_accounts() (migration 079) checks exactly the roles can_see_property() lets see
-- everything, so no user gains or loses access.
--
-- The policies are rewritten in place with ALTER POLICY (their names, commands and roles stay the same). Running this
-- file again changes nothing (policies that already have the wrapper are skipped).
-- Rollback: run the same loop replacing '((SELECT sc_sees_all_accounts()) OR can_see_property(X))' back to
-- 'can_see_property(X)'.

BEGIN;

SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
  r RECORD;
  v_using TEXT;
  v_check TEXT;
  v_pattern CONSTANT TEXT := 'can_see_property\(([a-z_]+)\)';
  v_wrapped CONSTANT TEXT := '((SELECT sc_sees_all_accounts()) OR can_see_property(\1))';
BEGIN
  FOR r IN
    SELECT n.nspname, c.relname, p.polname,
           pg_get_expr(p.polqual, p.polrelid) AS using_expr,
           pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND (coalesce(pg_get_expr(p.polqual, p.polrelid), '') ~ v_pattern
           OR coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') ~ v_pattern)
  LOOP
    v_using := r.using_expr;
    v_check := r.check_expr;
    IF v_using IS NOT NULL AND v_using !~ 'sc_sees_all_accounts' THEN
      v_using := regexp_replace(v_using, v_pattern, v_wrapped, 'g');
      EXECUTE format('ALTER POLICY %I ON %I.%I USING (%s)', r.polname, r.nspname, r.relname, v_using);
    END IF;
    IF v_check IS NOT NULL AND v_check !~ 'sc_sees_all_accounts' THEN
      v_check := regexp_replace(v_check, v_pattern, v_wrapped, 'g');
      EXECUTE format('ALTER POLICY %I ON %I.%I WITH CHECK (%s)', r.polname, r.nspname, r.relname, v_check);
    END IF;
  END LOOP;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
