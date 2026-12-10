-- NextCrest migration 105
-- Verified-owner status and its history (Slack, Erik/Hardik, Dec 2026).
-- Why: SmarterContact labels (Nurture, Scheduled follow-up, NI, WN, ownership confirmed) are how the team marks an
-- owner today, and Nurture is removed once the comper has sent the offer. Supabase must keep the result, so the
-- verified owner is remembered without the label.
--
-- What:
--   1. owners.verification: verified | likely | unverified | wrong_number (default unverified), plus when it changed.
--   2. owner_verification_history: one row each time an owner's status changes, with the labels it came from.
--      Phone numbers are not deleted anywhere: property_phones keeps every link, and migration 104 only moves the
--      verified number to position 1.
--   3. sc_set_owner_verification(): the one place that changes the status. It records history only on a change, so
--      calling it again with the same status is a no-op (idempotent).
--
-- Rules that stay in the app (src/lib/ownerVerification.ts): how labels map to a status, and that a verified owner is
-- texted on the primary number only.
--
-- Rollback:
--   DROP FUNCTION IF EXISTS sc_set_owner_verification(TEXT, TEXT, TEXT, TEXT[]);
--   DROP TABLE IF EXISTS owner_verification_history;
--   ALTER TABLE owners DROP COLUMN IF EXISTS verification, DROP COLUMN IF EXISTS verification_changed_at;

BEGIN;

ALTER TABLE owners
  ADD COLUMN IF NOT EXISTS verification TEXT NOT NULL DEFAULT 'unverified',
  ADD COLUMN IF NOT EXISTS verification_changed_at TIMESTAMP WITH TIME ZONE;

ALTER TABLE owners DROP CONSTRAINT IF EXISTS owners_verification_check;
ALTER TABLE owners
  ADD CONSTRAINT owners_verification_check CHECK (verification IN ('verified', 'likely', 'unverified', 'wrong_number'));

CREATE TABLE IF NOT EXISTS owner_verification_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_key TEXT NOT NULL REFERENCES owners(owner_key) ON DELETE CASCADE,
  previous_verification TEXT,
  verification TEXT NOT NULL CHECK (verification IN ('verified', 'likely', 'unverified', 'wrong_number')),
  labels TEXT[] NOT NULL DEFAULT '{}',
  source TEXT NOT NULL DEFAULT 'smartercontact',
  changed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_owner_verification_history_owner
  ON owner_verification_history (owner_key, changed_at DESC);

ALTER TABLE owner_verification_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "owner_verification_history read" ON owner_verification_history;
CREATE POLICY "owner_verification_history read" ON owner_verification_history
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM properties p WHERE p.owner_key = owner_verification_history.owner_key));

CREATE OR REPLACE FUNCTION sc_set_owner_verification(
  p_owner_key TEXT,
  p_verification TEXT,
  p_source TEXT DEFAULT 'smartercontact',
  p_labels TEXT[] DEFAULT '{}'
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
  v_previous TEXT;
BEGIN
  IF p_verification NOT IN ('verified', 'likely', 'unverified', 'wrong_number') THEN
    RAISE EXCEPTION 'Unknown verification status: %', p_verification USING ERRCODE = '22023';
  END IF;

  SELECT o.verification INTO v_previous FROM owners o WHERE o.owner_key = p_owner_key FOR UPDATE;
  IF NOT FOUND THEN
    RETURN FALSE; -- no such owner yet; the import creates owners, this function does not
  END IF;
  IF v_previous = p_verification THEN
    RETURN FALSE;
  END IF;

  UPDATE owners
  SET verification = p_verification, verification_changed_at = now()
  WHERE owner_key = p_owner_key;

  INSERT INTO owner_verification_history (owner_key, previous_verification, verification, labels, source)
  VALUES (p_owner_key, v_previous, p_verification, coalesce(p_labels, '{}'), coalesce(p_source, 'smartercontact'));

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION sc_set_owner_verification(TEXT, TEXT, TEXT, TEXT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION sc_set_owner_verification(TEXT, TEXT, TEXT, TEXT[]) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
