-- NextCrest migration 104
-- Verified contact (Erik): when SmarterContact marks a phone as the right contact, that phone becomes the primary
-- number (position 1) on every property of the same owner, and the earlier primary stays on record as an alternate.
--
-- sc_promote_verified_phone(p_phone) is called by the SmarterContact sync when a conversation for p_phone gets a
-- verified label. Nothing calls it yet: wiring it into smartercontact-sync is a separate change that needs deploying.
--
-- Rules:
--   * Phone is a 10-digit number that exists in phone_numbers. Unknown phone: no change.
--   * A phone with a wrong_number, dnc or opt_out suppression is never promoted. Returns 0.
--   * Owner = properties with the same owner_key. A property with no owner_key only gets its own link.
--   * For each owner property: link the phone if missing (added at the end), then swap it with position 1.
--     Nothing is deleted, so the earlier primary keeps its link and history.
--   * Idempotent: a phone already at position 1 everywhere changes nothing.
--
-- Not in this migration (decisions pending): excluding alternates from marketing. Their exclusion needs a rule on the
-- property-phone link, not a global suppression, because one number can belong to several owners.
--
-- Rollback: DROP FUNCTION sc_promote_verified_phone(TEXT);

BEGIN;

CREATE OR REPLACE FUNCTION sc_promote_verified_phone(p_phone TEXT)
RETURNS INT
LANGUAGE plpgsql
AS $$
DECLARE
  v_phone_id UUID;
  v_target RECORD;
  v_pos INT;
  v_top INT;
  v_changed INT := 0;
BEGIN
  SELECT id INTO v_phone_id FROM phone_numbers WHERE phone_number = btrim(p_phone);
  IF v_phone_id IS NULL THEN
    RETURN 0;
  END IF;

  IF EXISTS (
    SELECT 1 FROM phone_suppressions s
    WHERE s.phone_number_id = v_phone_id AND s.suppression_type IN ('wrong_number', 'dnc', 'opt_out')
  ) THEN
    RETURN 0;
  END IF;

  FOR v_target IN
    SELECT DISTINCT p.id AS property_id
    FROM properties p
    WHERE p.id IN (SELECT pp.property_id FROM property_phones pp WHERE pp.phone_number_id = v_phone_id)
       OR p.owner_key IN (
            SELECT q.owner_key FROM properties q
            WHERE q.owner_key IS NOT NULL
              AND q.id IN (SELECT pp.property_id FROM property_phones pp WHERE pp.phone_number_id = v_phone_id)
          )
  LOOP
    -- Link the phone to this property if it is not linked yet, at the end of the list.
    IF NOT EXISTS (
      SELECT 1 FROM property_phones pp WHERE pp.property_id = v_target.property_id AND pp.phone_number_id = v_phone_id
    ) THEN
      SELECT coalesce(max(pp.position), 0) INTO v_top FROM property_phones pp WHERE pp.property_id = v_target.property_id;
      IF v_top >= 50 THEN
        CONTINUE; -- a property holds at most 50 numbers
      END IF;
      INSERT INTO property_phones (property_id, phone_number_id, position, source)
      VALUES (v_target.property_id, v_phone_id, v_top + 1, 'sc_verified');
    END IF;

    SELECT pp.position INTO v_pos FROM property_phones pp
    WHERE pp.property_id = v_target.property_id AND pp.phone_number_id = v_phone_id;

    IF v_pos <> 1 THEN
      -- Move the current primary to the verified number's old position, then verified becomes position 1.
      UPDATE property_phones SET position = v_pos
      WHERE property_id = v_target.property_id AND position = 1 AND phone_number_id <> v_phone_id;
      UPDATE property_phones SET position = 1
      WHERE property_id = v_target.property_id AND phone_number_id = v_phone_id;
      v_changed := v_changed + 1;
    END IF;
  END LOOP;

  RETURN v_changed;
END;
$$;

REVOKE ALL ON FUNCTION sc_promote_verified_phone(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION sc_promote_verified_phone(TEXT) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
