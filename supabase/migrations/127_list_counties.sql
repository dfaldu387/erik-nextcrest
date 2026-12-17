-- NextCrest migration 127
-- Lightweight county list for the claude.ai connector and the local MCP server. get_market_summary() (migration 095)
-- builds a full market summary and now times out on the database (statement timeout) as the data has grown. This
-- function only counts parcels per state and county, so the connector's list_counties tool stays fast.
-- It runs with the caller's rights (SECURITY INVOKER), so row-level security still applies.
--
-- Applied to production (project czodottvhqxlzwsmovmi) with `supabase db query --remote --file`, after approval.

BEGIN;

CREATE OR REPLACE FUNCTION list_counties()
RETURNS TABLE (
  state   TEXT,
  county  TEXT,
  parcels BIGINT
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
SET statement_timeout = '60s'
AS $$
  SELECT p.state, p.county, count(*)::BIGINT AS parcels
  FROM properties p
  WHERE p.state IS NOT NULL AND p.county IS NOT NULL
  GROUP BY p.state, p.county
  ORDER BY p.state, p.county;
$$;

REVOKE ALL ON FUNCTION list_counties() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION list_counties() TO authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
