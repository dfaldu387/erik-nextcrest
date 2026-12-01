-- NextCrest migration 067
-- 1. Owners master table and owner stacking.
-- 2. Marketing history from any platform (direct mail, cold calling, email, other SMS tools), with an upload log.
--
-- Owners: one row per owner_key (name + mailing address, migration 048). The first values seen are kept and never
-- overwritten, so the table is a stable master record. Properties are NOT changed: they still join to an owner through
-- properties.owner_key, so no existing property row is touched (and no updated_at moves).
--
-- Marketing platforms: marketing_platform_import() mirrors smartercontact_import() (migration 016) but takes the platform,
-- channel, campaign and tags with the file, writes a marketing_events row for every outreach (with source_platform), and
-- logs the upload in marketing_import_runs. Re-importing the same file adds nothing new.

BEGIN;

-- ============================================================================
-- 1. Owners
-- ============================================================================
CREATE TABLE IF NOT EXISTS owners (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  owner_key TEXT NOT NULL UNIQUE,
  owner_name TEXT,
  mailing_address TEXT,
  mailing_city TEXT,
  mailing_state TEXT,
  mailing_zip TEXT
);

ALTER TABLE owners ENABLE ROW LEVEL SECURITY;

-- An owner is readable when at least one of their properties is (properties' own row security applies to the caller).
DROP POLICY IF EXISTS owners_read ON owners;
CREATE POLICY owners_read ON owners
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM properties p WHERE p.owner_key = owners.owner_key));

GRANT SELECT ON owners TO authenticated;

CREATE OR REPLACE FUNCTION record_owner()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.owner_key IS NOT NULL THEN
    INSERT INTO owners (owner_key, owner_name, mailing_address, mailing_city, mailing_state, mailing_zip)
    VALUES (NEW.owner_key, NEW.owner_name, NEW.mailing_address, NEW.mailing_city, NEW.mailing_state, NEW.mailing_zip)
    ON CONFLICT (owner_key) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

-- AFTER the BEFORE trigger that sets owner_key (migration 034), so owner_key is final here.
DROP TRIGGER IF EXISTS trg_properties_owner_master ON properties;
CREATE TRIGGER trg_properties_owner_master
  AFTER INSERT OR UPDATE OF owner_name, mailing_address, mailing_city, mailing_state, mailing_zip ON properties
  FOR EACH ROW EXECUTE FUNCTION record_owner();

-- One-time load of the owners that already exist. Inserts into the new table only.
INSERT INTO owners (owner_key, owner_name, mailing_address, mailing_city, mailing_state, mailing_zip)
SELECT DISTINCT ON (p.owner_key) p.owner_key, p.owner_name, p.mailing_address, p.mailing_city, p.mailing_state, p.mailing_zip
FROM properties p
WHERE p.owner_key IS NOT NULL
ORDER BY p.owner_key, p.created_at
ON CONFLICT (owner_key) DO NOTHING;

-- Owner stacking: owners with several properties, across counties and states. Runs as the caller, so each person
-- sees only the properties they may see. skip_traced is true only for roles that can read skip-trace data (migration 066).
CREATE OR REPLACE FUNCTION owner_stacks(p_min_properties INT DEFAULT 2, p_limit INT DEFAULT 200)
RETURNS TABLE (
  owner_key TEXT,
  owner_name TEXT,
  mailing_city TEXT,
  mailing_state TEXT,
  property_count BIGINT,
  county_count BIGINT,
  state_count BIGINT,
  total_acres NUMERIC,
  last_contacted_at TIMESTAMP WITH TIME ZONE,
  skip_traced BOOLEAN
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    p.owner_key,
    o.owner_name,
    o.mailing_city,
    o.mailing_state,
    count(*) AS property_count,
    count(DISTINCT (upper(p.state), lower(p.county))) AS county_count,
    count(DISTINCT upper(p.state)) AS state_count,
    coalesce(sum(p.acreage), 0) AS total_acres,
    max(p.last_contacted_at) AS last_contacted_at,
    EXISTS (SELECT 1 FROM skip_trace_results r WHERE r.owner_key = p.owner_key) AS skip_traced
  FROM properties p
  JOIN owners o ON o.owner_key = p.owner_key
  WHERE p.owner_key IS NOT NULL
  GROUP BY p.owner_key, o.owner_name, o.mailing_city, o.mailing_state
  HAVING count(*) >= greatest(p_min_properties, 2)
  ORDER BY count(*) DESC, p.owner_key
  LIMIT least(greatest(p_limit, 1), 1000)
$$;

GRANT EXECUTE ON FUNCTION owner_stacks(INT, INT) TO authenticated;

-- ============================================================================
-- 2. Marketing history from any platform
-- ============================================================================
CREATE TABLE IF NOT EXISTS marketing_import_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  created_by UUID REFERENCES profiles(id) ON DELETE SET NULL,
  filename TEXT NOT NULL,
  platform TEXT NOT NULL,
  channel TEXT NOT NULL,
  campaign_name TEXT,
  tags TEXT[] NOT NULL DEFAULT '{}',
  rows_total INT NOT NULL,
  rows_matched INT NOT NULL,
  rows_review INT NOT NULL,
  events_added INT NOT NULL,
  contacts_linked INT NOT NULL,
  phones_linked INT NOT NULL,
  review JSONB
);

