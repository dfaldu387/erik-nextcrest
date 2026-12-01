-- NextCrest migration 069
-- 1. A real audit log of user actions (activity_logs), written by the database so it cannot be skipped or spoofed.
-- 2. A unified marketing timeline for a property (and the owner's other properties) across every platform.
--
-- Audit log rules (docs/BUSINESS_RULES.md: "Never skip audit logging for important actions"):
--   - Rows are added by triggers and by log_activity(), which stamp the signed-in user. Nobody can insert a row naming
--     someone else, and nobody can edit or delete a row (an admin included): the log is append-only.
--   - Only admins and owners can read it.
--   - Logged by trigger: imports (started, finished, discarded), property merges, role changes, permission changes,
--     marketing history uploads, SmarterContact exclusion exports. Exports and orders made in the app call log_activity().

BEGIN;

-- ============================================================================
-- 1. Audit log
-- ============================================================================

-- Stamps one row for the signed-in user (null for the server or a background job).
CREATE OR REPLACE FUNCTION write_activity(
  p_action TEXT, p_entity_type TEXT, p_entity_id TEXT, p_before JSONB, p_after JSONB, p_source TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO activity_logs (user_id, action, entity_type, entity_id, before_values, after_values, source, status)
  VALUES ((SELECT id FROM profiles WHERE id = auth.uid()), p_action, p_entity_type, p_entity_id, p_before, p_after, p_source, 'ok');
END;
$$;

-- Supabase also grants new functions to anon and authenticated by default, so they are revoked by name. Only the triggers
-- (which run as the owner) and log_activity() may write to the log; nobody can call this directly to invent an entry.
REVOKE ALL ON FUNCTION write_activity(TEXT, TEXT, TEXT, JSONB, JSONB, TEXT) FROM PUBLIC, anon, authenticated;

-- For actions that happen in the app (a file download, a skip-trace order). Signed-in users only; the user is always the caller.
CREATE OR REPLACE FUNCTION log_activity(p_action TEXT, p_entity_type TEXT DEFAULT NULL, p_entity_id TEXT DEFAULT NULL, p_details JSONB DEFAULT NULL)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sign in to record an action';
  END IF;
  IF p_action IS NULL OR p_action !~ '^[a-z_]+\.[a-z_]+$' THEN
    RAISE EXCEPTION 'The action must look like "export.csv"';
  END IF;
  IF p_details IS NOT NULL AND length(p_details::text) > 8000 THEN
    RAISE EXCEPTION 'The details are too large';
  END IF;
  PERFORM write_activity(p_action, left(p_entity_type, 60), left(p_entity_id, 200), NULL, p_details, 'app');
END;
$$;

REVOKE ALL ON FUNCTION log_activity(TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION log_activity(TEXT, TEXT, TEXT, JSONB) TO authenticated;

-- Append-only: no update and no delete, from anyone.
CREATE OR REPLACE FUNCTION block_activity_log_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'activity_logs is append-only';
END;
$$;

DROP TRIGGER IF EXISTS trg_activity_logs_immutable ON activity_logs;
CREATE TRIGGER trg_activity_logs_immutable
  BEFORE UPDATE OR DELETE ON activity_logs
  FOR EACH ROW EXECUTE FUNCTION block_activity_log_edits();

-- Nobody writes a row directly (that is how a row could name someone else). Only admins and owners read.
DROP POLICY IF EXISTS "System can insert activity logs" ON activity_logs;
DROP POLICY IF EXISTS "Only admins can delete activity logs" ON activity_logs;
DROP POLICY IF EXISTS "Users can view activity logs" ON activity_logs;
DROP POLICY IF EXISTS activity_logs_read ON activity_logs;
CREATE POLICY activity_logs_read ON activity_logs
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles p WHERE p.id = auth.uid() AND p.role IN ('admin', 'owner')));
GRANT SELECT ON activity_logs TO authenticated;

-- Imports
CREATE OR REPLACE FUNCTION log_import_batch_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM write_activity('import.started', 'import_batch', NEW.id::text, NULL,
      jsonb_build_object('filename', NEW.filename, 'source', NEW.source, 'tags', to_jsonb(NEW.tags), 'total_rows', NEW.total_rows, 'new_rows', NEW.new_rows), 'trigger');
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM write_activity('import.' || NEW.status, 'import_batch', NEW.id::text, jsonb_build_object('status', OLD.status),
      jsonb_build_object('filename', NEW.filename, 'committed_rows', NEW.committed_rows, 'failed_rows', NEW.failed_rows), 'trigger');
    RETURN NEW;
  ELSE
    PERFORM write_activity('import.discarded', 'import_batch', OLD.id::text,
      jsonb_build_object('filename', OLD.filename, 'new_rows', OLD.new_rows, 'committed_rows', OLD.committed_rows), NULL, 'trigger');
    RETURN OLD;
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_log_import_insert ON import_batches;
CREATE TRIGGER trg_log_import_insert AFTER INSERT ON import_batches FOR EACH ROW EXECUTE FUNCTION log_import_batch_change();
DROP TRIGGER IF EXISTS trg_log_import_status ON import_batches;
CREATE TRIGGER trg_log_import_status AFTER UPDATE OF status ON import_batches
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('completed', 'completed_with_errors', 'failed'))
  EXECUTE FUNCTION log_import_batch_change();
