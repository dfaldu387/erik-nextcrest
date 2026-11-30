-- NextCrest migration 063
-- Property records follow the SmarterContact accounts (migrations 061 and 062).
--
-- A marketing user sees a property only when it is linked to a SmarterContact conversation of one of their assigned
-- accounts (sc_conversation_properties). Admins, data managers and read-only users see every property.
-- Properties with no SmarterContact link are visible to admins, data managers and read-only users only.
--
-- Covers the property record and its owners, identifiers, phones and imported dataset rows.

BEGIN;

-- True when the signed-in user may see this property.
CREATE OR REPLACE FUNCTION can_see_property(p_property_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = auth.uid() AND p.role IN ('admin', 'data_manager', 'read_only')
  )
  OR EXISTS (
    SELECT 1
    FROM sc_conversation_properties l
    JOIN smartercontact_conversations c ON c.contact_id = l.contact_id
    WHERE l.property_id = p_property_id AND can_see_sc_account(c.account_id)
  );
$$;
GRANT EXECUTE ON FUNCTION can_see_property(UUID) TO authenticated;

-- Property record
DROP POLICY IF EXISTS "Users can view properties" ON properties;
CREATE POLICY "Users can view properties" ON properties
  FOR SELECT TO authenticated
  USING (can_see_property(id));

-- Owners, identifiers and phones of a property
DROP POLICY IF EXISTS "Users can view property owners" ON property_owners;
CREATE POLICY "Users can view property owners" ON property_owners
  FOR SELECT TO authenticated
  USING (can_see_property(property_id));

DROP POLICY IF EXISTS "Users can view property identifiers" ON property_identifiers;
CREATE POLICY "Users can view property identifiers" ON property_identifiers
  FOR SELECT TO authenticated
  USING (can_see_property(property_id));

DROP POLICY IF EXISTS "Signed-in users can read property phones" ON property_phones;
CREATE POLICY "Signed-in users can read property phones" ON property_phones
  FOR SELECT TO authenticated
  USING (can_see_property(property_id));

-- Imported dataset rows of a property (raw values from the source file)
DROP POLICY IF EXISTS "dataset_records read" ON dataset_records;
CREATE POLICY "dataset_records read" ON dataset_records
  FOR SELECT TO authenticated
  USING (property_id IS NULL OR can_see_property(property_id));

COMMIT;

NOTIFY pgrst, 'reload schema';
