-- Master database hardening (audit findings R1, R2, R3, R6, R7, R10, R11).
-- 1. Parcel identity the database enforces (fips, normalised APN, Land Portal property ID).
-- 2. Owners and co-owners with history (property_owners).
-- 3. Export submissions that cannot be submitted twice.
-- 4. Nothing is deleted with an import: rows are archived first. Completed imports cannot be rewritten.
-- 5. Audit rows for do-not-call, account access, roles, filters. Do-not-call rows cannot be deleted by users.
-- 6. Signed-out role loses all table and function access.
-- 7. Provider / cost / retry columns, marketing event identifiers, indexes, and tables that had no migration.

BEGIN;

-- ============================================================ 1. Parcel identity
ALTER TABLE properties ADD COLUMN IF NOT EXISTS landportal_property_id TEXT;

-- Same rule as the browser (src/lib/duplicates.ts normalizeApn): strip separators, upper-case, keep leading zeros.
CREATE OR REPLACE FUNCTION parcel_apn_key(p TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT nullif(upper(regexp_replace(coalesce(p, ''), '[[:space:]\-._/]', '', 'g')), '')
$$;

CREATE OR REPLACE FUNCTION set_property_parcel_keys()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_fips TEXT := NEW.import_fields ->> 'Parcel FIPS';
  v_pid  TEXT := NEW.import_fields ->> 'propertyID';
BEGIN
  IF NEW.apn_raw IS NOT NULL THEN
    NEW.apn_normalized := parcel_apn_key(NEW.apn_raw);
  END IF;
  IF NEW.fips IS NULL AND v_fips ~ '^[0-9]{4,5}$' THEN
    NEW.fips := lpad(v_fips, 5, '0');
  END IF;
  IF NEW.landportal_property_id IS NULL AND coalesce(v_pid, '') <> '' THEN
    NEW.landportal_property_id := v_pid;
  END IF;
  RETURN NEW;
END;
$$;

-- Backfill without firing the history, updated_at and owner triggers (nothing about the parcel actually changed).
ALTER TABLE properties DISABLE TRIGGER USER;
UPDATE properties
SET apn_normalized = parcel_apn_key(apn_raw),
    fips = coalesce(fips, CASE WHEN import_fields ->> 'Parcel FIPS' ~ '^[0-9]{4,5}$' THEN lpad(import_fields ->> 'Parcel FIPS', 5, '0') END),
    landportal_property_id = coalesce(landportal_property_id, nullif(import_fields ->> 'propertyID', ''))
WHERE apn_normalized IS DISTINCT FROM parcel_apn_key(apn_raw)
   OR (fips IS NULL AND import_fields ->> 'Parcel FIPS' ~ '^[0-9]{4,5}$')
   OR (landportal_property_id IS NULL AND coalesce(import_fields ->> 'propertyID', '') <> '');
ALTER TABLE properties ENABLE TRIGGER USER;

DROP TRIGGER IF EXISTS trg_properties_parcel_keys ON properties;
CREATE TRIGGER trg_properties_parcel_keys
  BEFORE INSERT OR UPDATE OF apn_raw, import_fields, fips ON properties
  FOR EACH ROW EXECUTE FUNCTION set_property_parcel_keys();

-- One property per state + county + parcel, and per Land Portal property ID. Fails (and rolls everything back) if live data already has duplicates.
CREATE UNIQUE INDEX IF NOT EXISTS properties_state_county_apn_key
  ON properties (upper(state), lower(county), apn_normalized)
  WHERE apn_normalized IS NOT NULL AND apn_normalized <> '' AND state IS NOT NULL AND county IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS properties_landportal_property_id_key
  ON properties (landportal_property_id)
  WHERE landportal_property_id IS NOT NULL;

-- ============================================================ 2. Owners and co-owners, with history
ALTER TABLE property_owners ADD COLUMN IF NOT EXISTS valid_from TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE property_owners ADD COLUMN IF NOT EXISTS valid_to TIMESTAMPTZ;
ALTER TABLE property_owners ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'import';
ALTER TABLE property_owners ADD COLUMN IF NOT EXISTS full_name TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS property_owners_current_key
  ON property_owners (property_id, owner_sequence) WHERE valid_to IS NULL;

CREATE OR REPLACE FUNCTION sync_property_owners()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  seq INT;
  v_full TEXT; v_first TEXT; v_last TEXT; v_corp BOOLEAN;
  v_cur property_owners%ROWTYPE;
BEGIN
  FOR seq IN 1..2 LOOP
    v_full  := nullif(btrim(NEW.import_fields ->> format('Owner %s Full Name', seq)), '');
    v_first := nullif(btrim(NEW.import_fields ->> format('Owner %s First Name', seq)), '');
    v_last  := nullif(btrim(NEW.import_fields ->> format('Owner %s Last Name', seq)), '');
    v_corp  := upper(coalesce(NEW.import_fields ->> format('Owner %s Corp Indicator', seq), '')) IN ('T', 'TRUE', 'Y', 'YES', '1');
    SELECT * INTO v_cur FROM property_owners WHERE property_id = NEW.id AND owner_sequence = seq AND valid_to IS NULL;
    IF v_full IS NULL THEN
      CONTINUE;
    END IF;
    IF FOUND AND v_cur.full_name IS NOT DISTINCT FROM v_full THEN
      CONTINUE;
    END IF;
    IF FOUND THEN
      UPDATE property_owners SET valid_to = now() WHERE id = v_cur.id;
    END IF;
    INSERT INTO property_owners (property_id, owner_sequence, first_name, last_name, company_name, full_name, source)
    VALUES (NEW.id, seq, CASE WHEN v_corp THEN NULL ELSE v_first END, CASE WHEN v_corp THEN NULL ELSE v_last END, CASE WHEN v_corp THEN v_full END, v_full, 'import');
  END LOOP;
  RETURN NULL;
END;
$$;

INSERT INTO property_owners (property_id, owner_sequence, first_name, last_name, company_name, full_name, source)
SELECT p.id, s.seq,
       CASE WHEN s.corp THEN NULL ELSE s.first_name END,
       CASE WHEN s.corp THEN NULL ELSE s.last_name END,
       CASE WHEN s.corp THEN s.full_name END,
       s.full_name, 'import'
FROM properties p
CROSS JOIN LATERAL (
  SELECT g.seq,
         nullif(btrim(p.import_fields ->> format('Owner %s Full Name', g.seq)), '') AS full_name,
         nullif(btrim(p.import_fields ->> format('Owner %s First Name', g.seq)), '') AS first_name,
         nullif(btrim(p.import_fields ->> format('Owner %s Last Name', g.seq)), '') AS last_name,
         upper(coalesce(p.import_fields ->> format('Owner %s Corp Indicator', g.seq), '')) IN ('T', 'TRUE', 'Y', 'YES', '1') AS corp
  FROM generate_series(1, 2) AS g(seq)
) s
WHERE s.full_name IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM property_owners o WHERE o.property_id = p.id AND o.owner_sequence = s.seq AND o.valid_to IS NULL);