DROP TRIGGER IF EXISTS trg_log_import_delete ON import_batches;
CREATE TRIGGER trg_log_import_delete BEFORE DELETE ON import_batches FOR EACH ROW EXECUTE FUNCTION log_import_batch_change();

-- Property merges
CREATE OR REPLACE FUNCTION log_property_merge()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM write_activity('property.merged', 'property', NEW.target_property_id::text, NULL,
    jsonb_build_object('source_property_id', NEW.source_property_id, 'notes', NEW.notes), 'trigger');
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_log_property_merge ON property_merge_history;
CREATE TRIGGER trg_log_property_merge AFTER INSERT ON property_merge_history FOR EACH ROW EXECUTE FUNCTION log_property_merge();

-- Role and permission changes
CREATE OR REPLACE FUNCTION log_role_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM write_activity('user.role_changed', 'user', NEW.id::text, jsonb_build_object('role', OLD.role), jsonb_build_object('role', NEW.role, 'email', NEW.email), 'trigger');
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_log_role_change ON profiles;
CREATE TRIGGER trg_log_role_change AFTER UPDATE OF role ON profiles
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role) EXECUTE FUNCTION log_role_change();

CREATE OR REPLACE FUNCTION log_permission_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM write_activity('permission.changed', 'role_permission', NEW.role || '/' || NEW.area,
    CASE WHEN TG_OP = 'UPDATE' THEN jsonb_build_object('access', OLD.access) END, jsonb_build_object('access', NEW.access), 'trigger');
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_log_permission_insert ON role_permissions;
CREATE TRIGGER trg_log_permission_insert AFTER INSERT ON role_permissions FOR EACH ROW EXECUTE FUNCTION log_permission_change();
DROP TRIGGER IF EXISTS trg_log_permission_update ON role_permissions;
CREATE TRIGGER trg_log_permission_update AFTER UPDATE OF access ON role_permissions
  FOR EACH ROW WHEN (OLD.access IS DISTINCT FROM NEW.access) EXECUTE FUNCTION log_permission_change();

