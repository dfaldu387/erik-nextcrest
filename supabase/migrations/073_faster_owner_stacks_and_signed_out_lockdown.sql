-- NextCrest migration 073
-- 1. A faster owner_stacks().
-- 2. The signed-out role (anon) is revoked from the new tables and functions, as defence in depth.
--
-- 1. owner_stacks() joined every property to the owners table, and the owners table's own row-level rule re-checks the
--    properties for every owner row it returns (about 22,000 extra checks). It took up to 3.4 seconds cold, too close to the
--    8 second limit the authenticated role has. It now groups the properties directly and takes the name and mailing city
--    and state from the owner's first property (the same values the owners table keeps). Same columns, same meaning.
--
-- 2. Supabase grants new tables and functions to anon by default. Row-level security already returned nothing to a
--    signed-out caller, but nothing here is meant for them, so the grants are removed by name.

BEGIN;

CREATE OR REPLACE FUNCTION owner_stacks(p_min_properties INT DEFAULT 2, p_limit INT DEFAULT 200)
RETURNS TABLE (
  owner_key TEXT,
  owner_name TEXT,
  mailing_city TEXT,
  mailing_state TEXT,
  property_count BIGINT,
  county_count BIGINT,
  state_count BIGINT,
  total_acres NUMERIC,
  last_contacted_at TIMESTAMP WITH TIME ZONE,
  skip_traced BOOLEAN
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    p.owner_key,
    (array_agg(p.owner_name ORDER BY p.created_at, p.id))[1] AS owner_name,
    (array_agg(p.mailing_city ORDER BY p.created_at, p.id))[1] AS mailing_city,
    (array_agg(p.mailing_state ORDER BY p.created_at, p.id))[1] AS mailing_state,
    count(*) AS property_count,
    count(DISTINCT (upper(p.state), lower(p.county))) AS county_count,
    count(DISTINCT upper(p.state)) AS state_count,
    coalesce(sum(p.acreage), 0) AS total_acres,
    max(p.last_contacted_at) AS last_contacted_at,
    EXISTS (SELECT 1 FROM skip_trace_results r WHERE r.owner_key = p.owner_key) AS skip_traced
  FROM properties p
  WHERE p.owner_key IS NOT NULL
  GROUP BY p.owner_key
  HAVING count(*) >= greatest(p_min_properties, 2)
  ORDER BY count(*) DESC, p.owner_key
  LIMIT least(greatest(p_limit, 1), 1000)
$$;

REVOKE ALL ON FUNCTION owner_stacks(INT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION owner_stacks(INT, INT) TO authenticated;

-- Functions: only signed-in users.
REVOKE ALL ON FUNCTION skip_trace_status(TEXT[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION skip_trace_status(TEXT[]) TO authenticated;
REVOKE ALL ON FUNCTION skip_trace_candidates(TEXT, TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION skip_trace_candidates(TEXT, TEXT, INT) TO authenticated;
REVOKE ALL ON FUNCTION marketing_platform_import(TEXT, TEXT, TEXT, TEXT, TEXT[], JSONB, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION marketing_platform_import(TEXT, TEXT, TEXT, TEXT, TEXT[], JSONB, BOOLEAN) TO authenticated;
REVOKE ALL ON FUNCTION property_marketing_timeline(UUID, BOOLEAN, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION property_marketing_timeline(UUID, BOOLEAN, INT) TO authenticated;

-- Tables created for the master database.
REVOKE ALL ON owners FROM anon;
REVOKE ALL ON skip_trace_results FROM anon;
REVOKE ALL ON skip_trace_phones FROM anon;
REVOKE ALL ON skip_trace_orders FROM anon;
REVOKE ALL ON skip_trace_order_owners FROM anon;
REVOKE ALL ON skip_trace_imports FROM anon;
REVOKE ALL ON marketing_import_runs FROM anon;
REVOKE ALL ON property_change_history FROM anon;
REVOKE ALL ON activity_logs FROM anon;

COMMIT;

NOTIFY pgrst, 'reload schema';
