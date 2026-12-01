-- NextCrest migration 070
-- Skip-trace ordering: record each order and the owners in it, and check owners before ordering so nobody is paid for twice.
--
--   skip_trace_orders / skip_trace_order_owners   what was ordered, by whom, and which owners were in it. Kept even if
--                                                 the Land Portal job is later deleted. Never deleted from here.
--   record_skip_trace_order()                     saves an order after Land Portal accepted it (admins, owners, data managers).
--   skip_trace_status(keys)                       per owner: 'traced' (results on file), 'pending' (in a real order made in
--                                                 the last 14 days that has no results yet), or nothing (new).
--   skip_trace_candidates(state, county, limit)   one row per owner with a full mailing address (Land Portal requires city,
--                                                 state and ZIP), with the owner's skip-trace status.
--
-- Test orders (Land Portal test mode, no tokens, simulated data) are recorded but never count as pending or traced.

BEGIN;

CREATE INDEX IF NOT EXISTS idx_properties_owner_key ON properties (owner_key);

CREATE TABLE IF NOT EXISTS skip_trace_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  created_by UUID REFERENCES profiles(id) ON DELETE SET NULL,
  landportal_job_id TEXT NOT NULL UNIQUE,   -- the Land Portal skip_trace_id
  test_mode BOOLEAN NOT NULL DEFAULT false,
  owner_count INT NOT NULL CHECK (owner_count >= 0),
  tokens_left BIGINT,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS skip_trace_order_owners (
  order_id UUID NOT NULL REFERENCES skip_trace_orders(id),
  owner_key TEXT NOT NULL,
  property_id UUID,                         -- no foreign key: history survives merges and deletes
  PRIMARY KEY (order_id, owner_key)
);

CREATE INDEX IF NOT EXISTS idx_skip_trace_order_owners_key ON skip_trace_order_owners (owner_key);

ALTER TABLE skip_trace_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE skip_trace_order_owners ENABLE ROW LEVEL SECURITY;

-- Contact data: the same roles that may see skip-trace results (migration 066), plus owners.
DROP POLICY IF EXISTS skip_trace_orders_read ON skip_trace_orders;
CREATE POLICY skip_trace_orders_read ON skip_trace_orders FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles p WHERE p.id = auth.uid() AND p.role IN ('admin', 'owner', 'data_manager')));
DROP POLICY IF EXISTS skip_trace_order_owners_read ON skip_trace_order_owners;
CREATE POLICY skip_trace_order_owners_read ON skip_trace_order_owners FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles p WHERE p.id = auth.uid() AND p.role IN ('admin', 'owner', 'data_manager')));
GRANT SELECT ON skip_trace_orders, skip_trace_order_owners TO authenticated;

-- Saves an order that Land Portal has accepted. p_owners is a list of {"owner_key": "...", "property_id": "..."}.
CREATE OR REPLACE FUNCTION record_skip_trace_order(p_job_id TEXT, p_test_mode BOOLEAN, p_tokens_left BIGINT, p_owners JSONB)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_role TEXT;
  v_order UUID;
  v_count INT;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Sign in to record a skip-trace order';
  END IF;
  SELECT role INTO v_role FROM profiles WHERE id = v_uid;
  IF v_role IS NULL OR v_role NOT IN ('admin', 'owner', 'data_manager') THEN
    RAISE EXCEPTION 'Your account cannot order skip traces';
  END IF;
  IF coalesce(btrim(p_job_id), '') = '' THEN
    RAISE EXCEPTION 'The Land Portal job id is required';
  END IF;
  IF p_owners IS NULL OR jsonb_typeof(p_owners) <> 'array' OR jsonb_array_length(p_owners) = 0 THEN
    RAISE EXCEPTION 'The owners must be a non-empty list';
  END IF;

  INSERT INTO skip_trace_orders (created_by, landportal_job_id, test_mode, owner_count, tokens_left)
  VALUES (v_uid, btrim(p_job_id), coalesce(p_test_mode, false), jsonb_array_length(p_owners), p_tokens_left)
  RETURNING id INTO v_order;

  INSERT INTO skip_trace_order_owners (order_id, owner_key, property_id)
  SELECT v_order, o->>'owner_key', nullif(o->>'property_id', '')::uuid
  FROM jsonb_array_elements(p_owners) AS o
  WHERE coalesce(o->>'owner_key', '') <> ''
  ON CONFLICT (order_id, owner_key) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;

  PERFORM write_activity('skiptrace.ordered', 'skip_trace_order', v_order::text, NULL,
    jsonb_build_object('landportal_job_id', btrim(p_job_id), 'owners', v_count, 'test_mode', coalesce(p_test_mode, false), 'tokens_left', p_tokens_left), 'app');
  RETURN v_order;
END;
$$;

