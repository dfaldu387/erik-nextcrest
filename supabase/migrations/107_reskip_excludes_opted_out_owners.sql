-- NextCrest migration 107
-- Re-skip candidates: owners who have opted out are not offered for re-skip tracing (Erik, Dec 2026).
-- Why: refresh_candidates() listed owners whose parcels were opted out, so the team could pay to re-skip them.
-- What: the same function (migration 103 body, with the 120s timeout), plus a filter that drops a parcel when its owner
--       (or the parcel itself, when it has no owner key) is marked opted_out.
-- Rollback: re-run migration 103 (supabase/migrations/103_reskip_only_when_no_usable_number.sql).

CREATE OR REPLACE FUNCTION public.refresh_candidates(p_need text DEFAULT 'any'::text, p_state text DEFAULT NULL::text, p_county text DEFAULT NULL::text, p_days integer DEFAULT NULL::integer, p_after uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 100)
 RETURNS TABLE(id uuid, apn text, owner_name text, owner_key text, state text, county text, property_address text, property_city text, zip_code text, mailing_address text, mailing_city text, mailing_state text, mailing_zip text, data_source text, last_data_update timestamp with time zone, last_skip_traced_at timestamp with time zone, last_skip_trace_provider text, phone_count integer, wrong_number_count integer, marketing_status text, needs text[])
 LANGUAGE plpgsql
 STABLE
 SET statement_timeout TO '120s'
AS $function$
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
      -- Opted-out owners are never re-skipped: if any parcel of the owner (or this parcel, when it has no owner key) is opted out.
      AND p.marketing_status IS DISTINCT FROM 'opted_out'
      AND NOT EXISTS (
        SELECT 1 FROM properties o
        WHERE p.owner_key IS NOT NULL AND o.owner_key = p.owner_key AND o.marketing_status = 'opted_out'
      )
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
$function$;

NOTIFY pgrst, 'reload schema';
