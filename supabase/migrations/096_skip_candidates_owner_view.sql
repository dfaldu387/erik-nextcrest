-- NextCrest migration 096
-- Skip Trace "Find owners" timed out (statement timeout, 8 s for the authenticated role). skip_trace_candidates (070)
-- built the owner list from every property on each call, with a count per owner, so it took 8-15 s.
--
-- Fix: the owner list (one row per owner, the property shown for it, and how many properties the owner has) is kept in
-- the materialized view skip_owner_base. It is refreshed after imports (refresh_skip_owner_base). Each owner's trace
-- status is still read live from skip_trace_results and skip_trace_order_owners, so an owner who was just traced or ordered
-- shows as traced/pending at once. That keeps the duplicate-payment guard exact.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE MATERIALIZED VIEW IF NOT EXISTS skip_owner_base AS
  SELECT DISTINCT ON (p.owner_key)
    p.owner_key,
    upper(p.state) AS state_u,
    lower(p.county) AS county_l,
    p.owner_name, p.mailing_address, p.mailing_city, p.mailing_state, p.mailing_zip,
    p.id AS property_id, p.apn_raw AS apn, p.address AS property_address, p.city AS property_city,
    p.state AS property_state, p.zip_code AS property_zip, p.county, p.acreage AS acres,
    (SELECT count(*) FROM properties x WHERE x.owner_key = p.owner_key) AS owner_properties
  FROM properties p
  WHERE p.owner_key IS NOT NULL
    AND btrim(coalesce(p.mailing_city, '')) <> ''
    AND btrim(coalesce(p.mailing_state, '')) <> ''
    AND btrim(coalesce(p.mailing_zip, '')) <> ''
  ORDER BY p.owner_key, p.acreage DESC NULLS LAST, p.id
WITH DATA;

CREATE UNIQUE INDEX IF NOT EXISTS idx_skip_owner_base_owner ON skip_owner_base (owner_key);
CREATE INDEX IF NOT EXISTS idx_skip_owner_base_county ON skip_owner_base (state_u, county_l);

-- Called by the app after an import commits (and after a discard), so new owners appear.
CREATE OR REPLACE FUNCTION refresh_skip_owner_base()
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  REFRESH MATERIALIZED VIEW skip_owner_base;
$$;

REVOKE ALL ON FUNCTION refresh_skip_owner_base() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION refresh_skip_owner_base() TO authenticated;

REVOKE ALL ON skip_owner_base FROM anon, authenticated;

CREATE OR REPLACE FUNCTION skip_trace_candidates(p_state TEXT DEFAULT NULL, p_county TEXT DEFAULT NULL, p_limit INT DEFAULT 2000)
RETURNS TABLE (
  owner_key TEXT,
  owner_name TEXT,
  mailing_address TEXT,
  mailing_city TEXT,
  mailing_state TEXT,
  mailing_zip TEXT,
  property_id UUID,
  apn TEXT,
  property_address TEXT,
  property_city TEXT,
  property_state TEXT,
  property_zip TEXT,
  county TEXT,
  acres NUMERIC,
  owner_properties BIGINT,
  skip_status TEXT,
  total_owners BIGINT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH traced AS (SELECT DISTINCT r.owner_key FROM skip_trace_results r),
  pending AS (
    SELECT DISTINCT oo.owner_key
    FROM skip_trace_order_owners oo JOIN skip_trace_orders o ON o.id = oo.order_id
    WHERE NOT o.test_mode AND o.created_at > now() - interval '14 days'
  ),
  scoped AS (
    SELECT b.*,
      CASE WHEN t.owner_key IS NOT NULL THEN 'traced'
           WHEN pd.owner_key IS NOT NULL THEN 'pending'
           ELSE 'new' END AS skip_status
    FROM skip_owner_base b
    LEFT JOIN traced t ON t.owner_key = b.owner_key
    LEFT JOIN pending pd ON pd.owner_key = b.owner_key
    WHERE (p_state IS NULL OR b.state_u = upper(p_state))
      AND (p_county IS NULL OR b.county_l = lower(p_county))
  )
  SELECT c.owner_key, c.owner_name, c.mailing_address, c.mailing_city, c.mailing_state, c.mailing_zip, c.property_id, c.apn,
         c.property_address, c.property_city, c.property_state, c.property_zip, c.county, c.acres, c.owner_properties, c.skip_status,
         count(*) OVER () AS total_owners
  FROM scoped c
  ORDER BY (c.skip_status = 'new') DESC, c.owner_properties DESC, c.owner_key
  LIMIT least(greatest(p_limit, 1), 5000)
$$;

GRANT EXECUTE ON FUNCTION skip_trace_candidates(TEXT, TEXT, INT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
