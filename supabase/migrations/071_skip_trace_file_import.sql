-- NextCrest migration 071
-- Import a skip-trace output file (for example one downloaded from the Land Portal web app, or from another provider),
-- so its phones join the same tables as the ones loaded from the API (skip_trace_results and skip_trace_phones, migration 066).
--
--   skip_trace_imports           one row per file saved: who, when, provider, counts. The file's job id is a hash of its
--                                content, so saving the same file twice changes nothing.
--   skip_trace_import()          matches each row to an owner and saves (or only previews, with p_apply = false).
--
-- A row is matched to an owner key in order of trust:
--   1. an owner key the file carries (orders made in the app send one);
--   2. the parcel (state, county, APN) when it is one of our properties: the owner we hold for it, and that property;
--   3. the owner name plus mailing address, built the same way owner keys are built (sc_owner_key).
-- A parcel that matches more than one property is not used. A row that matches nothing is counted, never guessed at.
-- Everything is set-based, so a file of tens of thousands of rows stays well inside the database's statement time limit.

BEGIN;

CREATE TABLE IF NOT EXISTS skip_trace_imports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  created_by UUID REFERENCES profiles(id) ON DELETE SET NULL,
  job_id TEXT NOT NULL UNIQUE,              -- "import:" + a hash of the file content; also the skip_trace_job_id of its rows
  filename TEXT NOT NULL,
  provider TEXT NOT NULL,
  rows_total INT NOT NULL,
  rows_matched INT NOT NULL,                -- rows attributed to an owner
  rows_unmatched INT NOT NULL,
  owners INT NOT NULL,
  phones_added INT NOT NULL
);

ALTER TABLE skip_trace_imports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS skip_trace_imports_read ON skip_trace_imports;
CREATE POLICY skip_trace_imports_read ON skip_trace_imports FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles p WHERE p.id = auth.uid() AND p.role IN ('admin', 'owner', 'data_manager')));
GRANT SELECT ON skip_trace_imports TO authenticated;

-- Audit trail: a saved file is logged with its name, provider and counts.
CREATE OR REPLACE FUNCTION log_skip_trace_import()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM write_activity('skiptrace.imported', 'skip_trace_import', NEW.id::text, NULL,
    jsonb_build_object('filename', NEW.filename, 'provider', NEW.provider, 'rows', NEW.rows_total, 'owners', NEW.owners, 'phones', NEW.phones_added), 'trigger');
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_log_skip_trace_import ON skip_trace_imports;
CREATE TRIGGER trg_log_skip_trace_import AFTER INSERT ON skip_trace_imports FOR EACH ROW EXECUTE FUNCTION log_skip_trace_import();

