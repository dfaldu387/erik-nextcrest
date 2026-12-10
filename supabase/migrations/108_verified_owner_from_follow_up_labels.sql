-- NextCrest migration 108
-- Verified owners from the existing SmarterContact labels (confirmed by Erik, Dec 2026).
-- Rule: when a conversation gets a Nurture or scheduled follow-up label, the owner of the property linked to that phone
-- is verified, and the verified phone becomes the primary number. Removing the label later does not change this.
--
-- How: a trigger on conversation_label_history. The sync writes that table each time labels change, so the event is
-- kept even when the tag is removed after the offer is sent. No new label is needed and the team's workflow is unchanged.
--
-- Labels that mean verified (from sc_lead_label_rules, group nurture and scheduled_followup, plus the label spelled "Nuture"
-- in the data): nuture, nurture, fu, fu-lt, fu-offer, lead-fu.
--
-- Rules:
--   * A wrong-number owner is never flipped to verified by a later label.
--   * A verified status is never lowered by removing a label (sc_set_owner_verification only records changes).
--   * The verified phone is promoted with sc_promote_verified_phone, which skips wrong-number, DNC and opt-out numbers.
--
-- This trigger only acts on new history rows. Owners verified before the trigger existed are not changed here; that
-- backfill is a separate step (it writes data and is run only with approval).
--
-- Rollback:
--   DROP TRIGGER IF EXISTS trg_sc_verify_owner_from_label ON conversation_label_history;
--   DROP FUNCTION IF EXISTS sc_verify_owner_from_label();

BEGIN;

CREATE OR REPLACE FUNCTION sc_verify_owner_from_label()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_phone TEXT;
  v_owner TEXT;
BEGIN
  -- Only label additions that mean verified.
  IF NEW.added IS NULL OR NOT EXISTS (
    SELECT 1 FROM unnest(NEW.added) AS a
    WHERE lower(btrim(a)) IN ('nuture', 'nurture', 'fu', 'fu-lt', 'fu-offer', 'lead-fu')
  ) THEN
    RETURN NEW;
  END IF;

  -- The contact's phone (last 10 digits), from any of its conversations that has one.
  SELECT right(regexp_replace(c.phone, '\D', '', 'g'), 10) INTO v_phone
  FROM smartercontact_conversations c
  WHERE c.contact_id = NEW.contact_id AND c.phone IS NOT NULL AND c.phone <> ''
  LIMIT 1;
  IF v_phone IS NULL OR length(v_phone) <> 10 THEN
    RETURN NEW;
  END IF;

  -- Every owner of a property linked to that phone, except owners already marked wrong number.
  FOR v_owner IN
    SELECT DISTINCT o.owner_key
    FROM owners o
    WHERE o.owner_key IN (
      SELECT p.owner_key
      FROM properties p
      JOIN property_phones pp ON pp.property_id = p.id
      JOIN phone_numbers pn ON pn.id = pp.phone_number_id
      WHERE pn.phone_number = v_phone AND p.owner_key IS NOT NULL
    )
    AND o.verification <> 'wrong_number'
  LOOP
    PERFORM sc_set_owner_verification(v_owner, 'verified', 'label_history', NEW.added);
  END LOOP;

  PERFORM sc_promote_verified_phone(v_phone);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION sc_verify_owner_from_label() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_sc_verify_owner_from_label ON conversation_label_history;
CREATE TRIGGER trg_sc_verify_owner_from_label
  AFTER INSERT ON conversation_label_history
  FOR EACH ROW
  EXECUTE FUNCTION sc_verify_owner_from_label();

COMMIT;

NOTIFY pgrst, 'reload schema';
