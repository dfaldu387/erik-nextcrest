-- NextCrest migration 117
-- Set-based verification for owners who have a Not Interested (NI) SmarterContact label.
-- Why: the per-row verification trigger (sc_verify_owner_from_label, migration 111) runs only when a label is added.
-- Owners whose NI label existed before migration 111 (and the 112 backfill missed) were never verified. About 0.4 s
-- per row makes a per-row fix too slow for one call, so this does the whole set in a few statements.
--
-- smartercontact_verify_ni_owners(p_source TEXT, p_apply BOOLEAN):
--   p_apply = false  count only. Nothing is written. Returns the owners that would change.
--   p_apply = true   writes one owner_verification_history row per owner (source p_source, labels ['NI']) and sets
--                    owners.verification = 'verified'. Owners marked wrong_number or already verified are never changed.
-- Not included: promoting each owner's NI phone to primary (sc_promote_verified_phone). That is per phone and stays a
-- separate step, so it does not hold this transaction open.
-- Only admin, owner and data_manager accounts may run it. Running it again changes nothing, because verified
-- owners are excluded.

BEGIN;

CREATE OR REPLACE FUNCTION smartercontact_verify_ni_owners(p_source TEXT, p_apply BOOLEAN DEFAULT false)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '120s'
SET lock_timeout = '30s'
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_role TEXT;
  v_target INT := 0;
  v_written INT := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Sign in to verify owners';
  END IF;

  SELECT role INTO v_role FROM profiles WHERE id = v_uid;
  IF v_role IS NULL OR v_role NOT IN ('admin', 'owner', 'data_manager') THEN
    RAISE EXCEPTION 'Your account cannot verify owners';
  END IF;

  IF p_source IS NULL OR btrim(p_source) = '' THEN
    RAISE EXCEPTION 'Verification needs a source name';
  END IF;

  CREATE TEMP TABLE IF NOT EXISTS ni_target (owner_key TEXT PRIMARY KEY, previous TEXT) ON COMMIT DROP;
  TRUNCATE ni_target;

  INSERT INTO ni_target (owner_key, previous)
  SELECT DISTINCT o.owner_key, o.verification
  FROM smartercontact_conversations c
  JOIN phone_numbers pn
    ON pn.phone_number = right(regexp_replace(coalesce(c.phone, ''), '\D', '', 'g'), 10)
  JOIN property_phones pp ON pp.phone_number_id = pn.id
  JOIN properties p ON p.id = pp.property_id
  JOIN owners o ON o.owner_key = p.owner_key
  WHERE EXISTS (
          SELECT 1 FROM unnest(c.labels) AS l
          WHERE lower(btrim(l)) IN ('ni', 'not interested'))
    AND length(right(regexp_replace(coalesce(c.phone, ''), '\D', '', 'g'), 10)) = 10
    AND o.verification NOT IN ('verified', 'wrong_number')
  ON CONFLICT (owner_key) DO NOTHING;
  GET DIAGNOSTICS v_target = ROW_COUNT;

  IF p_apply AND v_target > 0 THEN
    INSERT INTO owner_verification_history (owner_key, previous_verification, verification, labels, source)
    SELECT t.owner_key, t.previous, 'verified', ARRAY['NI']::text[], p_source
    FROM ni_target t;

    UPDATE owners o
    SET verification = 'verified', verification_changed_at = now()
    FROM ni_target t
    WHERE o.owner_key = t.owner_key AND o.verification NOT IN ('verified', 'wrong_number');
    GET DIAGNOSTICS v_written = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object('applied', p_apply, 'owners_to_verify', v_target, 'owners_verified', v_written);
END;
$$;

REVOKE ALL ON FUNCTION smartercontact_verify_ni_owners(TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION smartercontact_verify_ni_owners(TEXT, BOOLEAN) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
