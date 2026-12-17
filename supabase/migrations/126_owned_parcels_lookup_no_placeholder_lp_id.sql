-- NextCrest migration 126
-- Follow-up to migration 125, for the claude.ai connector. Migrations 124 and 125 returned internal_id (for example
-- "FL-FLAGLER-2113300000010200000") as lp_property_id when a parcel had no Land Portal property ID. That string is our
-- own key, not a Land Portal ID, so it looked like a real ID in the connector output. Flagler has 91 such parcels.
-- This version returns only the real Land Portal ID, or null when the parcel has none.
-- Everything else (owner name, mailing address, APN matching) is the same as migration 125.
--
-- NOT APPLIED. Apply to production (project czodottvhqxlzwsmovmi) only after approval, with
-- `supabase db query --remote --file`, the same way as migration 125.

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

    -- Owner name: the full owner name as imported, co-owners kept (e.g. "Thomas Natanza, Thomas Natanza Josiah").
    -- The Owner 1 first/middle/last columns are not used here: Land Portal sometimes cuts them short or puts them in
    -- a different order, and rebuilding from them dropped co-owners. A doubled name ("JOHN SMITH JOHN SMITH") is cleaned.
    CASE
      WHEN m.owner_name ~ '^(.+) \1$'
      THEN (regexp_match(m.owner_name, '^(.+) \1$'))[1]
      ELSE nullif(trim(coalesce(m.owner_name, '')), '')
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

    -- The real Land Portal property ID only (landportal_property_id, from import_fields['propertyID']). No fallback:
    -- internal_id is our own key and is never a Land Portal ID. Null when the parcel has no Land Portal ID.
    nullif(trim(coalesce(m.landportal_property_id, '')), '') AS lp_property_id

  FROM unnest(p_apns) WITH ORDINALITY AS a(apn, ord)
  LEFT JOIN LATERAL (
    SELECT p.id, p.apn_raw, p.owner_name, p.mailing_address, p.mailing_city, p.mailing_state,
           p.mailing_zip, p.import_fields, p.landportal_property_id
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