-- p_rows is a list of
--   {"owner_key":"", "apn":"", "state":"", "county":"", "name":"", "mail_address":"", "mail_state":"", "mail_zip":"",
--    "property_id":"", "phones":[{"phone":"3525550100","rank":1,"lineType":"Mobile","dncFlags":["DNC"]}]}
-- Returns the counts. With p_apply = false nothing is written.
CREATE OR REPLACE FUNCTION skip_trace_import(p_filename TEXT, p_provider TEXT, p_job_id TEXT, p_rows JSONB, p_apply BOOLEAN DEFAULT false)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_role TEXT;
  v_total INT;
  v_already BOOLEAN;
  v_by_column INT;
  v_by_parcel INT;
  v_by_name INT;
  v_unmatched INT;
  v_owners INT;
  v_owners_with_phone INT;
  v_owners_known INT;
  v_phones INT;
  v_phones_new INT := 0;
  v_added INT := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Sign in to import skip-trace results';
  END IF;
  SELECT role INTO v_role FROM profiles WHERE id = v_uid;
  IF v_role IS NULL OR v_role NOT IN ('admin', 'owner', 'data_manager') THEN
    RAISE EXCEPTION 'Your account cannot import skip-trace results';
  END IF;
  IF coalesce(btrim(p_filename), '') = '' OR coalesce(btrim(p_provider), '') = '' THEN
    RAISE EXCEPTION 'The file name and the provider are required';
  END IF;
  IF p_job_id IS NULL OR p_job_id !~ '^import:[0-9a-f]{16,64}$' THEN
    RAISE EXCEPTION 'The file id is not valid';
  END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'The rows must be a list';
  END IF;
  v_total := jsonb_array_length(p_rows);
  IF v_total = 0 OR v_total > 50000 THEN
    RAISE EXCEPTION 'A file must have between 1 and 50,000 rows';
  END IF;

  DROP TABLE IF EXISTS _sti_rows;
  DROP TABLE IF EXISTS _sti_parcels;
  DROP TABLE IF EXISTS _sti_resolved;
  DROP TABLE IF EXISTS _sti_phones;

  CREATE TEMP TABLE _sti_rows ON COMMIT DROP AS
  SELECT
    e.ord::int AS ord,
    nullif(btrim(e.value->>'owner_key'), '') AS file_owner_key,
    smartercontact_norm_apn(e.value->>'apn') AS napn,
    upper(btrim(coalesce(e.value->>'state', ''))) AS st,
    lower(regexp_replace(btrim(coalesce(e.value->>'county', '')), '\s+county$', '', 'i')) AS co,
    sc_owner_key(e.value->>'name', e.value->>'mail_address', NULL, e.value->>'mail_state', e.value->>'mail_zip') AS name_key,
    CASE WHEN e.value->>'property_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (e.value->>'property_id')::uuid END AS file_property_id,
    CASE WHEN jsonb_typeof(e.value->'phones') = 'array' THEN e.value->'phones' ELSE '[]'::jsonb END AS phones
  FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e(value, ord);

  -- Our properties in the counties the file mentions, by normalised state, county and APN. n > 1 means ambiguous.
  CREATE TEMP TABLE _sti_parcels ON COMMIT DROP AS
  SELECT
    upper(btrim(p.state)) AS st,
    lower(regexp_replace(btrim(coalesce(p.county, '')), '\s+county$', '', 'i')) AS co,
    smartercontact_norm_apn(p.apn_raw) AS napn,
    (array_agg(p.id))[1] AS property_id,
    (array_agg(p.owner_key))[1] AS owner_key,
    count(*) AS n
  FROM properties p
  WHERE upper(btrim(p.state)) IN (SELECT DISTINCT st FROM _sti_rows)
    AND p.apn_raw IS NOT NULL
  GROUP BY 1, 2, 3;

  CREATE TEMP TABLE _sti_resolved ON COMMIT DROP AS
  SELECT
    r.ord,
    r.phones,
    coalesce(r.file_owner_key, CASE WHEN pc.n = 1 THEN pc.owner_key END, r.name_key) AS owner_key,
    CASE
      WHEN r.file_owner_key IS NOT NULL THEN 'column'
      WHEN pc.n = 1 AND pc.owner_key IS NOT NULL THEN 'parcel'
      WHEN r.name_key IS NOT NULL THEN 'name_address'
    END AS via,
    CASE WHEN pc.n = 1 THEN pc.property_id ELSE r.file_property_id END AS property_id
  FROM _sti_rows r
  LEFT JOIN _sti_parcels pc ON pc.st = r.st AND pc.co = r.co AND pc.napn = r.napn AND r.napn <> '';

  CREATE TEMP TABLE _sti_phones ON COMMIT DROP AS
  SELECT DISTINCT ON (x.owner_key, x.phone) x.owner_key, x.phone, x.rank, x.line_type, x.dnc_flags
  FROM (
    SELECT
      z.owner_key,
      right(regexp_replace(coalesce(p->>'phone', ''), '\D', '', 'g'), 10) AS phone,
      least(greatest(coalesce((p->>'rank')::int, 6), 1), 6) AS rank,
      nullif(p->>'lineType', '') AS line_type,
      ARRAY(SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(p->'dncFlags') = 'array' THEN p->'dncFlags' ELSE '[]'::jsonb END)) AS dnc_flags
    FROM _sti_resolved z
    CROSS JOIN LATERAL jsonb_array_elements(z.phones) AS p
    WHERE z.owner_key IS NOT NULL
  ) x
  WHERE x.phone ~ '^[0-9]{10}$'
  ORDER BY x.owner_key, x.phone, x.rank;

  SELECT count(*) FILTER (WHERE via = 'column'), count(*) FILTER (WHERE via = 'parcel'), count(*) FILTER (WHERE via = 'name_address'),
         count(*) FILTER (WHERE via IS NULL)
    INTO v_by_column, v_by_parcel, v_by_name, v_unmatched
    FROM _sti_resolved;

  SELECT count(DISTINCT owner_key) INTO v_owners FROM _sti_resolved WHERE owner_key IS NOT NULL;
  SELECT count(DISTINCT z.owner_key) INTO v_owners_with_phone FROM _sti_resolved z WHERE z.owner_key IN (SELECT owner_key FROM _sti_phones);
  SELECT count(*) INTO v_phones FROM _sti_phones;
  SELECT count(DISTINCT z.owner_key) INTO v_owners_known
    FROM _sti_resolved z
    WHERE z.owner_key IS NOT NULL
      AND EXISTS (SELECT 1 FROM skip_trace_results r WHERE r.owner_key = z.owner_key AND r.skip_trace_job_id <> p_job_id);
  SELECT EXISTS (SELECT 1 FROM skip_trace_imports WHERE job_id = p_job_id) INTO v_already;

  IF p_apply AND NOT v_already THEN
    INSERT INTO skip_trace_results (owner_key, property_id, skip_trace_job_id, outcome, phone_count, traced_at)
    SELECT o.owner_key, o.property_id, p_job_id,
           CASE WHEN coalesce(ph.n, 0) > 0 THEN 'matched' ELSE 'no_match' END, coalesce(ph.n, 0)::int, now()
    FROM (
      SELECT z.owner_key, (array_agg(z.property_id) FILTER (WHERE z.property_id IS NOT NULL))[1] AS property_id
      FROM _sti_resolved z WHERE z.owner_key IS NOT NULL GROUP BY z.owner_key
    ) o
    LEFT JOIN (SELECT owner_key, count(*) AS n FROM _sti_phones GROUP BY owner_key) ph ON ph.owner_key = o.owner_key
    ON CONFLICT (owner_key, skip_trace_job_id) DO NOTHING;

    INSERT INTO skip_trace_phones (owner_key, skip_trace_job_id, phone_number, phone_rank, line_type, dnc_flags)
    SELECT owner_key, p_job_id, phone, rank, line_type, dnc_flags FROM _sti_phones
    ON CONFLICT (owner_key, skip_trace_job_id, phone_number) DO NOTHING;
    GET DIAGNOSTICS v_added = ROW_COUNT;

    INSERT INTO skip_trace_imports (created_by, job_id, filename, provider, rows_total, rows_matched, rows_unmatched, owners, phones_added)
    VALUES (v_uid, p_job_id, btrim(p_filename), btrim(p_provider), v_total, v_total - v_unmatched, v_unmatched, v_owners, v_added);
    v_phones_new := v_added;
  END IF;

  RETURN jsonb_build_object(
    'applied', p_apply AND NOT v_already,
    'already_imported', v_already,
    'rows_total', v_total,
    'via_column', v_by_column,
    'via_parcel', v_by_parcel,
    'via_name_address', v_by_name,
    'unmatched', v_unmatched,
    'owners', v_owners,
    'owners_with_phone', v_owners_with_phone,
    'owners_already_traced', v_owners_known,
    'phones', v_phones,
    'phones_added', v_phones_new
  );
END;
$$;

REVOKE ALL ON FUNCTION skip_trace_import(TEXT, TEXT, TEXT, JSONB, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION skip_trace_import(TEXT, TEXT, TEXT, JSONB, BOOLEAN) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
