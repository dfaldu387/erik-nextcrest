-- NextCrest migration 084
-- Import duplicate check in the database: which of these parcels do we already own?
--
-- Why: the import review decided "already owned" by loading EVERY property into the browser first (about 100 requests of
-- 100 rows, each with phone and owner joins), then looking each file row up in that list. On a large database those
-- requests time out (HTTP 500) and the import cannot start until all of them have finished.
--
-- What this adds: import_existing_parcels(p_parcels) takes the parcels of the file, as JSON rows of
-- [state, county, apn], and returns only the ones that are already stored, with the date they were acquired. The browser
-- sends the file's parcels in batches of a few thousand instead of reading the table.
--
-- Same answer as the browser's check (src/lib/duplicates.ts matchKey): state upper-cased, county lower-cased and
-- trimmed, APN normalized by parcel_apn_key() (separators removed, upper-cased, leading zeros kept). The lookup is by the
-- existing unique index properties_state_county_apn_key, so each parcel is one index probe.
--
-- Visibility is unchanged: the function runs with the caller's own rights (SECURITY INVOKER), so row-level security on
-- properties applies exactly as it does when the browser reads the table. Nothing is written.

BEGIN;

CREATE OR REPLACE FUNCTION import_existing_parcels(p_parcels JSONB)
RETURNS TABLE (k_state TEXT, k_county TEXT, k_apn TEXT, acquired_at TEXT)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH wanted AS (
    SELECT DISTINCT
      upper(btrim(e ->> 0)) AS s,
      lower(btrim(e ->> 1)) AS c,
      parcel_apn_key(e ->> 2) AS a
    FROM jsonb_array_elements(p_parcels) AS e
  )
  SELECT
    w.s,
    w.c,
    w.a,
    -- Written the way PostgREST writes a timestamp (ISO 8601), so the date shown for an owned parcel is the same as before.
    to_json(coalesce(p.first_acquired_at, p.created_at)) #>> '{}'
  FROM wanted w
  JOIN properties p
    ON upper(p.state) = w.s
   AND lower(p.county) = w.c
   AND p.apn_normalized = w.a
  WHERE w.a IS NOT NULL
    AND w.s <> '' AND w.c <> ''
    AND p.apn_normalized IS NOT NULL AND p.apn_normalized <> ''
    AND p.state IS NOT NULL AND p.county IS NOT NULL;
$$;

REVOKE ALL ON FUNCTION import_existing_parcels(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION import_existing_parcels(JSONB) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
