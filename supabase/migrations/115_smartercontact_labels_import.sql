-- NextCrest migration 115
-- Applies a SmarterContact labels import. The SmarterContact sync that kept the inbox (smartercontact_conversations)
-- and its labels current was removed (commit 1c0459f, 2026-12-11), so this import now does that job.
--
-- smartercontact_labels_apply(p_filename, p_plan):
--   p_plan is built by src/lib/smartercontactLabels.ts (planLabelImport) and holds:
--     account   the SmarterContact account_id for new contacts (default 'primary')
--     inserts   contacts not yet in the inbox: contactId, phone10, name, email, labels
--     updates   existing contacts whose labels changed: contactId, labels, added
--     history   one entry per contact with labels added: contactId, added, labels
--   Order inside the transaction: inserts, updates, then history. History rows fire the verification trigger
--   (sc_verify_owner_from_label, migration 111), which needs the contact and its phone to exist first.
--   Only admin, owner and data_manager accounts may run it, as with smartercontact_import (migration 016).
-- Idempotent for inserts (ON CONFLICT DO NOTHING). Running the same plan twice adds history rows again, so the
-- caller must send each plan once.

BEGIN;

CREATE OR REPLACE FUNCTION smartercontact_labels_apply(p_filename TEXT, p_plan JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '120s'
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_role TEXT;
  v_account TEXT := coalesce(p_plan->>'account', 'primary');
  v_inserted INT := 0;
  v_updated INT := 0;
  v_history INT := 0;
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
  WHERE c.contact_id = u->>'contactId';
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  INSERT INTO conversation_label_history (contact_id, account_id, changed_by, added, removed, labels_after, source)
  SELECT h->>'contactId',
         v_account,
         v_uid,
         ARRAY(SELECT jsonb_array_elements_text(h->'added')),
         '{}'::text[],
         ARRAY(SELECT jsonb_array_elements_text(h->'labels')),
         'labels_export:' || left(p_filename, 200)
  FROM jsonb_array_elements(coalesce(p_plan->'history', '[]'::jsonb)) AS h;
  GET DIAGNOSTICS v_history = ROW_COUNT;

  RETURN jsonb_build_object('account', v_account, 'inserted', v_inserted, 'updated', v_updated, 'history_rows', v_history);
END;
$$;

REVOKE ALL ON FUNCTION smartercontact_labels_apply(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION smartercontact_labels_apply(TEXT, JSONB) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
