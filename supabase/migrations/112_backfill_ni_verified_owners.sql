-- NextCrest migration 112
-- One-time backfill: owners who already have a Not Interested (NI) label are verified, as migration 111 does for new
-- replies (team decision, Dec 2026). Approved by Hardik.
--
-- For every phone on a conversation labelled NI / Not interested (any account):
--   * the owners of properties linked to that phone become verified, except owners marked wrong number;
--   * the phone becomes the primary number (sc_promote_verified_phone: never a wrong-number, DNC or opt-out number).
-- Nothing is deleted. Alternate numbers stay linked with their history.
--
-- Reversible:
--   * owner_backfill_snapshot holds every property_phones row (property, phone, position) before the change.
--   * owner_verification_history rows with source 'backfill_ni' show each owner's previous status.
--   To undo: restore positions from owner_backfill_snapshot, and set owners.verification back to the previous status.

BEGIN;

CREATE TABLE IF NOT EXISTS owner_backfill_snapshot (
  id BIGSERIAL PRIMARY KEY,
  backfill TEXT NOT NULL,
  property_id UUID NOT NULL,
  phone_number_id UUID NOT NULL,
  position INT,
  captured_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);
ALTER TABLE owner_backfill_snapshot ENABLE ROW LEVEL SECURITY;

CREATE TEMP TABLE ni_phones ON COMMIT DROP AS
SELECT DISTINCT right(regexp_replace(c.phone, '\D', '', 'g'), 10) AS phone10
FROM smartercontact_conversations c
WHERE c.phone IS NOT NULL AND c.labels && ARRAY['NI', 'Not interested']::text[];

CREATE TEMP TABLE ni_owners ON COMMIT DROP AS
SELECT DISTINCT o.owner_key
FROM owners o
JOIN properties p ON p.owner_key = o.owner_key
JOIN property_phones pp ON pp.property_id = p.id
JOIN phone_numbers pn ON pn.id = pp.phone_number_id
WHERE pn.phone_number IN (SELECT phone10 FROM ni_phones)
  AND o.verification <> 'wrong_number';

-- 1. Snapshot the phone order of every property that could change: properties linked to an NI phone, and properties of
--    the owners being verified. Links added by the promotion are marked source 'sc_verified' and can be found there.
INSERT INTO owner_backfill_snapshot (backfill, property_id, phone_number_id, position)
SELECT DISTINCT 'ni_backfill_112', pp.property_id, pp.phone_number_id, pp.position
FROM property_phones pp
WHERE pp.property_id IN (
  SELECT pp2.property_id FROM property_phones pp2
  JOIN phone_numbers pn ON pn.id = pp2.phone_number_id
  WHERE pn.phone_number IN (SELECT phone10 FROM ni_phones)
)
OR pp.property_id IN (
  SELECT p.id FROM properties p WHERE p.owner_key IN (SELECT owner_key FROM ni_owners)
);

-- 2. Verify each owner (history is written by sc_set_owner_verification).
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT owner_key FROM ni_owners LOOP
    PERFORM sc_set_owner_verification(r.owner_key, 'verified', 'backfill_ni', ARRAY['NI']::text[]);
  END LOOP;
END $$;

-- 3. Promote each NI phone to primary, using the same rules as new replies.
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT phone10 FROM ni_phones LOOP
    PERFORM sc_promote_verified_phone(r.phone10);
  END LOOP;
END $$;

-- 4. Stop if the snapshot is missing, so the backfill never runs without its undo data.
DO $$
BEGIN
  IF (SELECT count(*) FROM owner_backfill_snapshot WHERE backfill = 'ni_backfill_112') = 0 AND
     EXISTS (SELECT 1 FROM ni_owners) THEN
    RAISE EXCEPTION 'NI backfill stopped: no snapshot was taken';
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