DROP TRIGGER IF EXISTS trg_properties_sync_owners ON properties;
CREATE TRIGGER trg_properties_sync_owners
  AFTER INSERT OR UPDATE OF import_fields ON properties
  FOR EACH ROW EXECUTE FUNCTION sync_property_owners();

-- ============================================================ 3. Export submissions (no double purchase)
CREATE TABLE IF NOT EXISTS export_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  request_key TEXT NOT NULL,
  property_count INT NOT NULL,
  task_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'submitted', 'failed')),
  error TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS export_submissions_open_key
  ON export_submissions (request_key) WHERE status IN ('pending', 'submitted');
ALTER TABLE export_submissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON export_submissions FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION claim_export_submission(p_key TEXT, p_count INT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role TEXT;
  v_id UUID;
  v_row export_submissions%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Sign in to start an export'; END IF;
  SELECT role INTO v_role FROM profiles WHERE id = auth.uid();
  IF v_role IS NULL OR v_role NOT IN ('admin', 'owner', 'data_manager') THEN
    RAISE EXCEPTION 'Your account cannot start exports';
  END IF;
  -- A request stuck for ten minutes is treated as failed so it can be tried again.
  UPDATE export_submissions SET status = 'failed', error = 'No answer after 10 minutes'
  WHERE request_key = p_key AND status = 'pending' AND created_at < now() - interval '10 minutes';

  INSERT INTO export_submissions (created_by, request_key, property_count)
  VALUES (auth.uid(), p_key, p_count)
  ON CONFLICT (request_key) WHERE status IN ('pending', 'submitted') DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NOT NULL THEN
    RETURN jsonb_build_object('claimed', true, 'id', v_id);
  END IF;
  SELECT * INTO v_row FROM export_submissions WHERE request_key = p_key AND status IN ('pending', 'submitted') ORDER BY created_at DESC LIMIT 1;
  RETURN jsonb_build_object('claimed', false, 'id', v_row.id, 'status', v_row.status, 'task_id', v_row.task_id, 'created_at', v_row.created_at);
END;
$$;

CREATE OR REPLACE FUNCTION finish_export_submission(p_id UUID, p_task_id TEXT, p_error TEXT DEFAULT NULL)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Sign in to finish an export'; END IF;
  UPDATE export_submissions
  SET task_id = p_task_id,
      status = CASE WHEN p_task_id IS NOT NULL AND p_error IS NULL THEN 'submitted' ELSE 'failed' END,
      error = p_error
  WHERE id = p_id AND (created_by = auth.uid() OR EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND role IN ('admin', 'owner')));
