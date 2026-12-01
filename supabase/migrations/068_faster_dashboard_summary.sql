-- NextCrest migration 068
-- Faster dashboard_summary(). The dashboard call was failing with HTTP 500 because it can take longer than the 8 second
-- statement limit the "authenticated" role has, especially when the database cache is cold.
--
-- Why it was slow: the function read the properties table twice, and with row-level security each read ran the per-row
-- check can_see_property(id) on every property (about 24,000 calls each time), even for admins who may see everything.
--
-- What changes (same result, same visibility rules):
--   1. can_see_all_properties(): the role part of can_see_property (admin, data manager, read-only see every property),
--      as its own function, so it can be evaluated once per call instead of once per row.
--   2. dashboard_summary() reads the table once, and filters with the same rule as the properties row-level policy:
--        (can see everything) OR can_see_property(id)
--      The first part is evaluated once, so for those roles the per-row check is skipped. Marketing users still get
--      exactly the properties linked to their SmarterContact accounts.
--   The function returns only counts, and runs with the owner's rights so it can apply the rule itself (the table's
--   own row-level security is what the rule above reproduces). Who may call it is unchanged.

BEGIN;

CREATE OR REPLACE FUNCTION can_see_all_properties()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = auth.uid() AND p.role IN ('admin', 'data_manager', 'read_only')
  );
$$;

GRANT EXECUTE ON FUNCTION can_see_all_properties() TO authenticated;

CREATE OR REPLACE FUNCTION dashboard_summary()
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH p AS MATERIALIZED (
    SELECT
      state,
      COALESCE(county, '') AS county,
      app_marketing_status(marketing_status, total_contacts, last_contacted_at) AS status,
      GREATEST(COALESCE(total_contacts, 0), 0) AS contacts,
      (marketing_status = 'responded') AS responded
    FROM properties
    WHERE (SELECT can_see_all_properties()) OR can_see_property(id)
  ),
  totals AS (
    SELECT
      COUNT(*) AS total,
      COUNT(*) FILTER (WHERE status = 'never_marketed') AS never_marketed,
      COUNT(*) FILTER (WHERE status LIKE 'contacted%') AS contacted,
      COUNT(*) FILTER (WHERE status = 'followup_due') AS followup_due,
      COUNT(*) FILTER (WHERE status = 'rehit_due') AS rehit_due,
      COUNT(*) FILTER (WHERE status = 'wrong_number') AS wrong_number,
      COUNT(*) FILTER (WHERE status = 'opted_out') AS opted_out,
      COUNT(*) FILTER (WHERE responded) AS responded,
      COUNT(*) FILTER (WHERE contacts >= 1) AS reached_1,
      COUNT(*) FILTER (WHERE contacts >= 2) AS reached_2,
      COUNT(*) FILTER (WHERE contacts >= 3) AS reached_3
    FROM p
  ),
  c AS (
    SELECT state, county, COUNT(*) AS records, COUNT(*) FILTER (WHERE contacts > 0) AS texted
    FROM p
    GROUP BY state, county
  )
  SELECT jsonb_build_object(
    'total', t.total,
    'never_marketed', t.never_marketed,
    'contacted', t.contacted,
    'followup_due', t.followup_due,
    'rehit_due', t.rehit_due,
    'wrong_number', t.wrong_number,
    'opted_out', t.opted_out,
    'responded', t.responded,
    'reached_1', t.reached_1,
    'reached_2', t.reached_2,
    'reached_3', t.reached_3,
    'counties', COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object('state', c.state, 'county', c.county, 'records', c.records, 'texted', c.texted)
          ORDER BY c.state, c.county
        )
        FROM c
      ),
      '[]'::jsonb
    )
  )
  FROM totals t;
$$;

GRANT EXECUTE ON FUNCTION dashboard_summary() TO anon, authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
