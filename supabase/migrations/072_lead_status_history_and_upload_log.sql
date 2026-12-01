-- NextCrest migration 072
-- 1. Lead status history: every change to a SmarterContact conversation's labels (its lead status), kept forever.
-- 2. One combined upload log across every kind of upload.
--
-- Lead status history: SmarterContact carries a lead's status in its labels (for example "Interested"). The sync and the
-- app's own label edits both change smartercontact_conversations.labels, which overwrites the old value. This trigger
-- records what was added and removed, who or what did it ("sync" or "app") and when. The history cannot be edited or
-- deleted, has no foreign key (so it outlives the conversation), and is readable wherever the conversation is.
-- Existing conversations are not backfilled: their history starts with their next change.
--
-- Upload log: upload_history lists every file ever saved, whatever the kind (property purchase, SmarterContact history,
-- other-platform marketing history, skip-trace file), with its source, tags and counts. It is a view that runs as the
-- caller, so each person sees only the uploads their role may read.

BEGIN;

-- ============================================================================
-- 1. Lead status history
-- ============================================================================
CREATE TABLE IF NOT EXISTS conversation_label_history (
  id BIGSERIAL PRIMARY KEY,
  changed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  contact_id TEXT NOT NULL,
  account_id TEXT,
  changed_by UUID,                          -- null for the sync
  added TEXT[] NOT NULL DEFAULT '{}',
  removed TEXT[] NOT NULL DEFAULT '{}',
  labels_after TEXT[] NOT NULL DEFAULT '{}',
  source TEXT NOT NULL CHECK (source IN ('sync', 'app'))
);

CREATE INDEX IF NOT EXISTS idx_conversation_label_history_contact ON conversation_label_history (contact_id, changed_at);

CREATE OR REPLACE FUNCTION log_conversation_label_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old TEXT[] := CASE WHEN TG_OP = 'UPDATE' THEN coalesce(OLD.labels, '{}') ELSE '{}' END;
  v_new TEXT[] := coalesce(NEW.labels, '{}');
  v_added TEXT[];
  v_removed TEXT[];
BEGIN
  v_added := ARRAY(SELECT unnest(v_new) EXCEPT SELECT unnest(v_old));
  v_removed := ARRAY(SELECT unnest(v_old) EXCEPT SELECT unnest(v_new));
  IF cardinality(v_added) = 0 AND cardinality(v_removed) = 0 THEN
    RETURN NEW;
  END IF;
  INSERT INTO conversation_label_history (contact_id, account_id, changed_by, added, removed, labels_after, source)
  VALUES (NEW.contact_id, NEW.account_id, (SELECT id FROM profiles WHERE id = auth.uid()), v_added, v_removed, v_new,
          CASE WHEN auth.uid() IS NULL THEN 'sync' ELSE 'app' END);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_conversation_label_history ON smartercontact_conversations;
CREATE TRIGGER trg_conversation_label_history
  AFTER INSERT OR UPDATE OF labels ON smartercontact_conversations
  FOR EACH ROW EXECUTE FUNCTION log_conversation_label_change();

CREATE OR REPLACE FUNCTION block_conversation_label_history_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'conversation_label_history is append-only';
END;
$$;

DROP TRIGGER IF EXISTS trg_conversation_label_history_immutable ON conversation_label_history;
CREATE TRIGGER trg_conversation_label_history_immutable
  BEFORE UPDATE OR DELETE ON conversation_label_history
  FOR EACH ROW EXECUTE FUNCTION block_conversation_label_history_edits();

ALTER TABLE conversation_label_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS conversation_label_history_read ON conversation_label_history;
CREATE POLICY conversation_label_history_read ON conversation_label_history
  FOR SELECT TO authenticated
  USING (can_see_sc_contact(contact_id));

GRANT SELECT ON conversation_label_history TO authenticated;

-- The lead-status changes of the conversations linked to a property, and with p_include_owner to the same owner's other
-- properties. Newest first. Runs as the caller, so row security applies.
CREATE OR REPLACE FUNCTION property_lead_history(p_property_id UUID, p_include_owner BOOLEAN DEFAULT true, p_limit INT DEFAULT 300)
RETURNS TABLE (
  changed_at TIMESTAMP WITH TIME ZONE,
  contact_id TEXT,
  contact_name TEXT,
  property_id UUID,
  apn TEXT,
  added TEXT[],
  removed TEXT[],
  labels_after TEXT[],
  source TEXT
)
LANGUAGE sql
STABLE
AS $$
  WITH scope AS (
    SELECT p.id, p.apn_raw
    FROM properties p
    WHERE p.id = p_property_id
       OR (p_include_owner
           AND p.owner_key IS NOT NULL
           AND p.owner_key = (SELECT owner_key FROM properties WHERE id = p_property_id))
  ),
  picked AS (
    SELECT DISTINCT ON (h.id)
      h.id AS history_id, h.changed_at, h.contact_id, c.name AS contact_name, s.id AS property_id, s.apn_raw AS apn,
      h.added, h.removed, h.labels_after, h.source
    FROM conversation_label_history h
    JOIN sc_conversation_properties l ON l.contact_id = h.contact_id
    JOIN scope s ON s.id = l.property_id
    LEFT JOIN smartercontact_conversations c ON c.contact_id = h.contact_id
    ORDER BY h.id, s.id
  )
  SELECT changed_at, contact_id, contact_name, property_id, apn, added, removed, labels_after, source
  FROM picked
  ORDER BY changed_at DESC, history_id DESC
  LIMIT least(greatest(p_limit, 1), 1000)
$$;

GRANT EXECUTE ON FUNCTION property_lead_history(UUID, BOOLEAN, INT) TO authenticated;

-- ============================================================================
-- 2. One combined upload log
-- ============================================================================
CREATE OR REPLACE VIEW upload_history WITH (security_invoker = true) AS
  SELECT 'property_import'::text AS kind, b.id::text AS ref_id, b.created_at, b.created_by, b.filename,
         b.source AS source, b.tags, b.total_rows AS rows_total, b.committed_rows AS rows_saved, b.status
  FROM import_batches b
  UNION ALL
  SELECT 'smartercontact_history', r.id::text, r.created_at, r.created_by, r.filename,
         'smartercontact', '{}'::text[], r.rows_total, r.rows_matched, 'completed'
  FROM smartercontact_import_runs r
  UNION ALL
  SELECT 'marketing_platform', m.id::text, m.created_at, m.created_by, m.filename,
         m.platform, m.tags, m.rows_total, m.rows_matched, 'completed'
  FROM marketing_import_runs m
  UNION ALL
  SELECT 'skip_trace_file', i.id::text, i.created_at, i.created_by, i.filename,
         i.provider, '{}'::text[], i.rows_total, i.rows_matched, 'completed'
  FROM skip_trace_imports i;

GRANT SELECT ON upload_history TO authenticated;

-- Supabase also grants new objects to the signed-out role by default, so it is revoked by name.
REVOKE ALL ON upload_history FROM anon;
REVOKE ALL ON conversation_label_history FROM anon;
REVOKE ALL ON FUNCTION property_lead_history(UUID, BOOLEAN, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION property_lead_history(UUID, BOOLEAN, INT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
