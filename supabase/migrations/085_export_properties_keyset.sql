-- NextCrest migration 085
-- Fixes the HTTP 500 on the Properties "Export CSV" button.
--
-- Root cause: the export read search_properties (migration 056) page after page with OFFSET. Every page rebuilt the whole
-- filtered set, counted it (COUNT(*) OVER ()) and sorted it before skipping the earlier pages, so each page was slower
-- than the last. Past roughly 8,800 rows a page ran longer than the 8 second statement timeout of the authenticated role
-- (migration 073) and PostgREST answered HTTP 500 ("canceling statement due to statement timeout").
--
-- export_properties_page reads the same filtered set in primary-key order, "id greater than the last id seen", with no
-- count and no deep OFFSET, so every page costs the same however far into the export it is. The filters are the same as
-- search_properties so the file matches the list on screen. It also returns the property (situs) address and the owner's
-- mailing address as separate columns, every phone number, and the data source.
--
-- SECURITY INVOKER (the default): row-level security on properties still applies to the caller.
-- Rollback: DROP FUNCTION export_properties_page(TEXT, TEXT, TEXT, TEXT, TEXT[], TEXT, UUID, INT);

BEGIN;

-- Live database: give up quickly if a table is locked by app traffic (retry later), but allow time for index builds/backfill.
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '15min';

CREATE OR REPLACE FUNCTION export_properties_page(
  p_search TEXT DEFAULT NULL,
  p_status TEXT DEFAULT NULL,
  p_state TEXT DEFAULT NULL,
  p_county TEXT DEFAULT NULL,
  p_zips TEXT[] DEFAULT NULL,
  p_account_id TEXT DEFAULT NULL,
  p_after UUID DEFAULT NULL,
  p_limit INT DEFAULT 1000
)
RETURNS TABLE (
  id UUID,
  apn TEXT,
  owner_name TEXT,
  owner_type TEXT,
  property_address TEXT,
  property_city TEXT,
  state TEXT,
  county TEXT,
  zip_code TEXT,
  mailing_address TEXT,
  mailing_city TEXT,
  mailing_state TEXT,
  mailing_zip TEXT,
  acres NUMERIC,
  status TEXT,
  marketing_status TEXT,
  total_contacts INT,
  last_contacted_at TIMESTAMPTZ,
  first_acquired_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ,
  source TEXT,
  phones TEXT[]
)
LANGUAGE plpgsql
STABLE
AS $$
#variable_conflict use_column
DECLARE
  v_pattern TEXT := NULL;
  v_zips TEXT[] := NULL;
  v_account TEXT := NULLIF(btrim(COALESCE(p_account_id, '')), '');
  v_limit INT := LEAST(GREATEST(COALESCE(p_limit, 1000), 1), 2000);
