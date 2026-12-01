-- Conversation lists, counts and messages timed out (statement timeout, error 57014) because the row-level rule ran a
-- function twice for every row of 38,000 conversations. The person's visible accounts are now worked out once per query.
-- Who can see what does not change: admins, data managers and read-only users see every account; others see the accounts
-- assigned to them.

BEGIN;

CREATE OR REPLACE FUNCTION sc_sees_all_accounts()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM profiles p WHERE p.id = auth.uid() AND p.role IN ('admin', 'data_manager', 'read_only'))
$$;

CREATE OR REPLACE FUNCTION my_sc_account_ids()
RETURNS TEXT[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(array_agg(u.account_id), '{}') FROM user_sc_accounts u WHERE u.user_id = auth.uid()
$$;

REVOKE ALL ON FUNCTION sc_sees_all_accounts() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION my_sc_account_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION sc_sees_all_accounts() TO authenticated;
GRANT EXECUTE ON FUNCTION my_sc_account_ids() TO authenticated;

DROP POLICY IF EXISTS smartercontact_conversations_read ON smartercontact_conversations;
CREATE POLICY smartercontact_conversations_read ON smartercontact_conversations FOR SELECT TO authenticated
  USING ((SELECT sc_sees_all_accounts()) OR account_id IN (SELECT unnest(my_sc_account_ids())));

DROP POLICY IF EXISTS smartercontact_messages_read ON smartercontact_messages;
CREATE POLICY smartercontact_messages_read ON smartercontact_messages FOR SELECT TO authenticated
  USING ((SELECT sc_sees_all_accounts()) OR EXISTS (
    SELECT 1 FROM smartercontact_conversations c
    WHERE c.contact_id = smartercontact_messages.contact_id AND c.account_id IN (SELECT unnest(my_sc_account_ids()))));

DROP POLICY IF EXISTS sc_conv_props_read ON sc_conversation_properties;
CREATE POLICY sc_conv_props_read ON sc_conversation_properties FOR SELECT TO authenticated
  USING ((SELECT sc_sees_all_accounts()) OR EXISTS (
    SELECT 1 FROM smartercontact_conversations c
    WHERE c.contact_id = sc_conversation_properties.contact_id AND c.account_id IN (SELECT unnest(my_sc_account_ids()))));

COMMIT;

NOTIFY pgrst, 'reload schema';