END;
$$;

-- ============================================================ 4. Nothing is lost with an import; completed imports are fixed
CREATE TABLE IF NOT EXISTS discarded_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  discarded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  discarded_by UUID,
  batch_id UUID NOT NULL,
  table_name TEXT NOT NULL,
  row_data JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_discarded_records_batch ON discarded_records (batch_id);
ALTER TABLE discarded_records ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON discarded_records FROM PUBLIC, anon, authenticated;
GRANT SELECT ON discarded_records TO authenticated;
DROP POLICY IF EXISTS discarded_records_read ON discarded_records;
CREATE POLICY discarded_records_read ON discarded_records FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND role IN ('admin', 'owner')));

CREATE OR REPLACE FUNCTION block_discarded_records_edits()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Discarded records are a permanent archive';
END;
$$;
DROP TRIGGER IF EXISTS trg_discarded_records_immutable ON discarded_records;
CREATE TRIGGER trg_discarded_records_immutable BEFORE UPDATE OR DELETE ON discarded_records
  FOR EACH ROW EXECUTE FUNCTION block_discarded_records_edits();

CREATE OR REPLACE FUNCTION discard_import_batch(p_batch UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role TEXT;
  v_properties INT := 0;
  v_batches INT := 0;
  v_archived INT := 0;
  v_n INT;
  r RECORD;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sign in to discard an import';
  END IF;
  SELECT role INTO v_role FROM profiles WHERE id = auth.uid();
  IF v_role IS NULL OR v_role NOT IN ('admin', 'owner', 'data_manager') THEN
    RAISE EXCEPTION 'Your account cannot discard imports';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM import_batches WHERE id = p_batch) THEN
    RAISE EXCEPTION 'The import was not found';
  END IF;

  -- Archive every row that would go with these properties (anything with ON DELETE CASCADE), then the properties and the batch.
  FOR r IN
    SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f' AND c.confrelid = 'public.properties'::regclass AND c.confdeltype = 'c' AND array_length(c.conkey, 1) = 1
  LOOP
    EXECUTE format(
      'INSERT INTO discarded_records (discarded_by, batch_id, table_name, row_data)
       SELECT auth.uid(), $1, %L, to_jsonb(t) FROM %s t WHERE t.%I IN (SELECT id FROM properties WHERE import_batch_id = $1)',
      r.tbl, r.tbl, r.col) USING p_batch;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_archived := v_archived + v_n;
  END LOOP;
  INSERT INTO discarded_records (discarded_by, batch_id, table_name, row_data)
  SELECT auth.uid(), p_batch, 'properties', to_jsonb(p) FROM properties p WHERE p.import_batch_id = p_batch;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_archived := v_archived + v_n;
  INSERT INTO discarded_records (discarded_by, batch_id, table_name, row_data)
  SELECT auth.uid(), p_batch, 'import_batches', to_jsonb(b) FROM import_batches b WHERE b.id = p_batch;

  DELETE FROM properties WHERE import_batch_id = p_batch;
  GET DIAGNOSTICS v_properties = ROW_COUNT;
  DELETE FROM import_batches WHERE id = p_batch;
  GET DIAGNOSTICS v_batches = ROW_COUNT;

  RETURN jsonb_build_object('properties_removed', v_properties, 'batches_removed', v_batches, 'rows_archived', v_archived);
