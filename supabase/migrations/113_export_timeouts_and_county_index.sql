-- NextCrest migration 113
-- The Data Import export screen timed out: property_filter_options (the county list) returned HTTP 500, and the county
-- record load was slow. The signed-in role has an 8 second statement limit, so these functions were cut off.
-- What:
--   1. A 120 second limit on property_filter_options and export_properties_page (the same fix as migrations 099 and 106).
--   2. An index on properties (state, county, id), so the county-only export load reads by county without a full scan.
--      The export query compares state and county exactly, which the older lower() index (migration 101) does not serve.
-- No data changes. Rollback: ALTER FUNCTION ... RESET statement_timeout; DROP INDEX IF EXISTS idx_properties_state_county_id;

ALTER FUNCTION property_filter_options() SET statement_timeout = '120s';
ALTER FUNCTION export_properties_page(TEXT, TEXT, TEXT, TEXT, TEXT[], TEXT, UUID, INT) SET statement_timeout = '120s';

SET statement_timeout = '600s';
CREATE INDEX IF NOT EXISTS idx_properties_state_county_id ON properties (state, county, id);

NOTIFY pgrst, 'reload schema';
