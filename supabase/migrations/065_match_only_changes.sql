-- NextCrest migration 065
-- Conversation matching saves only what changed.
--
-- Why: the matching deleted every link and rewrote every conversation row on each run. Run every minute by the sync, that
-- used up the database's disk IO budget. The matching rules are unchanged (phone, APN, owner expansion). The new run:
--   1. works out the full set of links in a temporary table (same rules, same order, same first-match basis);
--   2. removes only links that are no longer right and adds only links that are new or have a different basis;
--   3. updates a conversation only when its matched property or match count has changed.
-- The result is the same as before. Each run now writes only the rows that changed.

BEGIN;

CREATE OR REPLACE FUNCTION sc_match_conversations()
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  matched INT;
BEGIN
  DROP TABLE IF EXISTS sc_desired_links;
  CREATE TEMP TABLE sc_desired_links (
    contact_id TEXT NOT NULL,
    property_id UUID NOT NULL,
    basis TEXT NOT NULL,
    PRIMARY KEY (contact_id, property_id)
  ) ON COMMIT DROP;

  -- 1a. Phone match (the same rules as before: one property, or one owner name across the phone's properties).
  WITH conv AS (
    SELECT c.contact_id, right(regexp_replace(c.phone, '\D', '', 'g'), 10) AS phone10
    FROM smartercontact_conversations c
    WHERE c.phone IS NOT NULL AND c.phone <> ''
  ),
  phone_props AS (
    SELECT right(regexp_replace(pn.phone_number, '\D', '', 'g'), 10) AS phone10, p.id AS property_id, p.owner_name_key
    FROM property_phones pp
    JOIN phone_numbers pn ON pn.id = pp.phone_number_id
    JOIN properties p ON p.id = pp.property_id
  ),
  stats AS (
    SELECT phone10, count(DISTINCT property_id) AS props, count(DISTINCT owner_name_key) AS names
    FROM phone_props
    GROUP BY phone10
  ),
  direct AS (
    SELECT c.contact_id, pp.property_id, CASE WHEN s.props = 1 THEN 'property' ELSE 'same_owner_phone' END AS basis
    FROM conv c
    JOIN stats s ON s.phone10 = c.phone10 AND s.names <= 1
    JOIN phone_props pp ON pp.phone10 = c.phone10
  )
  INSERT INTO sc_desired_links (contact_id, property_id, basis)
  SELECT contact_id, property_id, basis FROM direct
  ON CONFLICT (contact_id, property_id) DO NOTHING;

  -- 1b. APN match: the contact's parcel (APN, county, state) against the property's APN, county and state.
  INSERT INTO sc_desired_links (contact_id, property_id, basis)
  SELECT DISTINCT cp.contact_id, p.id, 'apn'
  FROM conversation_parcels cp
  JOIN properties p
    ON upper(p.state) = upper(cp.state)
   AND lower(p.county) = lower(cp.county)
   AND smartercontact_norm_apn(p.apn_raw) = smartercontact_norm_apn(cp.apn)
  WHERE cp.apn IS NOT NULL
    AND smartercontact_norm_apn(cp.apn) <> ''
    AND cp.state IS NOT NULL AND cp.county IS NOT NULL
  ON CONFLICT (contact_id, property_id) DO NOTHING;

  -- 1c. Owner expansion: other properties with the same owner name and mailing address as a linked property.
  WITH owner_keys AS (
    SELECT DISTINCT l.contact_id, p.owner_key
    FROM sc_desired_links l
    JOIN properties p ON p.id = l.property_id
    WHERE p.owner_key IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sc_common_owner_keys ck WHERE ck.owner_key = p.owner_key)
  )
  INSERT INTO sc_desired_links (contact_id, property_id, basis)
  SELECT ok.contact_id, p.id, 'owner'
  FROM owner_keys ok
  JOIN properties p ON p.owner_key = ok.owner_key
  ON CONFLICT (contact_id, property_id) DO NOTHING;

  -- 2a. Remove links that are no longer right.
  DELETE FROM sc_conversation_properties l
  WHERE NOT EXISTS (
    SELECT 1 FROM sc_desired_links d
    WHERE d.contact_id = l.contact_id AND d.property_id = l.property_id
  );

  -- 2b. Add new links, and change the basis only where it differs.
  INSERT INTO sc_conversation_properties (contact_id, property_id, basis)
  SELECT d.contact_id, d.property_id, d.basis FROM sc_desired_links d
  ON CONFLICT (contact_id, property_id) DO UPDATE SET basis = EXCLUDED.basis
  WHERE sc_conversation_properties.basis IS DISTINCT FROM EXCLUDED.basis;

  -- 3. Update conversations whose matched property or count has changed.
  WITH agg AS (
    SELECT contact_id, min(property_id::text)::uuid AS pid, count(*)::int AS cnt
    FROM sc_conversation_properties
    GROUP BY contact_id
  )
  UPDATE smartercontact_conversations c
  SET property_id = a.pid, property_count = a.cnt
  FROM agg a
  WHERE a.contact_id = c.contact_id
    AND (c.property_id IS DISTINCT FROM a.pid OR c.property_count IS DISTINCT FROM a.cnt);

  UPDATE smartercontact_conversations c
  SET property_id = NULL, property_count = 0
  WHERE (c.property_id IS NOT NULL OR COALESCE(c.property_count, 0) <> 0)
    AND NOT EXISTS (SELECT 1 FROM sc_conversation_properties l WHERE l.contact_id = c.contact_id);

  SELECT count(DISTINCT contact_id)::int INTO matched FROM sc_conversation_properties;
  RETURN matched;
END;
$$;

COMMIT;

NOTIFY pgrst, 'reload schema';
