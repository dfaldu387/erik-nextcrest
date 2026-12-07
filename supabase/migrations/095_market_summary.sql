-- NextCrest migration 095
-- Data Purchases built each county market in the browser from every property (about 347,000 rows), so the page waited for
-- the whole download. get_market_summary() returns one row per county with the figures the page needs, computed in one
-- pass in the database. The label and the next re-hit date are still built by the app from these figures, as before.
--
-- Rules match src/lib/metrics.ts buildMarkets(): a market is a state + county; acres are floor(min) to ceil(max); a
-- record counts as contacted when times contacted > 0; responded counts every record marked responded in the county;
-- the re-hit window is 90 days from the most recent contact that is still inside it.

BEGIN;

CREATE OR REPLACE FUNCTION get_market_summary()
RETURNS TABLE (
  state TEXT,
  county TEXT,
  record_count INT,
  acres_min INT,
  acres_max INT,
  purchased_at TIMESTAMPTZ,
  total_contacts BIGINT,
  contacted_count INT,
  responded_count INT,
  since_contact_count INT,
  max_days_in_window INT
)
LANGUAGE sql
STABLE
AS $$
  WITH base AS (
    SELECT p.state,
           coalesce(p.county, '') AS county,
           coalesce(p.acreage, 0) AS acres,
           coalesce(p.first_acquired_at, p.created_at) AS acquired_at,
           coalesce(p.total_contacts, 0) AS contacts,
           (p.marketing_status = 'responded') AS responded,
           floor(extract(epoch FROM (now() - p.last_contacted_at)) / 86400)::int AS since_days
    FROM properties p
  )
  SELECT b.state,
         b.county,
         count(*)::int,
         floor(min(b.acres))::int,
         ceil(max(b.acres))::int,
         min(b.acquired_at),
         sum(b.contacts)::bigint,
         count(*) FILTER (WHERE b.contacts > 0)::int,
         count(*) FILTER (WHERE b.responded)::int,
         count(*) FILTER (WHERE b.contacts > 0 AND b.since_days IS NOT NULL)::int,
         max(b.since_days) FILTER (WHERE b.contacts > 0 AND b.since_days IS NOT NULL AND b.since_days < 90)::int
  FROM base b
  GROUP BY b.state, b.county
  ORDER BY b.state, b.county;
$$;

GRANT EXECUTE ON FUNCTION get_market_summary() TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
