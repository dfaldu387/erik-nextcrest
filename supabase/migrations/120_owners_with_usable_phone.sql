-- NextCrest migration 120
-- Usable-phone check before a skip-trace order. An owner who already has a usable number is not ordered again.
-- A phone is usable when it matches the rule bestPhone (src/lib/campaignExport.ts) applies to texting:
--   * a 10-digit number (11 digits starting with 1 are accepted, as normalizePhone does),
--   * not on the Do Not Call flags (dnc, dnc_federal),
--   * not suppressed (phone_suppressions types opt_out, wrong_number, dnc),
--   * not in the SmarterContact Opted Out folder,
--   * not a landline (line_type containing "land").
-- Read-only (STABLE). Returns the owner keys from p_owner_keys that have at least one usable phone.
-- The existing skip_trace_candidates function is unchanged.

BEGIN;

CREATE OR REPLACE FUNCTION owners_with_usable_phone(p_owner_keys TEXT[])
RETURNS TABLE(owner_key TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH suppressed AS (
    SELECT DISTINCT ps.phone_number_id
    FROM phone_suppressions ps
    WHERE ps.suppression_type IN ('opt_out', 'wrong_number', 'dnc')
  ),
  opted_out AS (
    SELECT DISTINCT right(regexp_replace(coalesce(c.phone, ''), '\D', '', 'g'), 10) AS phone10
    FROM smartercontact_conversations c
    WHERE c.folders @> ARRAY['opted_out']::text[]
  ),
  usable AS (
    SELECT DISTINCT p.owner_key
    FROM properties p
    JOIN property_phones pp ON pp.property_id = p.id
    JOIN phone_numbers pn ON pn.id = pp.phone_number_id
    WHERE p.owner_key = ANY (p_owner_keys)
      AND (
        length(right(regexp_replace(pn.phone_number, '\D', '', 'g'), 10)) = 10
      )
      AND NOT coalesce(pn.dnc, false)
      AND NOT coalesce(pn.dnc_federal, false)
      AND pn.id NOT IN (SELECT phone_number_id FROM suppressed)
      AND right(regexp_replace(pn.phone_number, '\D', '', 'g'), 10) NOT IN (SELECT phone10 FROM opted_out WHERE phone10 <> '')
      AND coalesce(pn.line_type, '') !~* 'land'
  )
  SELECT u.owner_key FROM usable u;
$$;

REVOKE ALL ON FUNCTION owners_with_usable_phone(TEXT[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION owners_with_usable_phone(TEXT[]) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
