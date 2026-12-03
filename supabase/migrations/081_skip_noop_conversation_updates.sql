-- NextCrest migration 081
-- Cut disk writes: skip conversation updates that change nothing but updated_at.
--
-- Why: the SmarterContact sync and webhook run
--     UPDATE smartercontact_conversations SET last_message = ..., last_message_at = ..., last_direction = ..., updated_at = now()
-- for every conversation on every pass. When the message is the one already stored, Postgres still writes a new row version
-- and dirties the table and index pages. In pg_stat_statements this was one of the largest sources of dirtied pages
-- (tens of thousands of calls), which is what drains the Disk IO budget.
--
-- What it does: a BEFORE UPDATE row trigger returns NULL (skips the write) when, apart from updated_at, the new row is
-- identical to the old one. Nothing else changes:
--   - Updates that change any other column are written as before.
--   - The sync's queue stamps (labels_synced_at, details_synced_at, messages_synced_at) are real column changes, so they
--     are still written. The sync uses them to decide what to re-read, so they must not be skipped.
--   - A skipped update leaves updated_at at its old value. Nothing orders or filters conversations by updated_at.
--   - AFTER triggers (such as trg_conversation_label_history, migration 072) do not fire for a skipped row, which is
--     correct because nothing changed.
-- The trigger is named with an "a_" prefix so it runs before any other BEFORE UPDATE trigger on the table.
--
-- To undo: DROP TRIGGER a_skip_noop_conversation_update ON smartercontact_conversations;

BEGIN;

CREATE OR REPLACE FUNCTION skip_noop_conversation_update()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF (to_jsonb(NEW) - 'updated_at') = (to_jsonb(OLD) - 'updated_at') THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS a_skip_noop_conversation_update ON smartercontact_conversations;
CREATE TRIGGER a_skip_noop_conversation_update
  BEFORE UPDATE ON smartercontact_conversations
  FOR EACH ROW EXECUTE FUNCTION skip_noop_conversation_update();

COMMIT;
