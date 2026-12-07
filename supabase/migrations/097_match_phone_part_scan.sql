-- NextCrest migration 097
-- sc_match_conversations_part() read every phone and property on each part, so one matching pass (about 80 parts) read the
-- whole database about 80 times. This version looks up only the phones of the part's contacts.
--
-- Before applying: create the expression index below as its own statement, outside a transaction (live DB rule):
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_phone_numbers_phone10
--     ON phone_numbers ((right(regexp_replace(phone_number, '\D', '', 'g'), 10)));
-- Matching rules are unchanged from 082/092.

BEGIN;

CREATE OR REPLACE FUNCTION sc_match_conversations_part(p_after TEXT DEFAULT NULL, p_limit INT DEFAULT 1000)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '120s'
AS $$
DECLARE
  last_id TEXT;
BEGIN
  DROP TABLE IF EXISTS sc_part_contacts;
  CREATE TEMP TABLE sc_part_contacts ON COMMIT DROP AS
    SELECT c.contact_id,
           CASE WHEN c.phone IS NOT NULL AND c.phone <> '' THEN right(regexp_replace(c.phone, '\D', '', 'g'), 10) END AS phone10
    FROM smartercontact_conversations c
    WHERE c.contact_id > COALESCE(p_after, '')
    ORDER BY c.contact_id
    LIMIT GREATEST(p_limit, 1);

  -- A temp table has no statistics until analyzed; without them the planner can pick a plan that scans all of properties.
  ANALYZE sc_part_contacts;

  SELECT max(contact_id) INTO last_id FROM sc_part_contacts;
  IF last_id IS NULL THEN
    RETURN NULL;
  END IF;

  DROP TABLE IF EXISTS sc_part_links;
  CREATE TEMP TABLE sc_part_links (
    contact_id TEXT NOT NULL,
    property_id UUID NOT NULL,
    basis TEXT NOT NULL,
    PRIMARY KEY (contact_id, property_id)
  ) ON COMMIT DROP;

  -- 1a. Phone match.
  -- Only this part's phones are looked up (the old version read every phone and property on every part).
  WITH part_phones AS (
    SELECT DISTINCT phone10 FROM sc_part_contacts WHERE phone10 IS NOT NULL
  ),
  wanted AS (
    SELECT right(regexp_replace(pn.phone_number, '\D', '', 'g'), 10) AS phone10, p.id AS property_id, p.owner_name_key
    FROM part_phones pt
    JOIN phone_numbers pn ON right(regexp_replace(pn.phone_number, '\D', '', 'g'), 10) = pt.phone10
    JOIN property_phones pp ON pp.phone_number_id = pn.id
    JOIN properties p ON p.id = pp.property_id
  ),
  stats AS (
    SELECT phone10, count(DISTINCT property_id) AS props, count(DISTINCT owner_name_key) AS names
    FROM wanted
    GROUP BY phone10
  ),
  direct AS (
    SELECT c.contact_id, w.property_id, CASE WHEN s.props = 1 THEN 'property' ELSE 'same_owner_phone' END AS basis
    FROM sc_part_contacts c
    JOIN stats s ON s.phone10 = c.phone10 AND s.names <= 1
    JOIN wanted w ON w.phone10 = c.phone10
  )
  INSERT INTO sc_part_links (contact_id, property_id, basis)
  SELECT contact_id, property_id, basis FROM direct
  ON CONFLICT (contact_id, property_id) DO NOTHING;

  -- 1b. APN match. Normalise this part's parcels first (small), so the join into properties is a plain index lookup
  -- on (upper(state), lower(county), smartercontact_norm_apn(apn_raw)).
  DROP TABLE IF EXISTS sc_part_parcels;
  CREATE TEMP TABLE sc_part_parcels ON COMMIT DROP AS
    SELECT DISTINCT cp.contact_id, upper(cp.state) AS ustate, lower(cp.county) AS lcounty,
           smartercontact_norm_apn(cp.apn) AS napn
    FROM conversation_parcels cp
    JOIN sc_part_contacts pc ON pc.contact_id = cp.contact_id
    WHERE cp.apn IS NOT NULL AND cp.state IS NOT NULL AND cp.county IS NOT NULL
      AND smartercontact_norm_apn(cp.apn) <> '';
  ANALYZE sc_part_parcels;

  INSERT INTO sc_part_links (contact_id, property_id, basis)
  SELECT DISTINCT cp.contact_id, p.id, 'apn'
  FROM sc_part_parcels cp
  JOIN properties p
    ON upper(p.state) = cp.ustate
   AND lower(p.county) = cp.lcounty
   AND smartercontact_norm_apn(p.apn_raw) = cp.napn
  ON CONFLICT (contact_id, property_id) DO NOTHING;

  -- 1c. Owner expansion.
  WITH owner_keys AS (
    SELECT DISTINCT l.contact_id, p.owner_key
    FROM sc_part_links l
    JOIN properties p ON p.id = l.property_id
    WHERE p.owner_key IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sc_common_owner_keys ck WHERE ck.owner_key = p.owner_key)
  )
  INSERT INTO sc_part_links (contact_id, property_id, basis)
  SELECT ok.contact_id, p.id, 'owner'
  FROM owner_keys ok
  JOIN properties p ON p.owner_key = ok.owner_key
  ON CONFLICT (contact_id, property_id) DO NOTHING;

  -- 2a. Remove this part's links that are no longer right.
  DELETE FROM sc_conversation_properties l
  WHERE l.contact_id IN (SELECT contact_id FROM sc_part_contacts)
    AND NOT EXISTS (
      SELECT 1 FROM sc_part_links d WHERE d.contact_id = l.contact_id AND d.property_id = l.property_id
    );

  -- 2b. Add new links, and change the basis only where it differs.
  INSERT INTO sc_conversation_properties (contact_id, property_id, basis)
  SELECT d.contact_id, d.property_id, d.basis FROM sc_part_links d
  ON CONFLICT (contact_id, property_id) DO UPDATE SET basis = EXCLUDED.basis
  WHERE sc_conversation_properties.basis IS DISTINCT FROM EXCLUDED.basis;

  -- 3. Update this part's conversations whose matched property or count has changed.
  WITH agg AS (
    SELECT l.contact_id, min(l.property_id::text)::uuid AS pid, count(*)::int AS cnt
    FROM sc_conversation_properties l
    WHERE l.contact_id IN (SELECT contact_id FROM sc_part_contacts)
    GROUP BY l.contact_id
  )
  UPDATE smartercontact_conversations c
  SET property_id = a.pid, property_count = a.cnt
  FROM agg a
  WHERE a.contact_id = c.contact_id
    AND (c.property_id IS DISTINCT FROM a.pid OR c.property_count IS DISTINCT FROM a.cnt);

  UPDATE smartercontact_conversations c
  SET property_id = NULL, property_count = 0
  WHERE c.contact_id IN (SELECT contact_id FROM sc_part_contacts)
    AND (c.property_id IS NOT NULL OR COALESCE(c.property_count, 0) <> 0)
    AND NOT EXISTS (SELECT 1 FROM sc_conversation_properties l WHERE l.contact_id = c.contact_id);

  RETURN last_id;
END;
$$;

REVOKE ALL ON FUNCTION sc_match_conversations_part(TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION sc_match_conversations_part(TEXT, INT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
