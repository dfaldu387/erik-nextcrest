-- NextCrest migration 123
-- Three fixes to owned_parcels_lookup for the claude.ai connector:
--
-- 1. Full mailing address: mailing_city, mailing_state, mailing_zip are stored in separate columns;
--    the previous version returned only mailing_address (street). Now returns a single concatenated
--    string: "123 Main St, Springfield, OH 45501".
--
-- 2. LP property ID: original_source_id is never populated from Land Portal CSV imports, so it was
--    always null. Replaced with internal_id (state_county_apn composite key) which is always set.
--
-- 3. Owner name deduplication: some LP exports store names doubled ("JOHN SMITH JOHN SMITH"). A
--    regex check strips the repeated half so the name reads correctly.

BEGIN;

CREATE OR REPLACE FUNCTION owned_parcels_lookup(p_state TEXT, p_county TEXT, p_apns TEXT[])
RETURNS TABLE (
  apn_input       TEXT,
  owned           BOOLEAN,
  property_id     UUID,
  apn_stored      TEXT,
  owner_full_name TEXT,
  mailing_address TEXT,
  lp_property_id  TEXT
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

    -- Strip doubled owner names: "JOHN SMITH JOHN SMITH" → "JOHN SMITH"
    CASE
      WHEN m.owner_name ~ '^(.+) \1$'
      THEN (regexp_match(m.owner_name, '^(.+) \1$'))[1]
      ELSE m.owner_name
    END AS owner_full_name,

    -- Full mailing address: "123 Main St, Springfield, OH 45501"
    trim(concat_ws(', ',
      nullif(trim(coalesce(m.mailing_address, '')), ''),
      nullif(trim(coalesce(m.mailing_city, '')),    ''),
      nullif(trim(concat_ws(' ',
        nullif(trim(coalesce(m.mailing_state, '')), ''),
        nullif(trim(coalesce(m.mailing_zip,   '')), '')
      )), '')
    )) AS mailing_address,

    -- internal_id (state_county_apn) is always set; original_source_id is never populated from LP imports
    m.internal_id AS lp_property_id

  FROM unnest(p_apns) WITH ORDINALITY AS a(apn, ord)
  LEFT JOIN LATERAL (
    SELECT p.id, p.apn_raw, p.owner_name, p.mailing_address, p.mailing_city, p.mailing_state,
           p.mailing_zip, p.original_source_id, p.internal_id
    FROM properties p
    WHERE p.apn_normalized = parcel_apn_key(a.apn)
      AND lower(p.state)  = lower(btrim(p_state))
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