REVOKE ALL ON FUNCTION record_skip_trace_order(TEXT, BOOLEAN, BIGINT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION record_skip_trace_order(TEXT, BOOLEAN, BIGINT, JSONB) TO authenticated;

-- The pre-order check. One row per owner key that is already traced or pending.
CREATE OR REPLACE FUNCTION skip_trace_status(p_keys TEXT[])
RETURNS TABLE (owner_key TEXT, state TEXT, job_id TEXT, at TIMESTAMP WITH TIME ZONE)
LANGUAGE sql
STABLE
AS $$
  WITH traced AS (
    SELECT DISTINCT ON (r.owner_key) r.owner_key, 'traced'::text AS state, r.skip_trace_job_id AS job_id, r.traced_at AS at
    FROM skip_trace_results r
    WHERE r.owner_key = ANY (p_keys)
    ORDER BY r.owner_key, r.traced_at DESC NULLS LAST
  ),
  pending AS (
    SELECT DISTINCT ON (oo.owner_key) oo.owner_key, 'pending'::text AS state, o.landportal_job_id AS job_id, o.created_at AS at
    FROM skip_trace_order_owners oo
    JOIN skip_trace_orders o ON o.id = oo.order_id
    WHERE oo.owner_key = ANY (p_keys)
      AND NOT o.test_mode
      AND o.created_at > now() - interval '14 days'
      AND NOT EXISTS (SELECT 1 FROM traced t WHERE t.owner_key = oo.owner_key)
    ORDER BY oo.owner_key, o.created_at DESC
  )
  SELECT * FROM traced
  UNION ALL
  SELECT * FROM pending
$$;

GRANT EXECUTE ON FUNCTION skip_trace_status(TEXT[]) TO authenticated;

-- Owners that can be ordered: one row per owner key, the owner's largest parcel as the example, and the status.
CREATE OR REPLACE FUNCTION skip_trace_candidates(p_state TEXT DEFAULT NULL, p_county TEXT DEFAULT NULL, p_limit INT DEFAULT 2000)
RETURNS TABLE (
  owner_key TEXT,
  owner_name TEXT,
  mailing_address TEXT,
  mailing_city TEXT,
  mailing_state TEXT,
  mailing_zip TEXT,
  property_id UUID,
  apn TEXT,
  property_address TEXT,
  property_city TEXT,
  property_state TEXT,
  property_zip TEXT,
  county TEXT,
  acres NUMERIC,
  owner_properties BIGINT,
  skip_status TEXT,
  total_owners BIGINT
)
LANGUAGE sql
STABLE
AS $$
  WITH base AS (
    SELECT DISTINCT ON (p.owner_key)
      p.owner_key, p.owner_name, p.mailing_address, p.mailing_city, p.mailing_state, p.mailing_zip,
      p.id AS property_id, p.apn_raw AS apn, p.address AS property_address, p.city AS property_city,
      p.state AS property_state, p.zip_code AS property_zip, p.county, p.acreage AS acres
    FROM properties p
    WHERE p.owner_key IS NOT NULL
      AND btrim(coalesce(p.mailing_city, '')) <> ''
      AND btrim(coalesce(p.mailing_state, '')) <> ''
      AND btrim(coalesce(p.mailing_zip, '')) <> ''
      AND (p_state IS NULL OR upper(p.state) = upper(p_state))
      AND (p_county IS NULL OR lower(p.county) = lower(p_county))
    ORDER BY p.owner_key, p.acreage DESC NULLS LAST, p.id
  ),
  counted AS (
    SELECT b.*,
      (SELECT count(*) FROM properties x WHERE x.owner_key = b.owner_key) AS owner_properties,
      CASE
        WHEN EXISTS (SELECT 1 FROM skip_trace_results r WHERE r.owner_key = b.owner_key) THEN 'traced'
        WHEN EXISTS (SELECT 1 FROM skip_trace_order_owners oo JOIN skip_trace_orders o ON o.id = oo.order_id
                     WHERE oo.owner_key = b.owner_key AND NOT o.test_mode AND o.created_at > now() - interval '14 days') THEN 'pending'
        ELSE 'new'
      END AS skip_status
    FROM base b
  )
  SELECT c.owner_key, c.owner_name, c.mailing_address, c.mailing_city, c.mailing_state, c.mailing_zip, c.property_id, c.apn,
         c.property_address, c.property_city, c.property_state, c.property_zip, c.county, c.acres, c.owner_properties, c.skip_status,
         count(*) OVER () AS total_owners
  FROM counted c
  ORDER BY (c.skip_status = 'new') DESC, c.owner_properties DESC, c.owner_key
  LIMIT least(greatest(p_limit, 1), 5000)
$$;

GRANT EXECUTE ON FUNCTION skip_trace_candidates(TEXT, TEXT, INT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
