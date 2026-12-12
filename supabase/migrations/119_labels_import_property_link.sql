-- NextCrest migration 119
-- Links inbox contacts to properties during a SmarterContact labels import, as the sync did before it was removed.
-- The inbox's Property column and "Open property" link read properties.id from smartercontact_conversations.property_id.
--   smartercontact_phone_property(phone10): the property a phone is linked to (lowest id when several), or null.
--   smartercontact_labels_apply: new contacts get property_id and property_count; existing contacts get property_id
--   when it is empty. Contacts that already have a property keep it.
-- Also applies to contacts imported before this migration (done as a one-time update in the same session).

BEGIN;

CREATE OR REPLACE FUNCTION smartercontact_phone_property(p_phone10 TEXT)
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT p.id
  FROM phone_numbers pn
  JOIN property_phones pp ON pp.phone_number_id = pn.id
  JOIN properties p ON p.id = pp.property_id
  WHERE pn.phone_number = p_phone10
  ORDER BY p.id
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION smartercontact_phone_property(TEXT) FROM PUBLIC, anon, authenticated;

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
  v_linked INT := 0;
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

  INSERT INTO smartercontact_conversations (contact_id, name, email, phone, labels, folders, account_id, updated_at, labels_synced_at, property_id, property_count)
  SELECT r->>'contactId',
         coalesce(r->>'name', ''),
         coalesce(r->>'email', ''),
         r->>'phone10',
         ARRAY(SELECT jsonb_array_elements_text(r->'labels')),
         ARRAY['all']::text[],
         v_account,
         '2026-12-10 00:00:06.755+00'::timestamptz,
         now(),
         smartercontact_phone_property(r->>'phone10'),
         (SELECT count(DISTINCT pp.property_id)::int
            FROM phone_numbers pn JOIN property_phones pp ON pp.phone_number_id = pn.id
            WHERE pn.phone_number = r->>'phone10')
  FROM jsonb_array_elements(coalesce(p_plan->'inserts', '[]'::jsonb)) AS r
  ON CONFLICT (contact_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  UPDATE smartercontact_conversations c
  SET labels = ARRAY(SELECT jsonb_array_elements_text(u->'labels')),
      labels_synced_at = now(),
      property_id = coalesce(c.property_id, smartercontact_phone_property(right(regexp_replace(coalesce(c.phone, ''), '\D', '', 'g'), 10)))
  FROM jsonb_array_elements(coalesce(p_plan->'updates', '[]'::jsonb)) AS u
  WHERE c.contact_id = u->>'contactId'
    AND (c.labels IS DISTINCT FROM ARRAY(SELECT jsonb_array_elements_text(u->'labels'))
         OR c.property_id IS NULL);
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  RETURN jsonb_build_object('account', v_account, 'inserted', v_inserted, 'updated', v_updated);
END;
$$;

REVOKE ALL ON FUNCTION smartercontact_labels_apply(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION smartercontact_labels_apply(TEXT, JSONB) TO authenticated;

-- One-time: link imported contacts (contact_id csv-%) that have no property yet.
UPDATE smartercontact_conversations c
SET property_id = smartercontact_phone_property(right(regexp_replace(coalesce(c.phone, ''), '\D', '', 'g'), 10)),
    property_count = (SELECT count(DISTINCT pp.property_id)::int
                        FROM phone_numbers pn JOIN property_phones pp ON pp.phone_number_id = pn.id
                        WHERE pn.phone_number = right(regexp_replace(coalesce(c.phone, ''), '\D', '', 'g'), 10))
WHERE c.contact_id LIKE 'csv-%'
  AND c.property_id IS NULL;

COMMIT;

NOTIFY pgrst, 'reload schema';
