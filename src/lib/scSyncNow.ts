import { supabase } from '@/lib/supabase';

// "Sync now": fetches new conversations and applies WN labels for every SmarterContact account. The page asks the
// sync function for one short step at a time (inbox, labels, then the full-list pass), so no single request runs long.
// Admins and data managers only; the function checks the signed-in user.
// more: true when the full list was not finished in this press; press again to continue.
export type SyncNowResult = { ok: true; at: string; more: boolean } | { ok: false; message: string };

const PRESS_BUDGET_MS = 120_000; // stop starting new steps after this, so a press ends in a reasonable time
const MAX_ALL_STEPS_PER_ACCOUNT = 8; // each full-list step reads for about 40 seconds

type StepBody = { step: 'accounts' } | { step: 'inbox' | 'labels' | 'all'; accountId: string };

async function callStep<T>(body: StepBody): Promise<T> {
  if (!supabase) throw new Error('NextCrest is not connected to its database.');
  const { data, error } = await supabase.functions.invoke('smartercontact-sync', { body: { action: 'sync-inbox', ...body } });
  if (error) {
    // The function answers errors as JSON with a message; read it when it is there.
    const details = (await (error as unknown as { context?: Response }).context?.json?.().catch(() => null)) as { error?: string } | null;
    throw new Error(details?.error ?? error.message);
  }
  return data as T;
}

export async function syncConversationsNow(): Promise<SyncNowResult> {
  if (!supabase) return { ok: false, message: 'NextCrest is not connected to its database.' };
  const started = Date.now();
  let more = false;
  let step = 'accounts';
  try {
    const { accounts } = await callStep<{ accounts: string[] }>({ step: 'accounts' });
    for (const accountId of accounts) {
      step = 'inbox';
      await callStep({ step: 'inbox', accountId });
      step = 'labels';
      await callStep({ step: 'labels', accountId });
      step = 'all';
      for (let i = 0; ; i += 1) {
        if (Date.now() - started > PRESS_BUDGET_MS) {
          more = true;
          break;
        }
        const { result } = await callStep<{ result: { status?: string } }>({ step: 'all', accountId });
        if (result.status !== 'in progress') break;
        if (i + 1 >= MAX_ALL_STEPS_PER_ACCOUNT) {
          more = true;
          break;
        }
      }
    }
    return { ok: true, at: new Date().toISOString(), more };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'The sync could not be started. Try again.';
    return { ok: false, message: `Sync stopped at the ${step} step: ${reason}` };
  }
}
