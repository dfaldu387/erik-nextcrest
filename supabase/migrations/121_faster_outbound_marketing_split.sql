-- NextCrest migration 121
-- Faster Overview counts (sc_marketing_split_all, used by sc_marketing_split for admins and data managers).
--
-- Why it was slow: the outbound list was built from every outgoing message (no index on direction = 'outgoing'), then
-- joined to properties. Only incoming messages had a partial index (migration 089), and sc_conversation_properties had no
-- index on contact_id, so the join to conversations scanned both tables.
--
-- What changes (same counts):
--   1. Partial index on outgoing messages by contact, and an index on sc_conversation_properties by contact_id.
--   2. A property counts as "outbound" when one of its linked conversations has an outgoing message. That is checked per
--      property with EXISTS, which uses the indexes, instead of building and joining a full list first.

BEGIN;

CREATE INDEX IF NOT EXISTS idx_sc_messages_outgoing_contact
  ON smartercontact_messages (contact_id)
  WHERE direction = 'outgoing';

CREATE INDEX IF NOT EXISTS idx_sc_conv_props_contact
  ON sc_conversation_properties (contact_id);

CREATE OR REPLACE FUNCTION sc_marketing_split_all()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  result JSONB;
BEGIN
  -- Skips the row-by-row checks, so only people who may see everything can run it.
  IF NOT (can_see_all_properties() AND sc_sees_all_accounts()) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
  WITH per_property AS (
    SELECT
      coalesce(p.total_contacts, 0) AS contacts,
      EXISTS (
        SELECT 1
        FROM sc_conversation_properties l
        WHERE l.property_id = p.id
          AND EXISTS (
            SELECT 1 FROM smartercontact_messages m
            WHERE m.contact_id = l.contact_id AND m.direction = 'outgoing'
          )
      ) AS outbound
    FROM properties p
  ),
  props AS (
    SELECT
      count(*) FILTER (WHERE contacts = 0 AND NOT outbound) AS never_marketed,
      count(*) FILTER (WHERE contacts > 0 OR outbound) AS previously_marketed
    FROM per_property
  ),
  conv AS (
    SELECT count(*) FILTER (WHERE messages_synced_at IS NOT NULL) AS read_in_full, count(*) AS total
    FROM smartercontact_conversations
  )
  SELECT jsonb_build_object(
    'never_marketed', props.never_marketed,
    'previously_marketed', props.previously_marketed,
    'conversations_read_in_full', conv.read_in_full,
    'conversations_total', conv.total)
  INTO result
  FROM props, conv;
  RETURN result;
END;
$$;

COMMIT;

NOTIFY pgrst, 'reload schema';
