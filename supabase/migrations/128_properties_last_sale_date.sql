-- NextCrest migration 128
-- Adds properties.last_sale_date, filled from the raw Land Portal import (import_fields). Until now the sale date was
-- only inside import_fields, so the connector and the export screens showed it blank for most parcels (Macon AL: 78 of
-- 1,517 had a value). The value is the latest of the four Land Portal sale dates (current recording, current contract,
-- previous recording, previous contract), the same rule the connector uses. Land Portal dates that are not YYYY-MM-DD
-- are left empty.
--
-- Side effects, handled here:
--   * The change-history trigger only logs owner and mailing fields, and last_sale_date is not one of them, so no history
--     rows are written.
--   * The updated_at trigger is turned off for this update so timestamps are not changed for every parcel, then turned on.
--
-- Applied to production (project czodottvhqxlzwsmovmi) with `supabase db query --remote --yes --file`, after approval.
-- New imports after this migration do not fill last_sale_date automatically; that needs a follow-up trigger or the
-- import code change (not part of this migration).

BEGIN;

-- The backfill touches about 347k rows; the default statement limit is too short for it.
SET LOCAL statement_timeout = '15min';

ALTER TABLE properties ADD COLUMN IF NOT EXISTS last_sale_date DATE;

ALTER TABLE properties DISABLE TRIGGER update_properties_updated_at;

UPDATE properties p
SET last_sale_date = (
  SELECT max(x.d)
  FROM (
    SELECT CASE WHEN trim(v) ~ '^\d{4}-\d{2}-\d{2}$' THEN trim(v)::date END AS d
    FROM unnest(ARRAY[
      p.import_fields ->> 'Current Sale Recording Date',
      p.import_fields ->> 'Current Sale Contract Date',
      p.import_fields ->> 'Prev Sale Recording Date',
      p.import_fields ->> 'Prev Sale Contract Date'
    ]) AS t(v)
  ) x
)
WHERE p.import_fields IS NOT NULL
  AND p.last_sale_date IS DISTINCT FROM (
    SELECT max(x.d)
    FROM (
      SELECT CASE WHEN trim(v) ~ '^\d{4}-\d{2}-\d{2}$' THEN trim(v)::date END AS d
      FROM unnest(ARRAY[
        p.import_fields ->> 'Current Sale Recording Date',
        p.import_fields ->> 'Current Sale Contract Date',
        p.import_fields ->> 'Prev Sale Recording Date',
        p.import_fields ->> 'Prev Sale Contract Date'
      ]) AS t(v)
    ) x
  );

ALTER TABLE properties ENABLE TRIGGER update_properties_updated_at;

COMMIT;

NOTIFY pgrst, 'reload schema';
