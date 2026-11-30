-- NextCrest migration 061
-- SmarterContact conversations, messages and property links are visible only to the SmarterContact accounts a user is
-- assigned to (user_sc_accounts, migration 051), for marketing users.
--
-- Why: the account picker only filtered the screens. Any signed-in user could read every conversation and message
-- directly, so one texting operation could see the other's work.
--
-- Who sees what:
--   admin, data_manager, read_only   every account (unchanged)
--   marketing_user                   only the accounts assigned to them on the Team page
--
-- Properties are not changed: they are land records shared by the team. Only the conversation history is scoped.

BEGIN;

CREATE OR REPLACE FUNCTION can_see_sc_account(p_account_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = auth.uid() AND p.role IN ('admin', 'data_manager', 'read_only')
  )
  OR EXISTS (
    SELECT 1 FROM user_sc_accounts u
    WHERE u.user_id = auth.uid() AND u.account_id = p_account_id
  );
$$;
GRANT EXECUTE ON FUNCTION can_see_sc_account(TEXT) TO authenticated;

-- Conversations: the account of the conversation decides.
DROP POLICY IF EXISTS smartercontact_conversations_read ON smartercontact_conversations;
CREATE POLICY smartercontact_conversations_read ON smartercontact_conversations
  FOR SELECT TO authenticated
  USING (can_see_sc_account(account_id));

-- Messages: visible when their conversation is visible.
DROP POLICY IF EXISTS smartercontact_messages_read ON smartercontact_messages;
CREATE POLICY smartercontact_messages_read ON smartercontact_messages
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM smartercontact_conversations c
      WHERE c.contact_id = smartercontact_messages.contact_id
        AND can_see_sc_account(c.account_id)
    )
  );

-- Property links from conversations: same rule as the conversation they belong to.
DROP POLICY IF EXISTS sc_conv_props_read ON sc_conversation_properties;
CREATE POLICY sc_conv_props_read ON sc_conversation_properties
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM smartercontact_conversations c
      WHERE c.contact_id = sc_conversation_properties.contact_id
        AND can_see_sc_account(c.account_id)
    )
  );

COMMIT;

NOTIFY pgrst, 'reload schema';
