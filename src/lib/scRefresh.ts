import { supabase } from '@/lib/supabase';

// Opening a conversation asks the smartercontact-sync Edge Function to read its messages from SmarterContact.
// The request carries the signed-in user's session, and the function checks it before reading anything.
export type OpenRefreshState = 'loading' | 'ok' | 'unavailable';

/** Reads one conversation from SmarterContact through the cloud sync. Never throws. */
export async function refreshConversationFromSmarterContact(contactId: string): Promise<OpenRefreshState> {
  if (!supabase) return 'unavailable';
  try {
    // Without a signed-in session the function would only answer 401, so do not send the request.
    const { data: sessionData } = await supabase.auth.getSession();
    if (!sessionData.session) return 'unavailable';
    const { error } = await supabase.functions.invoke('smartercontact-sync', { body: { contactId } });
    return error ? 'unavailable' : 'ok';
  } catch {
    return 'unavailable';
  }
}
