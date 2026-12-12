-- NextCrest migration 116
-- Changes smartercontact_labels_apply (migration 115) so it no longer writes conversation_label_history itself.
-- Why: smartercontact_conversations already has an AFTER INSERT/UPDATE trigger (trg_conversation_label_history,
-- log_conversation_label_change) that writes the history row with the added and removed labels. The explicit
-- inserts in 115 logged every change twice and ran the verification trigger twice. The first save timed out
-- (statement timeout) for that reason. Nothing had been written, so no cleanup is needed.
--
-- The history rows now come from the trigger, so their source is 'app' rather than 'labels_export:<file>'.
-- The p_plan.history key is ignored. Verification still runs through trg_sc_verify_owner_from_label.
-- lock_timeout is set so a busy row fails fast and the batch can be retried, not left waiting.

BEGIN;

CREATE OR REPLACE FUNCTION smartercontact_labels_apply(p_filename TEXT, p_plan JSONB)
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
  v_account TEXT := coalesce(p_plan->>'account', 'primary');
  v_inserted INT := 0;
  v_updated INT := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Sign in to import SmarterContact labels';
  END IF;

  SELECT role INTO v_role FROM profiles WHERE id = v_uid;
  IF v_role IS NULL OR v_role NOT IN ('admin', 'owner', 'data_manager') THEN
    RAISE EXCEPTION 'Your account cannot import SmarterContact labels';
  END IF;

  IF p_filename IS NULL OR btrim(p_filename) = '' THEN
    RAISE EXCEPTION 'The labels import needs a file name';
  END IF;

  -- Inserts first: the logging trigger records each new contact's labels, and the verification trigger then
  -- finds the contact and its phone.
  INSERT INTO smartercontact_conversations (contact_id, name, email, phone, labels, account_id, updated_at, labels_synced_at)
  SELECT r->>'contactId',
         coalesce(r->>'name', ''),
         coalesce(r->>'email', ''),
         r->>'phone10',
         ARRAY(SELECT jsonb_array_elements_text(r->'labels')),
         v_account,
         now(),
         now()
  FROM jsonb_array_elements(coalesce(p_plan->'inserts', '[]'::jsonb)) AS r
  ON CONFLICT (contact_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  UPDATE smartercontact_conversations c
  SET labels = ARRAY(SELECT jsonb_array_elements_text(u->'labels')),
      labels_synced_at = now()
  FROM jsonb_array_elements(coalesce(p_plan->'updates', '[]'::jsonb)) AS u
  WHERE c.contact_id = u->>'contactId'
    AND c.labels IS DISTINCT FROM ARRAY(SELECT jsonb_array_elements_text(u->'labels'));
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  RETURN jsonb_build_object('account', v_account, 'inserted', v_inserted, 'updated', v_updated);
END;
$$;

REVOKE ALL ON FUNCTION smartercontact_labels_apply(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION smartercontact_labels_apply(TEXT, JSONB) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
