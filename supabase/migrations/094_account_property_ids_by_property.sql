-- NextCrest migration 094
-- account_property_ids() follows the account stored on each property (migration 093), as well as the conversations linked
-- to it. Before, a property that had never been texted had no account, so it disappeared under every account filter.
-- Both sources are kept, so a property texted from another account still shows there.

BEGIN;

CREATE OR REPLACE FUNCTION account_property_ids(p_account_id TEXT)
RETURNS SETOF UUID
LANGUAGE sql
STABLE
AS $$
  SELECT p.id FROM properties p WHERE p.account_id = p_account_id
  UNION
  SELECT DISTINCT l.property_id
  FROM sc_conversation_properties l
  JOIN smartercontact_conversations c ON c.contact_id = l.contact_id
  WHERE c.account_id = p_account_id
  ORDER BY 1;
$$;

GRANT EXECUTE ON FUNCTION account_property_ids(TEXT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
