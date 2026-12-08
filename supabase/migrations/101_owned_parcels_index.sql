-- Check Before Buying: owned parcels per county, fast enough to load.
-- Why: the page filtered properties with ilike on state and county (case-insensitive). That cannot use the existing
-- indexes, so each page scanned all properties (about 3 s per page for one county). Under the signed-in role's 8 s
-- limit the deeper pages failed with a 500 error.
-- What: an index on lower(state), lower(county), id, and owned_parcels_for_county(), which matches case-insensitively
-- with lower() equality so the index can be used. SECURITY INVOKER keeps the existing row-level security.

BEGIN;

CREATE INDEX IF NOT EXISTS idx_properties_lower_state_county_id
  ON properties (lower(state), lower(county), id);

CREATE OR REPLACE FUNCTION owned_parcels_for_county(p_state TEXT, p_county TEXT, p_from INT DEFAULT 0, p_limit INT DEFAULT 1000)
RETURNS SETOF properties
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT p.*
  FROM properties p
  WHERE lower(p.state) = lower(btrim(p_state))
    AND lower(p.county) = lower(btrim(p_county))
  ORDER BY p.id
  OFFSET greatest(p_from, 0)
  LIMIT least(greatest(p_limit, 1), 1000);
$$;

REVOKE ALL ON FUNCTION owned_parcels_for_county(TEXT, TEXT, INT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION owned_parcels_for_county(TEXT, TEXT, INT, INT) TO authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
