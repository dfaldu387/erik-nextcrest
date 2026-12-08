-- The All folder scan, kept per SmarterContact account.
-- Why: sc_mark_folder / sc_finish_folder key the "seen" record by folder only. When the ZEE account's full-list pass
-- finished, it removed the All tag from every contact it did not see, including the Primary account's contacts
-- (Primary's All count fell from 30,708 to 2,700).
-- What: sc_mark_all and sc_finish_all key the seen record by account ('all:' || account_id) and only change that
-- account's rows. The old shared 'all' seen records are removed, because they mix both accounts.

BEGIN;

DELETE FROM sc_folder_seen WHERE folder = 'all';

CREATE OR REPLACE FUNCTION sc_mark_all(p_account_id TEXT, p_ids TEXT[], p_seen TIMESTAMP WITH TIME ZONE)
RETURNS INT
LANGUAGE sql
AS $$
  WITH seen AS (
    INSERT INTO sc_folder_seen (folder, contact_id, seen_at)
    SELECT 'all:' || p_account_id, unnest(p_ids), p_seen
    ON CONFLICT (folder, contact_id) DO UPDATE SET seen_at = EXCLUDED.seen_at
    RETURNING 1
  ),
  added AS (
    UPDATE smartercontact_conversations c
    SET folders = array_append(c.folders, 'all')
    WHERE c.account_id = p_account_id AND c.contact_id = ANY(p_ids) AND NOT ('all' = ANY(c.folders))
    RETURNING 1
  )
  SELECT (SELECT count(*)::int FROM added);
$$;

CREATE OR REPLACE FUNCTION sc_finish_all(p_account_id TEXT, p_seen TIMESTAMP WITH TIME ZONE)
RETURNS INT
LANGUAGE sql
AS $$
  WITH removed AS (
    UPDATE smartercontact_conversations c
    SET folders = array_remove(c.folders, 'all')
    WHERE c.account_id = p_account_id
      AND 'all' = ANY(c.folders)
      AND NOT EXISTS (
        SELECT 1 FROM sc_folder_seen s
        WHERE s.folder = 'all:' || p_account_id AND s.contact_id = c.contact_id AND s.seen_at >= p_seen
      )
    RETURNING 1
  ),
  cleared AS (
    DELETE FROM sc_folder_seen WHERE folder = 'all:' || p_account_id AND seen_at < p_seen
    RETURNING 1
  )
  SELECT (SELECT count(*)::int FROM removed);
$$;

REVOKE ALL ON FUNCTION sc_mark_all(TEXT, TEXT[], TIMESTAMP WITH TIME ZONE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION sc_finish_all(TEXT, TIMESTAMP WITH TIME ZONE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION sc_mark_all(TEXT, TEXT[], TIMESTAMP WITH TIME ZONE) TO service_role;
GRANT EXECUTE ON FUNCTION sc_finish_all(TEXT, TIMESTAMP WITH TIME ZONE) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
