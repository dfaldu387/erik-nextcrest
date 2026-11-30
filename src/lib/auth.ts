import { useEffect, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { supabase } from '@/lib/supabase';
import { clearRecordsCache } from '@/services/nextcrestData';
import { queryClient, USER_SCOPED_QUERY_KEYS } from '@/lib/queryClient';

export type AuthState =
  | { status: 'unconfigured' }
  | { status: 'loading' }
  | { status: 'signed-out' }
  | { status: 'signed-in'; session: Session };

// Re-reads the session whenever it changes, and drops cached data so a new user never sees the last user's rows.
export function useAuth(): AuthState {
  const [state, setState] = useState<AuthState>(() => (supabase ? { status: 'loading' } : { status: 'unconfigured' }));

  useEffect(() => {
    if (!supabase) return;
    const client = supabase;
    let active = true;
    let lastUserId: string | null | undefined;

    const apply = (session: Session | null) => {
      if (!active) return;
      setState(session ? { status: 'signed-in', session } : { status: 'signed-out' });
    };

    client.auth.getSession().then(({ data }) => apply(data.session));
    const { data: listener } = client.auth.onAuthStateChange((_event, session) => {
      clearRecordsCache();
      // Only when the user changes. Token refreshes fire this too and must not blank the screens.
      const userId = session?.user.id ?? null;
      if (userId !== lastUserId) {
        lastUserId = userId;
        for (const key of USER_SCOPED_QUERY_KEYS) queryClient.removeQueries({ queryKey: [key] });
      }
      apply(session);
    });

    return () => {
      active = false;
      listener.subscription.unsubscribe();
    };
  }, []);

  return state;
}

export async function signInWithPassword(email: string, password: string): Promise<string | null> {
  if (!supabase) return 'Sign-in is not configured.';
  // Drop any session left on this device first, so a failed earlier sign-out cannot leave a stale session behind.
  await clearLocalSession();
  const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
  if (!error) return null;
  // Timeouts and gateway errors come back as retryable errors, not as a wrong-password message.
  if (isServerTimeout(error)) return 'The sign-in service is slow to respond right now. Wait a moment and try again.';
  return friendlyError(error.message);
}

// supabase-js marks network and gateway failures (504, 502, 503, dropped connections) as retryable.
function isServerTimeout(error: { name?: string; status?: number; message?: string }): boolean {
  if (error.name === 'AuthRetryableFetchError') return true;
  if (error.status !== undefined && [502, 503, 504].includes(error.status)) return true;
  return /timeout|timed out|gateway/i.test(error.message ?? '');
}

// Signs out of this browser. The session is removed here first, so it does not depend on the server answering.
// A default ('global') sign-out keeps the local session when the server call fails (for example a 504), which
// left the user half signed in and broke the next sign-in.
export async function signOut(): Promise<void> {
  if (!supabase) return;
  await clearLocalSession();
}

async function clearLocalSession(): Promise<void> {
  if (!supabase) return;
  try {
    await supabase.auth.signOut({ scope: 'local' });
  } catch {
    // Nothing to clear, or storage is unavailable. The sign-in page still works without it.
  }
}

// Shows the reason without exposing internals. The database gives "Invalid login credentials" for both
// an unknown email and a wrong password, and the message does not reveal which.
function friendlyError(message: string): string {
  if (/invalid login credentials/i.test(message)) return 'That email and password do not match an account.';
  if (/email not confirmed/i.test(message)) return 'This account has not been confirmed yet. Check the invitation email.';
  if (/rate limit|too many/i.test(message)) return 'Too many attempts. Wait a few minutes and try again.';
  return 'Sign-in failed. Try again.';
}
