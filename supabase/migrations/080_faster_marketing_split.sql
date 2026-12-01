-- sc_marketing_split() took 6-7 seconds (limit 8) because every row of properties, conversations, messages and links was
-- checked against the row-level rules one by one. Callers who may see everything now get a count that skips those checks;
-- everyone else gets exactly the old, row-checked count. The numbers are the same.

BEGIN;

ALTER FUNCTION sc_marketing_split() RENAME TO sc_marketing_split_scoped;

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
  WITH outbound AS (
    SELECT DISTINCT l.property_id
    FROM sc_conversation_properties l
    WHERE l.contact_id IN (SELECT m.contact_id FROM smartercontact_messages m WHERE m.direction = 'outgoing')
  ),
  props AS (
    SELECT
      count(*) FILTER (WHERE coalesce(p.total_contacts, 0) = 0 AND o.property_id IS NULL) AS never_marketed,
      count(*) FILTER (WHERE coalesce(p.total_contacts, 0) > 0 OR o.property_id IS NOT NULL) AS previously_marketed
    FROM properties p
    LEFT JOIN outbound o ON o.property_id = p.id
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

CREATE OR REPLACE FUNCTION sc_marketing_split()
RETURNS JSONB
LANGUAGE sql
STABLE
AS $$
  SELECT CASE WHEN can_see_all_properties() AND sc_sees_all_accounts() THEN sc_marketing_split_all() ELSE sc_marketing_split_scoped() END
$$;

REVOKE ALL ON FUNCTION sc_marketing_split_all() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION sc_marketing_split_all() TO authenticated;
REVOKE ALL ON FUNCTION sc_marketing_split_scoped() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION sc_marketing_split_scoped() TO authenticated;
REVOKE ALL ON FUNCTION sc_marketing_split() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION sc_marketing_split() TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
