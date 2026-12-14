-- DRAFT - NOT APPLIED. Needs explicit approval before running against the live database.
-- Purpose: a read-only Postgres login for Claude to check owned parcels by State + County + APN.
--
-- Scope of this role:
--   * SELECT only, and only the columns needed for the ownership check (no owner names, phones or mailing data).
--   * No access to any other table, no EXECUTE on functions, no write privileges.
--
-- Important: the Supabase MCP connector (.mcp.json) sends SQL through the Management API as the postgres owner,
-- so it does NOT use this role. This role only matters for a direct database connection. The connector's safeguard
-- is the --read-only flag plus the project-scoped token.
--
-- Row-level security: properties has RLS, so this role would see zero rows without a policy. The policy below lets
-- the role read ALL properties (this is an intentional, limited exception). Remove it if that is not wanted.

BEGIN;

-- 1. Role. Password is set separately in the Supabase dashboard (Database > Roles) and never written to this file.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'claude_readonly') THEN
    CREATE ROLE claude_readonly LOGIN NOINHERIT NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END $$;

-- 2. Schema visibility only
GRANT USAGE ON SCHEMA public TO claude_readonly;

-- 3. Column-limited SELECT on properties: only what the owned check needs
REVOKE ALL ON properties FROM claude_readonly;
GRANT SELECT (id, internal_id, state, county, apn_raw, apn_normalized) ON properties TO claude_readonly;

-- 4. RLS policy so the role can read those rows (without this it sees nothing)
DROP POLICY IF EXISTS "claude_readonly can read owned parcel keys" ON properties;
CREATE POLICY "claude_readonly can read owned parcel keys" ON properties
  FOR SELECT TO claude_readonly
  USING (true);

-- 4a. Optional second check: a column grant alone does not block other tables. Confirm none are granted:
--     SELECT table_name FROM information_schema.role_table_grants WHERE grantee = 'claude_readonly';
--     Expected result: only "properties".

-- 5. Make the session read-only by default for this role, and cap runaway queries
ALTER ROLE claude_readonly SET default_transaction_read_only = on;
ALTER ROLE claude_readonly SET statement_timeout = '60s';

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK (run only if the role must be removed):
-- BEGIN;
--   DROP POLICY IF EXISTS "claude_readonly can read owned parcel keys" ON properties;
--   REVOKE ALL ON properties FROM claude_readonly;
--   REVOKE USAGE ON SCHEMA public FROM claude_readonly;
--   DROP ROLE IF EXISTS claude_readonly;
-- COMMIT;