END;
$$;

-- A finished import keeps its file name, counts, source and dates. Tags, source files and the error note can still be added.
CREATE OR REPLACE FUNCTION protect_finished_import_batch()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('completed', 'completed_with_errors', 'failed') AND auth.uid() IS NOT NULL THEN
    IF (NEW.filename, NEW.source, NEW.purchase_date, NEW.total_rows, NEW.new_rows, NEW.existing_rows, NEW.duplicate_rows, NEW.invalid_rows,
        NEW.missing_apn_rows, NEW.committed_rows, NEW.failed_rows, NEW.status, NEW.created_by, NEW.created_at)
       IS DISTINCT FROM
       (OLD.filename, OLD.source, OLD.purchase_date, OLD.total_rows, OLD.new_rows, OLD.existing_rows, OLD.duplicate_rows, OLD.invalid_rows,
        OLD.missing_apn_rows, OLD.committed_rows, OLD.failed_rows, OLD.status, OLD.created_by, OLD.created_at) THEN
      RAISE EXCEPTION 'A finished import cannot be changed';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_import_batches_protect ON import_batches;
CREATE TRIGGER trg_import_batches_protect BEFORE UPDATE ON import_batches
  FOR EACH ROW EXECUTE FUNCTION protect_finished_import_batch();

-- ============================================================ 5. Audit and do-not-call protection
CREATE OR REPLACE FUNCTION audit_row_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old JSONB := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END;
  v_new JSONB := CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END;
BEGIN
  -- Only changes made by a signed-in person; background syncs are recorded in their own logs.
  IF auth.uid() IS NOT NULL THEN
    PERFORM write_activity(TG_ARGV[0] || '.' || lower(TG_OP), TG_TABLE_NAME, coalesce((coalesce(v_new, v_old)) ->> 'id', ''), v_old, v_new, 'db');
  END IF;
  RETURN NULL;
