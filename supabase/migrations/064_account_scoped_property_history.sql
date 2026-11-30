-- NextCrest migration 064
-- The per-property history follows the property's SmarterContact account, the same rule as migration 063.
--
-- A marketing user sees campaign contacts, responses, marketing events, follow-ups, opt-outs and wrong numbers only for
-- properties linked to their assigned accounts. Admins, data managers and read-only users see all of them.
-- Follow-up tasks also stay visible to the person they are assigned to.
-- Opt-outs and wrong numbers with no property (phone-only) stay visible to all signed-in users, as before.
-- Follow-up changes are limited to the same properties as reading them.

BEGIN;

-- Campaign contacts (who was included in each campaign)
DROP POLICY IF EXISTS "campaign_contacts read" ON campaign_contacts;
CREATE POLICY "campaign_contacts read" ON campaign_contacts
  FOR SELECT TO authenticated
  USING (can_see_property(property_id));

-- Responses
DROP POLICY IF EXISTS "Users can view responses" ON contact_responses;
CREATE POLICY "Users can view responses" ON contact_responses
  FOR SELECT TO authenticated
  USING (can_see_property(property_id));

-- Marketing events
DROP POLICY IF EXISTS "Users can view marketing events" ON marketing_events;
CREATE POLICY "Users can view marketing events" ON marketing_events
  FOR SELECT TO authenticated
  USING (can_see_property(property_id));

-- Follow-up tasks: the property's account, or the person the task is assigned to
DROP POLICY IF EXISTS "Users can view follow-up tasks" ON follow_up_tasks;
DROP POLICY IF EXISTS "Team members can view assigned tasks" ON follow_up_tasks;
CREATE POLICY "Users can view follow-up tasks" ON follow_up_tasks
  FOR SELECT TO authenticated
  USING (can_see_property(property_id) OR assigned_to = auth.uid());

-- Follow-up status per property: read and change only where the property is visible
DROP POLICY IF EXISTS property_follow_ups_read ON property_follow_ups;
CREATE POLICY property_follow_ups_read ON property_follow_ups
  FOR SELECT TO authenticated
  USING (can_see_property(property_id));

DROP POLICY IF EXISTS property_follow_ups_write ON property_follow_ups;
CREATE POLICY property_follow_ups_write ON property_follow_ups
  FOR ALL TO authenticated
  USING (can_see_property(property_id))
  WITH CHECK (can_see_property(property_id));

-- Opt-outs and wrong numbers: phone-only rows (no property) stay visible
DROP POLICY IF EXISTS "Users can view opt-outs" ON opt_outs;
CREATE POLICY "Users can view opt-outs" ON opt_outs
  FOR SELECT TO authenticated
  USING (property_id IS NULL OR can_see_property(property_id));

DROP POLICY IF EXISTS "Users can view wrong numbers" ON wrong_numbers;
CREATE POLICY "Users can view wrong numbers" ON wrong_numbers
  FOR SELECT TO authenticated
  USING (property_id IS NULL OR can_see_property(property_id));

COMMIT;

NOTIFY pgrst, 'reload schema';
