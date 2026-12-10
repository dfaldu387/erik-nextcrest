-- NextCrest migration 111
-- A Not Interested (NI) reply verifies the owner for marketing, on every SmarterContact account (team decision, Dec 2026).
-- Replaces the "likely" rule from migration 110.
--
-- Rules (sc_verify_owner_from_label):
--   * Verified labels (Nurture / Nuture, FU, FU-LT, FU-Offer, Lead-FU) and NI labels (NI, Not interested) both mark the
--     owner verified, and the phone on that conversation becomes the primary number (sc_promote_verified_phone).
--   * A wrong-number owner is never changed.
--   * A verified status is never lowered. Removing a label does not change it.
--   * Alternate numbers of a verified owner are not texted in marketing, but stay on file with their history.
--     The export applies that rule to the owner's status (see src/lib/campaignExport.ts).
--   * Owners who were NI-tagged before this migration are NOT changed here. That backfill is a separate, approved step.
--
-- Rollback: re-run migration 110 (supabase/migrations/110_not_interested_marks_likely_owner.sql).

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
  IF NEW.added IS NULL OR NOT EXISTS (
    SELECT 1 FROM unnest(NEW.added) AS a
    WHERE lower(btrim(a)) IN ('nuture', 'nurture', 'fu', 'fu-lt', 'fu-offer', 'lead-fu', 'ni', 'not interested')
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
    AND o.verification <> 'verified'
  LOOP
    PERFORM sc_set_owner_verification(v_owner, 'verified', 'label_history', NEW.added);
  END LOOP;

  PERFORM sc_promote_verified_phone(v_phone);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION sc_verify_owner_from_label() FROM PUBLIC, anon, authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
