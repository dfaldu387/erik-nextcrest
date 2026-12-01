import { getSupabasePublishableKey, getSupabaseUrl } from './env';

export type DatabaseStatus =
  | { state: 'not-configured' }
  | { state: 'unreachable'; reason: string }
  | { state: 'tables-missing' }
  | { state: 'connected' };

const TIMEOUT_MS = 8000;

// Reads the browser-safe settings only. Secret and service-role keys are never used here.
export async function checkDatabase(): Promise<DatabaseStatus> {
  const url = getSupabaseUrl();
  const key = getSupabasePublishableKey();
  if (!url || !key) return { state: 'not-configured' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    // db_ping (migration 078) reads nothing and is open to the signed-out role, so a healthy database answers 200.
    const response = await fetch(`${url}/rest/v1/rpc/db_ping`, {
      method: 'POST',
      headers: { apikey: key, 'Content-Type': 'application/json' },
      body: '{}',
      signal: controller.signal,
    });
    if (response.status === 404) return { state: 'tables-missing' }; // function not installed yet
    if (!response.ok) return { state: 'unreachable', reason: `HTTP ${response.status}` };
    const body = (await response.json().catch(() => null)) as { tables?: boolean } | null;
    return body?.tables === false ? { state: 'tables-missing' } : { state: 'connected' };
  } catch (error) {
    const reason = error instanceof Error && error.name === 'AbortError' ? 'timed out' : 'network error';
    return { state: 'unreachable', reason };
  } finally {
    clearTimeout(timer);
  }
}
