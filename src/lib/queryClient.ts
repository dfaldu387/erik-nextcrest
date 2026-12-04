import { QueryClient } from '@tanstack/react-query';

// Shared query client. auth.ts uses it to drop per-user data when the signed-in user changes.
export const queryClient = new QueryClient({
  defaultOptions: {
    // 5 minutes: the SmarterContact sync runs every 5 minutes, so data rarely changes faster than that, and screens that
    // change data refresh their own queries (invalidateQueries). With 1 minute, every return to a page re-read it.
    queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 5 * 60_000 },
  },
});

// Reports any query that fails or takes more than 3 seconds to the browser console, with its key and time, so a screen
// that is slow to load can be traced to the request behind it (open the console and look for "[slow query]").
const SLOW_QUERY_MS = 3000;
const startedAt = new Map<string, number>();
queryClient.getQueryCache().subscribe((event) => {
  if (event.type !== 'updated') return;
  const hash = event.query.queryHash;
  const action = event.action;
  if (action.type === 'fetch') {
    startedAt.set(hash, performance.now());
  } else if (action.type === 'success' || action.type === 'error') {
    const began = startedAt.get(hash);
    startedAt.delete(hash);
    if (began === undefined) return;
    const ms = Math.round(performance.now() - began);
    if (action.type === 'error') console.warn(`[slow query] ${event.query.queryKey.join('/')} failed after ${ms} ms:`, action.error);
    else if (ms > SLOW_QUERY_MS) console.warn(`[slow query] ${event.query.queryKey.join('/')} took ${ms} ms`);
  }
});

// Query keys whose data belongs to the signed-in user (row-level security returns different rows per user).
export const USER_SCOPED_QUERY_KEYS = ['records', 'properties', 'property-filter-options', 'markets', 'activity', 'my-role', 'role-permissions', 'team-members'] as const;

// Dashboard data changes slowly and its queries are heavy on the database, so it is kept for 5 minutes.
export const DASHBOARD_STALE_MS = 5 * 60_000;