END;
$$;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['phone_suppressions', 'user_sc_accounts', 'sc_account_counties', 'role_permissions', 'saved_filters', 'sc_follow_up_rules'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_audit_%1$s ON %1$I', t);
      EXECUTE format('CREATE TRIGGER trg_audit_%1$s AFTER INSERT OR UPDATE OR DELETE ON %1$I FOR EACH ROW EXECUTE FUNCTION audit_row_change(%2$L)', t, t);
    END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION block_suppression_delete()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF auth.uid() IS NOT NULL THEN
    RAISE EXCEPTION 'Do-not-call entries cannot be deleted';
  END IF;
  RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS trg_phone_suppressions_no_delete ON phone_suppressions;
CREATE TRIGGER trg_phone_suppressions_no_delete BEFORE DELETE ON phone_suppressions
  FOR EACH ROW EXECUTE FUNCTION block_suppression_delete();

-- Phone links only for properties the person can see.
DROP POLICY IF EXISTS "Signed-in users can link phones to properties" ON property_phones;
CREATE POLICY "Signed-in users can link phones to visible properties" ON property_phones
  FOR INSERT TO authenticated WITH CHECK (can_see_property(property_id));

-- ============================================================ 6. Tables and tokens that had no migration (live already has them)
CREATE TABLE IF NOT EXISTS sc_auth (
  id INTEGER PRIMARY KEY,
  client_id TEXT NOT NULL,
  token_endpoint TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  access_token TEXT,
  access_expires_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sc_open_refresh (
  contact_id TEXT PRIMARY KEY,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sc_sync_state (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE sc_auth ENABLE ROW LEVEL SECURITY;
ALTER TABLE sc_open_refresh ENABLE ROW LEVEL SECURITY;
ALTER TABLE sc_sync_state ENABLE ROW LEVEL SECURITY;
-- Tokens are for the server only.
REVOKE ALL ON sc_auth FROM PUBLIC, anon, authenticated;
REVOKE ALL ON sc_open_refresh FROM PUBLIC, anon, authenticated;

-- ============================================================ 7. Records: provider, cost, retry, marketing identifiers
ALTER TABLE skip_trace_results ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'landportal';
ALTER TABLE skip_trace_results ADD COLUMN IF NOT EXISTS cost_tokens NUMERIC;
ALTER TABLE skip_trace_results ADD COLUMN IF NOT EXISTS retry_reason TEXT;
ALTER TABLE skip_trace_orders ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'landportal';
ALTER TABLE skip_trace_orders ADD COLUMN IF NOT EXISTS cost_tokens NUMERIC;
ALTER TABLE skip_trace_orders ADD COLUMN IF NOT EXISTS retry_reason TEXT;
ALTER TABLE marketing_events ADD COLUMN IF NOT EXISTS account_id TEXT;
ALTER TABLE marketing_events ADD COLUMN IF NOT EXISTS channel TEXT;
ALTER TABLE marketing_events ADD COLUMN IF NOT EXISTS tags TEXT[];
ALTER TABLE marketing_events ADD COLUMN IF NOT EXISTS external_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS marketing_events_external_key
  ON marketing_events (source_platform, external_id) WHERE external_id IS NOT NULL;

-- API usage snapshots (requests left, tokens left) per call batch.
CREATE TABLE IF NOT EXISTS api_usage_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  provider TEXT NOT NULL DEFAULT 'landportal',
  endpoint TEXT,
  requests_left INT,
  tokens_left INT
);
ALTER TABLE api_usage_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON api_usage_log FROM PUBLIC, anon, authenticated;
GRANT SELECT ON api_usage_log TO authenticated;
DROP POLICY IF EXISTS api_usage_log_read ON api_usage_log;
CREATE POLICY api_usage_log_read ON api_usage_log FOR SELECT TO authenticated USING (true);

CREATE OR REPLACE FUNCTION record_api_usage(p_endpoint TEXT, p_requests_left INT, p_tokens_left INT DEFAULT NULL)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN; END IF;
  INSERT INTO api_usage_log (created_by, endpoint, requests_left, tokens_left) VALUES (auth.uid(), left(p_endpoint, 80), p_requests_left, p_tokens_left);
END;
$$;

-- ============================================================ 8. Indexes
CREATE INDEX IF NOT EXISTS idx_skip_trace_phones_phone ON skip_trace_phones (phone_number);
CREATE INDEX IF NOT EXISTS idx_skip_trace_results_property ON skip_trace_results (property_id);
CREATE INDEX IF NOT EXISTS idx_skip_trace_order_owners_property ON skip_trace_order_owners (property_id);
CREATE INDEX IF NOT EXISTS idx_marketing_events_platform ON marketing_events (source_platform);
CREATE INDEX IF NOT EXISTS idx_marketing_events_phone ON marketing_events (phone_number);
CREATE INDEX IF NOT EXISTS idx_conversation_label_history_account ON conversation_label_history (account_id);

DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN
    SELECT c.conrelid::regclass::text AS tbl, cl.relname, a.attname AS col
    FROM pg_constraint c
    JOIN pg_class cl ON cl.oid = c.conrelid
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace AND array_length(c.conkey, 1) = 1
      AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1])
  LOOP
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %s (%I)', left('idx_fk_' || r.relname || '_' || r.col, 63), r.tbl, r.col);
  END LOOP;
END $$;

-- ============================================================ 9. Signed-out role: nothing
-- Keep exactly the access signed-in users and the server already have, take everything from the signed-out role and from PUBLIC.
DO $$
DECLARE r RECORD; v_auth BOOLEAN; v_svc BOOLEAN;
BEGIN
  FOR r IN
    SELECT p.oid, p.oid::regprocedure AS sig
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  LOOP
    v_auth := has_function_privilege('authenticated', r.oid, 'EXECUTE');
    v_svc := has_function_privilege('service_role', r.oid, 'EXECUTE');
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', r.sig);
    IF v_auth THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', r.sig); END IF;
    IF v_svc THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.sig); END IF;
  END LOOP;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon;

-- New functions of this file
REVOKE ALL ON FUNCTION claim_export_submission(TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION claim_export_submission(TEXT, INT) TO authenticated;
REVOKE ALL ON FUNCTION finish_export_submission(UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION finish_export_submission(UUID, TEXT, TEXT) TO authenticated;
REVOKE ALL ON FUNCTION record_api_usage(TEXT, INT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION record_api_usage(TEXT, INT, INT) TO authenticated;
REVOKE ALL ON FUNCTION discard_import_batch(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION discard_import_batch(UUID) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
