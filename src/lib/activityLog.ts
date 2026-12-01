import { supabase } from '@/lib/supabase';

// Records an action in the audit log (log_activity, migration 069). The database stamps the signed-in user, so the caller
// cannot name anyone else. A failed write never interrupts what the person was doing.
export async function logActivity(
  action: string,
  entityType?: string,
  entityId?: string,
  details?: Record<string, unknown>,
): Promise<void> {
  if (!supabase) return;
  try {
    await supabase.rpc('log_activity', {
      p_action: action,
      p_entity_type: entityType ?? null,
      p_entity_id: entityId ?? null,
      p_details: details ?? null,
    });
  } catch {
    // The log is best effort from the browser. Database triggers cover the actions that must never be missed.
  }
}