BEGIN
  IF p_search IS NOT NULL AND btrim(p_search) <> '' THEN
    v_pattern := '%' || replace(replace(replace(btrim(p_search), '\', '\\'), '%', '\%'), '_', '\_') || '%';
  END IF;
  IF p_zips IS NOT NULL AND cardinality(p_zips) > 0 THEN
    v_zips := p_zips;
  END IF;

  RETURN QUERY
  WITH rules AS (
    SELECT rehit_days, quiet_days, max_contacts FROM sc_follow_up_rules WHERE sc_follow_up_rules.id = 1
  ),
  page AS (
    SELECT p.*, st.status AS calc_status
    FROM properties p
    CROSS JOIN rules r
    CROSS JOIN LATERAL (
      -- Same rules as search_properties (migration 056).
      SELECT CASE
        WHEN p.marketing_status = 'opted_out' THEN 'opted_out'
        WHEN p.marketing_status = 'wrong_number' THEN 'wrong_number'
        WHEN p.marketing_status = 'follow_up_due' THEN 'followup_due'
        WHEN COALESCE(p.marketing_status, '') <> 'responded'
             AND GREATEST(COALESCE(p.total_contacts, 0), 0) > 0
             AND p.last_contacted_at IS NOT NULL
             AND EXTRACT(EPOCH FROM (now() - p.last_contacted_at)) / 86400 >= r.rehit_days THEN 'rehit_due'
        WHEN COALESCE(p.marketing_status, '') <> 'responded'
             AND GREATEST(COALESCE(p.total_contacts, 0), 0) BETWEEN 1 AND r.max_contacts - 1
             AND p.last_contacted_at IS NOT NULL
             AND EXTRACT(EPOCH FROM (now() - p.last_contacted_at)) / 86400 >= r.quiet_days THEN 'followup_due'
        WHEN p.marketing_status IN ('contacted', 'responded') AND GREATEST(COALESCE(p.total_contacts, 0), 0) = 0 THEN 'contacted_1'
        WHEN GREATEST(COALESCE(p.total_contacts, 0), 0) >= 3 THEN 'contacted_3'
        WHEN GREATEST(COALESCE(p.total_contacts, 0), 0) = 2 THEN 'contacted_2'
        WHEN GREATEST(COALESCE(p.total_contacts, 0), 0) = 1 THEN 'contacted_1'
        ELSE 'never_marketed'
      END AS status
    ) st
    WHERE (p_after IS NULL OR p.id > p_after)
      AND (v_pattern IS NULL
           OR COALESCE(p.apn_raw, '') ILIKE v_pattern
           OR p.internal_id ILIKE v_pattern
           OR COALESCE(p.owner_name, '') ILIKE v_pattern
           OR COALESCE(p.county, '') ILIKE v_pattern
           OR EXISTS (
             SELECT 1
             FROM property_owners po
             CROSS JOIN LATERAL unnest(po.phone_numbers) AS ph
             WHERE po.property_id = p.id AND ph ILIKE v_pattern
           ))
      AND (p_status IS NULL OR st.status = p_status)
      AND (p_state IS NULL OR p.state = p_state)
      AND (p_county IS NULL OR p.county = p_county)
      AND (v_zips IS NULL OR LEFT(btrim(COALESCE(p.zip_code, '')), 5) = ANY(v_zips))
      AND (v_account IS NULL OR EXISTS (
            SELECT 1
            FROM sc_conversation_properties l
            JOIN smartercontact_conversations c ON c.contact_id = l.contact_id
            WHERE l.property_id = p.id AND c.account_id = v_account
          ))
    ORDER BY p.id
    LIMIT v_limit
  )
  SELECT
    pg.id,
    COALESCE(pg.apn_raw, pg.internal_id),
    pg.owner_name,
    pg.owner_type,
    pg.address,
    pg.city,
    pg.state,
    pg.county,
    pg.zip_code,
    pg.mailing_address,
    pg.mailing_city,
    pg.mailing_state,
    pg.mailing_zip,
    pg.acreage,
    pg.calc_status,
    pg.marketing_status,
    GREATEST(COALESCE(pg.total_contacts, 0), 0),
    pg.last_contacted_at,
    pg.first_acquired_at,
    pg.created_at,
    pg.source,
    -- Every phone, linked phones first (in their saved order), then owner phone lists; no repeats.
    ARRAY(
      SELECT ph FROM (
        SELECT pn.phone_number AS ph, 0 AS grp, COALESCE(pp.position, 2147483647) AS pos
        FROM property_phones pp
        JOIN phone_numbers pn ON pn.id = pp.phone_number_id
        WHERE pp.property_id = pg.id
        UNION ALL
        SELECT u.ph, 1, u.ord::int
        FROM property_owners po
        CROSS JOIN LATERAL unnest(po.phone_numbers) WITH ORDINALITY AS u(ph, ord)
        WHERE po.property_id = pg.id
      ) all_phones
      WHERE ph IS NOT NULL AND btrim(ph) <> ''
      GROUP BY ph
      ORDER BY min(grp), min(pos)
    )
  FROM page pg
  ORDER BY pg.id;
END;
$$;

-- Signed-in users only (as every app function since migration 076).
REVOKE ALL ON FUNCTION export_properties_page(TEXT, TEXT, TEXT, TEXT, TEXT[], TEXT, UUID, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION export_properties_page(TEXT, TEXT, TEXT, TEXT, TEXT[], TEXT, UUID, INT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
