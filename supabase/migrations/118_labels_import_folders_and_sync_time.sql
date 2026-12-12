-- NextCrest migration 118
-- Two fixes to smartercontact_labels_apply (migrations 115 and 116):
--   1. New contacts get folder 'all'. The inbox's All tab shows only contacts in that folder, so imported contacts
--      were stored but not listed.
--   2. New contacts get updated_at from the last real SmarterContact sync (2026-12-10 00:00:06.755+00), not the
--      import time. The inbox header shows the newest updated_at as "Last synced", and an import must not look like a sync.
-- Label updates already leave updated_at unchanged (labels_synced_at is set instead).
-- The one-time fix for contacts imported before this migration is run separately (see the audit log).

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

  INSERT INTO smartercontact_conversations (contact_id, name, email, phone, labels, folders, account_id, updated_at, labels_synced_at)
  SELECT r->>'contactId',
         coalesce(r->>'name', ''),
         coalesce(r->>'email', ''),
         r->>'phone10',
         ARRAY(SELECT jsonb_array_elements_text(r->'labels')),
         ARRAY['all']::text[],
         v_account,
         '2026-12-10 00:00:06.755+00'::timestamptz,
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
