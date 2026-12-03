-- NextCrest migration 082
-- Conversation matching that can run in parts.
--
-- Why: after a property import the app calls sc_match_conversations(), which matches every conversation in one
-- statement. On a large database that single statement runs past the API's statement timeout, so the match failed
-- ("canceling statement due to statement timeout") and no conversation was linked to the new properties.
--
-- What it does: sc_match_conversations_part(after, limit) matches only the next `limit` conversations (ordered by
-- contact_id, starting after `after`) and returns the last contact_id it handled, or NULL when there are none left.
-- The caller repeats it with the returned value until it gets NULL. The matching rules are exactly those of migration
-- 065 (phone, APN, owner expansion); the only difference is that each call reads and writes just its own conversations,
-- so each call is short and the result after the last call is the same as one full run.
--
-- sc_match_conversations() is not changed. The SmarterContact sync keeps using it.

BEGIN;

CREATE OR REPLACE FUNCTION sc_match_conversations_part(p_after TEXT DEFAULT NULL, p_limit INT DEFAULT 1000)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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
  WITH phone_props AS (
    SELECT right(regexp_replace(pn.phone_number, '\D', '', 'g'), 10) AS phone10, p.id AS property_id, p.owner_name_key
    FROM property_phones pp
    JOIN phone_numbers pn ON pn.id = pp.phone_number_id
    JOIN properties p ON p.id = pp.property_id
  ),
  wanted AS (
    SELECT pp.*
    FROM phone_props pp
    WHERE pp.phone10 IN (SELECT phone10 FROM sc_part_contacts WHERE phone10 IS NOT NULL)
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

  -- 1b. APN match.
  INSERT INTO sc_part_links (contact_id, property_id, basis)
  SELECT DISTINCT cp.contact_id, p.id, 'apn'
  FROM conversation_parcels cp
  JOIN sc_part_contacts pc ON pc.contact_id = cp.contact_id
  JOIN properties p
    ON upper(p.state) = upper(cp.state)
   AND lower(p.county) = lower(cp.county)
   AND smartercontact_norm_apn(p.apn_raw) = smartercontact_norm_apn(cp.apn)
  WHERE cp.apn IS NOT NULL
    AND smartercontact_norm_apn(cp.apn) <> ''
    AND cp.state IS NOT NULL AND cp.county IS NOT NULL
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

-- Only signed-in users may call it (the import calls it as the signed-in user). It runs with the owner's rights, so it must
-- not be open to the anonymous role.
REVOKE ALL ON FUNCTION sc_match_conversations_part(TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION sc_match_conversations_part(TEXT, INT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
