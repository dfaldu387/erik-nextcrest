-- NextCrest migration 103
-- Re-skip rule (Erik, Direct Skip): re-skip an owner only when NO usable phone number remains.
-- Before: refresh_candidates() put a property on the wrong-number list when ANY linked number had a wrong_number
-- suppression, even if good numbers were left.
-- After: a property is on the list when it has phones and none is usable. A number is usable when it has no
-- wrong_number, dnc or opt_out suppression. DNC counts as unusable: a DNC number cannot be called or texted.
-- The function body is the 088 version with these changes. The 099 timeout is re-applied at the end, because
-- CREATE OR REPLACE FUNCTION resets it.
--
-- Rollback: re-run the 088 refresh_candidates definition, then
--           ALTER FUNCTION refresh_candidates(text, text, text, integer, uuid, integer) SET statement_timeout = '120s';

BEGIN;

CREATE OR REPLACE FUNCTION refresh_candidates(
  p_need TEXT DEFAULT 'any',
  p_state TEXT DEFAULT NULL,
  p_county TEXT DEFAULT NULL,
  p_days INT DEFAULT NULL,
  p_after UUID DEFAULT NULL,
  p_limit INT DEFAULT 100
)
RETURNS TABLE (
  id UUID,
  apn TEXT,
  owner_name TEXT,
  owner_key TEXT,
  state TEXT,
  county TEXT,
  property_address TEXT,
  property_city TEXT,
  zip_code TEXT,
  mailing_address TEXT,
  mailing_city TEXT,
  mailing_state TEXT,
  mailing_zip TEXT,
  data_source TEXT,
  last_data_update TIMESTAMPTZ,
  last_skip_traced_at TIMESTAMPTZ,
  last_skip_trace_provider TEXT,
  phone_count INT,
  wrong_number_count INT,
  marketing_status TEXT,
  needs TEXT[]
)
LANGUAGE plpgsql
STABLE
AS $$
#variable_conflict use_column
DECLARE
  v_days INT := coalesce(p_days, (SELECT r.refresh_days FROM sc_follow_up_rules r WHERE r.id = 1), 90);
  v_cut TIMESTAMPTZ := now() - make_interval(days => greatest(v_days, 1));
  v_need TEXT := coalesce(nullif(p_need, ''), 'any');
  v_limit INT := least(greatest(coalesce(p_limit, 100), 1), 1000);
BEGIN
  IF v_need NOT IN ('any', 'data', 'skip', 'never_skipped', 'wrong_number') THEN
    RAISE EXCEPTION 'Unknown refresh filter: %', p_need USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH base AS (
    SELECT p.*,
           coalesce(p.last_updated_by_import_at, p.first_acquired_at, p.created_at) AS data_at,
           ph.total AS phones,
           ph.wrong AS wrong,
           ph.usable AS usable
    FROM properties p
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE EXISTS (
               SELECT 1 FROM phone_suppressions s WHERE s.phone_number_id = pp.phone_number_id AND s.suppression_type = 'wrong_number'
             ))::int AS wrong,
             count(*) FILTER (WHERE NOT EXISTS (
               SELECT 1 FROM phone_suppressions s WHERE s.phone_number_id = pp.phone_number_id
                 AND s.suppression_type IN ('wrong_number', 'dnc', 'opt_out')
             ))::int AS usable
      FROM property_phones pp WHERE pp.property_id = p.id
    ) ph
    WHERE (p_after IS NULL OR p.id > p_after)
      AND (p_state IS NULL OR p.state = p_state)
      AND (p_county IS NULL OR p.county = p_county)
  ),
  flagged AS (
    SELECT b.*,
           array_remove(ARRAY[
             CASE WHEN b.data_at < v_cut THEN 'data' END,
             CASE WHEN b.last_skip_traced_at IS NOT NULL AND b.last_skip_traced_at < v_cut THEN 'skip' END,
             CASE WHEN b.last_skip_traced_at IS NULL THEN 'never_skipped' END,
             CASE WHEN b.marketing_status = 'wrong_number' OR (b.phones > 0 AND b.usable = 0) THEN 'wrong_number' END
           ], NULL) AS need_list
    FROM base b
  )
  SELECT f.id, COALESCE(f.apn_raw, f.internal_id), f.owner_name, f.owner_key, f.state, f.county,
         f.address, f.city, f.zip_code, f.mailing_address, f.mailing_city, f.mailing_state, f.mailing_zip,
         f.source, f.data_at, f.last_skip_traced_at, f.last_skip_trace_provider, f.phones, f.wrong, f.marketing_status,
         f.need_list
  FROM flagged f
  WHERE CASE v_need
          WHEN 'any' THEN cardinality(f.need_list) > 0
          ELSE v_need = ANY (f.need_list)
        END
  ORDER BY f.id
  LIMIT v_limit;
END;
$$;

REVOKE ALL ON FUNCTION refresh_candidates(TEXT, TEXT, TEXT, INT, UUID, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION refresh_candidates(TEXT, TEXT, TEXT, INT, UUID, INT) TO authenticated;

ALTER FUNCTION refresh_candidates(text, text, text, integer, uuid, integer) SET statement_timeout = '120s';

COMMIT;

NOTIFY pgrst, 'reload schema';