ALTER TABLE marketing_import_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS marketing_import_runs_read ON marketing_import_runs;
CREATE POLICY marketing_import_runs_read ON marketing_import_runs
  FOR SELECT TO authenticated USING (true);

GRANT SELECT ON marketing_import_runs TO authenticated;

CREATE OR REPLACE FUNCTION marketing_platform_import(
  p_filename TEXT,
  p_platform TEXT,
  p_channel TEXT,
  p_campaign TEXT,
  p_tags TEXT[],
  p_rows JSONB,
  p_apply BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_role TEXT;
  v_platform TEXT := lower(trim(coalesce(p_platform, '')));
  v_channel TEXT := lower(trim(coalesce(p_channel, '')));
  v_event_type TEXT;
  r JSONB;
  v_apn TEXT;
  v_state TEXT;
  v_county TEXT;
  v_phone TEXT;
  v_date TIMESTAMP WITH TIME ZONE;
  v_campaign TEXT;
  v_campaign_id UUID;
  v_prop UUID;
  v_count INT;
  v_phone_id UUID;
  v_pos INT;
  v_inserted INT;
  v_total INT := 0;
  v_matched INT := 0;
  v_events INT := 0;
  v_contacts INT := 0;
  v_phones INT := 0;
  v_review JSONB := '[]'::jsonb;
  v_review_count INT := 0;
  v_run UUID;
  v_tags TEXT[] := coalesce(p_tags, '{}');
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Sign in to import marketing history';
  END IF;
  IF v_platform = '' THEN
    RAISE EXCEPTION 'Choose the platform this file came from';
  END IF;
  IF v_channel NOT IN ('sms', 'direct_mail', 'cold_call', 'email', 'other') THEN
    RAISE EXCEPTION 'Channel must be sms, direct_mail, cold_call, email or other';
  END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'The rows must be a list';
  END IF;

  IF p_apply THEN
    SELECT role INTO v_role FROM profiles WHERE id = v_uid;
    IF v_role IS NULL OR v_role NOT IN ('admin', 'owner', 'data_manager') THEN
      RAISE EXCEPTION 'Your account cannot import marketing history';
    END IF;
  END IF;

  v_event_type := CASE v_channel
    WHEN 'sms' THEN 'sms_sent'
    WHEN 'direct_mail' THEN 'mail_sent'
    WHEN 'cold_call' THEN 'call_made'
    WHEN 'email' THEN 'email_sent'
    ELSE 'outreach' END;

  FOR r IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
    v_total := v_total + 1;
    v_apn := smartercontact_norm_apn(r->>'apn');
    v_state := upper(trim(coalesce(r->>'state', '')));
    v_county := trim(coalesce(r->>'county', ''));
    v_phone := right(regexp_replace(coalesce(r->>'phone', ''), '\D', '', 'g'), 10);
    IF v_phone !~ '^[0-9]{10}$' THEN
      v_phone := NULL;
    END IF;
    -- The campaign comes from the row when the file has one, otherwise from the upload.
    v_campaign := trim(coalesce(nullif(trim(r->>'campaign'), ''), p_campaign, ''));

    IF v_apn = '' OR v_campaign = '' OR (SELECT count(*) FROM properties p
        WHERE upper(p.state) = v_state AND lower(p.county) = lower(v_county)
          AND smartercontact_norm_apn(p.apn_raw) = v_apn) <> 1 THEN
      v_review_count := v_review_count + 1;
      IF v_review_count <= 500 THEN
        v_review := v_review || jsonb_build_array(jsonb_build_object(
          'row', v_total, 'apn', r->>'apn', 'owner', r->>'owner',
          'reason', CASE
            WHEN v_apn = '' THEN 'Missing APN'
            WHEN v_campaign = '' THEN 'No campaign name in the file or on the upload'
            WHEN (SELECT count(*) FROM properties p WHERE upper(p.state) = v_state AND lower(p.county) = lower(v_county)
                    AND smartercontact_norm_apn(p.apn_raw) = v_apn) = 0 THEN 'No property with this APN in the county'
            ELSE 'APN matches more than one property' END));
      END IF;
      CONTINUE;
    END IF;

    SELECT p.id INTO v_prop FROM properties p
     WHERE upper(p.state) = v_state AND lower(p.county) = lower(v_county)
       AND smartercontact_norm_apn(p.apn_raw) = v_apn;

    v_matched := v_matched + 1;
    v_date := coalesce(nullif(r->>'date', '')::timestamp with time zone, now());

    IF p_apply THEN
      IF v_phone IS NOT NULL THEN
        INSERT INTO phone_numbers (phone_number) VALUES (v_phone) ON CONFLICT (phone_number) DO NOTHING;
        SELECT id INTO v_phone_id FROM phone_numbers WHERE phone_number = v_phone;
        SELECT coalesce(max(position), 0) + 1 INTO v_pos FROM property_phones WHERE property_id = v_prop;
        INSERT INTO property_phones (property_id, phone_number_id, position)
        VALUES (v_prop, v_phone_id, v_pos)
        ON CONFLICT (property_id, phone_number_id) DO NOTHING;
        GET DIAGNOSTICS v_inserted = ROW_COUNT;
        v_phones := v_phones + v_inserted;
      END IF;

      SELECT id INTO v_campaign_id FROM campaigns WHERE name = v_campaign AND source = v_platform LIMIT 1;
      IF v_campaign_id IS NULL THEN
        INSERT INTO campaigns (name, source, status, created_by, metadata)
        VALUES (v_campaign, v_platform, 'imported', v_uid,
                jsonb_build_object('channel', v_channel, 'tags', to_jsonb(v_tags), 'filename', p_filename))
        RETURNING id INTO v_campaign_id;
      END IF;

      INSERT INTO campaign_contacts (campaign_id, property_id, phone_number)
      SELECT v_campaign_id, v_prop, v_phone
       WHERE NOT EXISTS (
         SELECT 1 FROM campaign_contacts cc
          WHERE cc.campaign_id = v_campaign_id AND cc.property_id = v_prop
            AND cc.phone_number IS NOT DISTINCT FROM v_phone);
      GET DIAGNOSTICS v_inserted = ROW_COUNT;
      v_contacts := v_contacts + v_inserted;

      -- One marketing event per outreach, so the history shows which platform, channel and campaign. Repeats add nothing.
      INSERT INTO marketing_events (property_id, campaign_id, event_type, event_date, phone_number, source_platform, raw_source_data, processed_at)
      SELECT v_prop, v_campaign_id, v_event_type, v_date, v_phone, v_platform,
             jsonb_build_object('channel', v_channel, 'campaign', v_campaign, 'tags', to_jsonb(v_tags), 'filename', p_filename),
             now()
       WHERE NOT EXISTS (
         SELECT 1 FROM marketing_events e
          WHERE e.property_id = v_prop AND e.campaign_id = v_campaign_id AND e.event_type = v_event_type
            AND e.source_platform = v_platform AND e.event_date = v_date
            AND e.phone_number IS NOT DISTINCT FROM v_phone);
      GET DIAGNOSTICS v_inserted = ROW_COUNT;
      v_events := v_events + v_inserted;

      -- A property that has been marketed is no longer "never contacted". Dates never move backwards.
      UPDATE properties SET
        marketing_status = CASE
          WHEN marketing_status IS NULL OR marketing_status = 'never_contacted' THEN 'contacted'
          ELSE marketing_status END,
        total_contacts = GREATEST(
          coalesce(total_contacts, 0),
          (SELECT count(DISTINCT cc.campaign_id)::int FROM campaign_contacts cc WHERE cc.property_id = v_prop)),
        last_contacted_at = GREATEST(coalesce(last_contacted_at, v_date), v_date)
       WHERE id = v_prop;
    END IF;
  END LOOP;

  IF p_apply THEN
    INSERT INTO marketing_import_runs (
      created_by, filename, platform, channel, campaign_name, tags,
      rows_total, rows_matched, rows_review, events_added, contacts_linked, phones_linked, review)
    VALUES (
      v_uid, p_filename, v_platform, v_channel, nullif(trim(coalesce(p_campaign, '')), ''), v_tags,
      v_total, v_matched, v_review_count, v_events, v_contacts, v_phones, v_review)
    RETURNING id INTO v_run;
  END IF;

  RETURN jsonb_build_object(
    'applied', p_apply,
    'run_id', v_run,
    'rows_total', v_total,
    'rows_matched', v_matched,
    'rows_review', v_review_count,
    'events_added', v_events,
    'contacts_linked', v_contacts,
    'phones_linked', v_phones,
    'review', v_review
  );
END;
$$;

REVOKE ALL ON FUNCTION marketing_platform_import(TEXT, TEXT, TEXT, TEXT, TEXT[], JSONB, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION marketing_platform_import(TEXT, TEXT, TEXT, TEXT, TEXT[], JSONB, BOOLEAN) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