-- Marketing history uploads (other platforms and SmarterContact) and SmarterContact exclusion exports
CREATE OR REPLACE FUNCTION log_marketing_upload()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_TABLE_NAME = 'marketing_import_runs' THEN
    PERFORM write_activity('marketing.imported', 'marketing_import_run', NEW.id::text, NULL,
      jsonb_build_object('platform', NEW.platform, 'channel', NEW.channel, 'filename', NEW.filename, 'campaign', NEW.campaign_name, 'tags', to_jsonb(NEW.tags), 'rows', NEW.rows_total, 'matched', NEW.rows_matched), 'trigger');
  ELSE
    PERFORM write_activity('marketing.imported', 'smartercontact_import_run', NEW.id::text, NULL,
      jsonb_build_object('platform', 'smartercontact', 'filename', NEW.filename, 'rows', NEW.rows_total, 'matched', NEW.rows_matched), 'trigger');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_log_marketing_upload ON marketing_import_runs;
CREATE TRIGGER trg_log_marketing_upload AFTER INSERT ON marketing_import_runs FOR EACH ROW EXECUTE FUNCTION log_marketing_upload();
DROP TRIGGER IF EXISTS trg_log_sc_upload ON smartercontact_import_runs;
CREATE TRIGGER trg_log_sc_upload AFTER INSERT ON smartercontact_import_runs FOR EACH ROW EXECUTE FUNCTION log_marketing_upload();

CREATE OR REPLACE FUNCTION log_exclusion_export()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM write_activity('export.exclusion', 'exclusion_export', NEW.id::text, NULL,
    jsonb_build_object('filename', NEW.filename, 'parcels', NEW.parcel_count), 'trigger');
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_log_exclusion_export ON exclusion_exports;
CREATE TRIGGER trg_log_exclusion_export AFTER INSERT ON exclusion_exports FOR EACH ROW EXECUTE FUNCTION log_exclusion_export();

-- ============================================================================
-- 2. Unified marketing timeline
-- ============================================================================

-- Every outreach to a property, across platforms, newest first: outreach uploaded from other platforms
-- (marketing_events) and SmarterContact texts in both directions. With p_include_owner the same owner's other
-- properties are included, so a person is not contacted twice through different parcels. Runs as the caller, so row
-- security applies: a marketing user sees only the account's own SmarterContact messages and properties.
CREATE OR REPLACE FUNCTION property_marketing_timeline(p_property_id UUID, p_include_owner BOOLEAN DEFAULT true, p_limit INT DEFAULT 300)
RETURNS TABLE (
  occurred_at TIMESTAMP WITH TIME ZONE,
  property_id UUID,
  apn TEXT,
  platform TEXT,
  channel TEXT,
  direction TEXT,
  campaign TEXT,
  phone TEXT,
  detail TEXT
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
  events AS (
    SELECT e.event_date AS occurred_at, s.id AS property_id, s.apn_raw AS apn,
           coalesce(e.source_platform, 'unknown') AS platform,
           CASE e.event_type WHEN 'sms_sent' THEN 'sms' WHEN 'mail_sent' THEN 'direct_mail' WHEN 'call_made' THEN 'cold_call'
                             WHEN 'email_sent' THEN 'email' ELSE e.event_type END AS channel,
           'outbound'::text AS direction,
           c.name AS campaign, e.phone_number AS phone, e.message_status AS detail
    FROM marketing_events e
    JOIN scope s ON s.id = e.property_id
    LEFT JOIN campaigns c ON c.id = e.campaign_id
    UNION ALL
    SELECT m.created_at, s.id, s.apn_raw, 'smartercontact', 'sms',
           CASE m.direction WHEN 'outgoing' THEN 'outbound' ELSE 'inbound' END,
           NULL::text, NULL::text, left(m.content, 160)
    FROM smartercontact_messages m
    JOIN sc_conversation_properties l ON l.contact_id = m.contact_id
    JOIN scope s ON s.id = l.property_id
  )
  SELECT occurred_at, property_id, apn, platform, channel, direction, campaign, phone, detail
  FROM events
  ORDER BY occurred_at DESC NULLS LAST
  LIMIT least(greatest(p_limit, 1), 1000)
$$;

GRANT EXECUTE ON FUNCTION property_marketing_timeline(UUID, BOOLEAN, INT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
