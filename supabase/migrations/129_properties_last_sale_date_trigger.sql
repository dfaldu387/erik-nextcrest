-- NextCrest migration 129
-- Keeps properties.last_sale_date filled for new and changed imports. Migration 128 backfilled the existing rows from
-- import_fields; this trigger does the same whenever import_fields is written, so new Land Portal imports get the date too.
-- The rule is the same as migration 128: the latest valid YYYY-MM-DD of the four Land Portal sale dates.
--
-- Applied to production (project czodottvhqxlzwsmovmi) with `supabase db query --remote --yes --file`, after approval.

BEGIN;

CREATE OR REPLACE FUNCTION set_property_last_sale_date()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.import_fields IS NULL THEN
    NEW.last_sale_date := NULL;
  ELSE
    NEW.last_sale_date := (
      SELECT max(x.d)
      FROM (
        SELECT CASE WHEN trim(v) ~ '^\d{4}-\d{2}-\d{2}$' THEN trim(v)::date END AS d
        FROM unnest(ARRAY[
          NEW.import_fields ->> 'Current Sale Recording Date',
          NEW.import_fields ->> 'Current Sale Contract Date',
          NEW.import_fields ->> 'Prev Sale Recording Date',
          NEW.import_fields ->> 'Prev Sale Contract Date'
        ]) AS t(v)
      ) x
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_properties_last_sale_date ON properties;
CREATE TRIGGER trg_properties_last_sale_date
  BEFORE INSERT OR UPDATE OF import_fields ON properties
  FOR EACH ROW EXECUTE FUNCTION set_property_last_sale_date();

COMMIT;

NOTIFY pgrst, 'reload schema';
