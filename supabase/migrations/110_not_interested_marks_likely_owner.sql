-- NextCrest migration 110
-- A Not Interested (NI) label marks the owner as "likely", never "verified" (Erik, Dec 2026).
-- Why: NI means "not interested", not "wrong number" and not "opted out". It says nothing about whether the person owns
-- the property, so it must not verify an owner. It is still a useful signal that the owner was reached.
--
-- Rules (sc_verify_owner_from_label, replaces migration 108's function):
--   * Verified labels (Nurture / Nuture, FU, FU-LT, FU-Offer, Lead-FU) mark the owner verified and promote the verified
--     phone to primary, as before.
--   * NI labels (NI, Not interested) mark an owner "likely" only when the owner is still "unverified". A verified owner is
--     never lowered, and a wrong-number owner is never changed.
--   * NI does not change any phone, suppression, export or re-skip rule. Marketing and skip-tracing are unchanged.
--
-- Rollback: re-run the function body from migration 108 (supabase/migrations/108_verified_owner_from_follow_up_labels.sql).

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
  v_verified BOOLEAN;
  v_ni BOOLEAN;
BEGIN
  IF NEW.added IS NULL THEN
    RETURN NEW;
  END IF;

  v_verified := EXISTS (
    SELECT 1 FROM unnest(NEW.added) AS a
    WHERE lower(btrim(a)) IN ('nuture', 'nurture', 'fu', 'fu-lt', 'fu-offer', 'lead-fu')
  );
  v_ni := EXISTS (
    SELECT 1 FROM unnest(NEW.added) AS a
    WHERE lower(btrim(a)) IN ('ni', 'not interested')
  );
  IF NOT v_verified AND NOT v_ni THEN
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

  IF v_verified THEN
    -- Verified: every owner of a property linked to the phone, except owners already marked wrong number.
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
  ELSE
    -- NI: only owners still unverified become likely. Verified and wrong-number owners are never changed.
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
      AND o.verification = 'unverified'
    LOOP
      PERFORM sc_set_owner_verification(v_owner, 'likely', 'label_history', NEW.added);
    END LOOP;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION sc_verify_owner_from_label() FROM PUBLIC, anon, authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
