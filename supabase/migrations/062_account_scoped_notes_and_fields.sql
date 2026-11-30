-- NextCrest migration 062
-- Conversation notes and conversation fields follow the SmarterContact account of their conversation (migration 061).
-- A marketing user reads and writes notes and fields only for conversations of the accounts assigned to them.
--
-- A row whose contact has no SmarterContact conversation stays visible to every signed-in user, as before.

BEGIN;

-- True when the signed-in user may use this contact's notes and fields.
CREATE OR REPLACE FUNCTION can_see_sc_contact(p_contact_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM smartercontact_conversations c WHERE c.contact_id = p_contact_id
  )
  OR EXISTS (
    SELECT 1 FROM smartercontact_conversations c
    WHERE c.contact_id = p_contact_id AND can_see_sc_account(c.account_id)
  );
$$;
GRANT EXECUTE ON FUNCTION can_see_sc_contact(TEXT) TO authenticated;

-- Conversation notes
DROP POLICY IF EXISTS "conversation notes readable" ON conversation_notes;
CREATE POLICY "conversation notes readable" ON conversation_notes
  FOR SELECT TO authenticated
  USING (can_see_sc_contact(contact_id));

DROP POLICY IF EXISTS "conversation notes added by the author" ON conversation_notes;
CREATE POLICY "conversation notes added by the author" ON conversation_notes
  FOR INSERT TO authenticated
  WITH CHECK (author_id = auth.uid() AND can_see_sc_contact(contact_id));

-- Conversation fields
DROP POLICY IF EXISTS "conversation fields readable" ON conversation_fields;
CREATE POLICY "conversation fields readable" ON conversation_fields
  FOR SELECT TO authenticated
  USING (can_see_sc_contact(contact_id));

DROP POLICY IF EXISTS "conversation fields written" ON conversation_fields;
CREATE POLICY "conversation fields written" ON conversation_fields
  FOR INSERT TO authenticated
  WITH CHECK (can_see_sc_contact(contact_id));

DROP POLICY IF EXISTS "conversation fields updated" ON conversation_fields;
CREATE POLICY "conversation fields updated" ON conversation_fields
  FOR UPDATE TO authenticated
  USING (can_see_sc_contact(contact_id))
  WITH CHECK (can_see_sc_contact(contact_id));

COMMIT;

NOTIFY pgrst, 'reload schema';
