-- NextCrest migration 122
-- Owned-parcel lookup for the claude.ai connector (owned-parcels-mcp), so the matching rules live in the database
-- and not in the connector's code.
--
-- owned_parcels_lookup(state, county, apns) answers, for each APN sent, whether NextCrest owns it.
--   - APNs are matched with parcel_apn_key() (migration 076), the same key the database stores in apn_normalized.
--   - The county is matched with the same rule as owned_parcels_after() (migration 102): state and county, ignoring case
--     and surrounding spaces.
--   - One row per APN sent, in the order sent. When an APN is not owned, owned is false and the other fields are null.
--
-- Only the service role can call it (the connector runs with the service key). Nothing is written.

BEGIN;

CREATE OR REPLACE FUNCTION owned_parcels_lookup(p_state TEXT, p_county TEXT, p_apns TEXT[])
RETURNS TABLE (
  apn_input TEXT,
  owned BOOLEAN,
  property_id UUID,
  apn_stored TEXT,
  owner_full_name TEXT,
  mailing_address TEXT,
  lp_property_id TEXT
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT
    a.apn AS apn_input,
    (m.id IS NOT NULL) AS owned,
    m.id AS property_id,
    m.apn_raw AS apn_stored,
    m.owner_name AS owner_full_name,
    m.mailing_address,
    m.original_source_id AS lp_property_id
  FROM unnest(p_apns) WITH ORDINALITY AS a(apn, ord)
  LEFT JOIN LATERAL (
    SELECT p.id, p.apn_raw, p.owner_name, p.mailing_address, p.original_source_id
    FROM properties p
    WHERE p.apn_normalized = parcel_apn_key(a.apn)
      AND lower(p.state) = lower(btrim(p_state))
      AND lower(p.county) = lower(btrim(p_county))
    ORDER BY p.id
    LIMIT 1
  ) m ON true
  ORDER BY a.ord;
$$;

REVOKE ALL ON FUNCTION owned_parcels_lookup(TEXT, TEXT, TEXT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION owned_parcels_lookup(TEXT, TEXT, TEXT[]) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
