-- NextCrest migration 124
-- Three fixes to owned_parcels_lookup for the claude.ai connector:
--
-- 1. LP property ID: return landportal_property_id (the actual LP numeric ID stored by migration 076's trigger)
--    instead of internal_id. Falls back to internal_id when landportal_property_id is null.
--
-- 2. Mailing address: for properties imported before mailing_city/state/zip were tracked as separate columns,
--    fall back to the same values in import_fields ('Mail City', 'Mail State', 'Mail Zip').
--
-- 3. Owner name: Land Portal exports names as LAST FIRST MIDDLE in Owner Name(s) / Owner 1 Full Name.
--    When import_fields has the separate 'Owner 1 First Name', 'Owner 1 Middle Name', 'Owner 1 Last Name'
--    columns, reconstruct as FIRST MIDDLE LAST. Otherwise strip doubled names as before.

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

    -- Owner name: reconstruct FIRST MIDDLE LAST from import_fields when available (LP exports LAST FIRST MIDDLE).
    -- Falls back to stripping doubled names ("JOHN SMITH JOHN SMITH" → "JOHN SMITH"), then the raw stored value.
    CASE
      WHEN nullif(trim(coalesce(m.import_fields ->> 'Owner 1 First Name', '')), '') IS NOT NULL
        OR nullif(trim(coalesce(m.import_fields ->> 'Owner 1 Last Name',  '')), '') IS NOT NULL
      THEN nullif(trim(concat_ws(' ',
        nullif(trim(coalesce(m.import_fields ->> 'Owner 1 First Name',  '')), ''),
        nullif(trim(coalesce(m.import_fields ->> 'Owner 1 Middle Name', '')), ''),
        nullif(trim(coalesce(m.import_fields ->> 'Owner 1 Last Name',   '')), '')
      )), '')
      WHEN m.owner_name ~ '^(.+) \1$'
      THEN (regexp_match(m.owner_name, '^(.+) \1$'))[1]
      ELSE m.owner_name
    END AS owner_full_name,

    -- Full mailing address. For older imports the city/state/zip are null in dedicated columns
    -- but still present in import_fields under the original LP column names.
    trim(concat_ws(', ',
      nullif(trim(coalesce(m.mailing_address, '')), ''),
      nullif(trim(coalesce(
        nullif(trim(coalesce(m.mailing_city,  '')), ''),
        nullif(trim(coalesce(m.import_fields ->> 'Mail City', '')), '')
      )), ''),
      nullif(trim(concat_ws(' ',
        nullif(trim(coalesce(
          nullif(trim(coalesce(m.mailing_state, '')), ''),
          nullif(trim(coalesce(m.import_fields ->> 'Mail State', '')), '')
        )), ''),
        nullif(trim(coalesce(
          nullif(trim(coalesce(m.mailing_zip,   '')), ''),
          nullif(trim(coalesce(m.import_fields ->> 'Mail Zip', '')), '')
        )), '')
      )), '')
    )) AS mailing_address,

    -- landportal_property_id is populated by migration 076's trigger from import_fields['propertyID'].
    -- Falls back to internal_id (state_county_apn) when not set.
    coalesce(m.landportal_property_id, m.internal_id) AS lp_property_id

  FROM unnest(p_apns) WITH ORDINALITY AS a(apn, ord)
  LEFT JOIN LATERAL (
    SELECT p.id, p.apn_raw, p.owner_name, p.mailing_address, p.mailing_city, p.mailing_state,
           p.mailing_zip, p.import_fields, p.landportal_property_id, p.internal_id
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
