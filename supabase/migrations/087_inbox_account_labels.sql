-- NextCrest migration 087
-- Inbox: show which SmarterContact account (Primary / Z) each conversation belongs to, for every user, not only admins.
--
-- sc_accounts holds client secrets and access tokens, so it stays unreadable. my_sc_accounts() returns only the id and
-- label of the accounts the caller may see (the same rule as the conversation row-level security in migration 079):
-- admin, data_manager and read_only see every account; other users see the accounts assigned to them.
-- The built-in account id 'primary' (the default of smartercontact_conversations.account_id, migration 033) is listed as
-- "Primary" when no sc_accounts row exists for it.
--
-- Also adds an index for the inbox list when it is filtered to one account and sorted by last message.
-- Rollback: DROP FUNCTION my_sc_accounts(); DROP INDEX IF EXISTS idx_sc_conversations_account_last;

BEGIN;

-- Live database: give up quickly if a table is locked by app traffic (retry later), but allow time for index builds/backfill.
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '15min';

CREATE OR REPLACE FUNCTION my_sc_accounts()
RETURNS TABLE (id TEXT, label TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH visible AS (
    SELECT a.id, a.label
    FROM sc_accounts a
    WHERE a.enabled
      AND (sc_sees_all_accounts() OR a.id = ANY (my_sc_account_ids()))
  )
  SELECT v.id, v.label FROM visible v
  UNION ALL
  SELECT 'primary', 'Primary'
  WHERE NOT EXISTS (SELECT 1 FROM sc_accounts a WHERE a.id = 'primary')
    AND (sc_sees_all_accounts() OR 'primary' = ANY (my_sc_account_ids()))
  ORDER BY 2
$$;

REVOKE ALL ON FUNCTION my_sc_accounts() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION my_sc_accounts() TO authenticated;

CREATE INDEX IF NOT EXISTS idx_sc_conversations_account_last
  ON smartercontact_conversations (account_id, last_message_at DESC NULLS LAST);

COMMIT;

NOTIFY pgrst, 'reload schema';
