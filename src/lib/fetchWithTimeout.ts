// A fetch that gives up after a time limit. Without it, a request to a database that has stopped answering never ends and
// the screen shows its loading state forever; with it, the request fails and the screen shows its error and Retry button.

export const DB_REQUEST_TIMEOUT_MS = 30_000; // REST, RPC and auth calls (the database itself stops statements at 8 s)
export const FUNCTION_REQUEST_TIMEOUT_MS = 90_000; // Edge Functions (the SmarterContact and Land Portal work they do takes longer)

export function timeoutFor(url: string): number {
  return /\/functions\/v1\//.test(url) ? FUNCTION_REQUEST_TIMEOUT_MS : DB_REQUEST_TIMEOUT_MS;
}

export class RequestTimeoutError extends Error {
  constructor(ms: number) {
    super(`The server did not answer within ${Math.round(ms / 1000)} seconds. The database may be busy or restarting; try again in a minute.`);
    this.name = 'RequestTimeoutError';
  }
}

export function fetchWithTimeout(base: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const ms = timeoutFor(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new RequestTimeoutError(ms)), ms);
    // A caller's own abort (e.g. React Query cancelling a query) still works.
    const outer = init?.signal;
    const onOuterAbort = () => controller.abort(outer?.reason);
    if (outer) {
      if (outer.aborted) controller.abort(outer.reason);
      else outer.addEventListener('abort', onOuterAbort, { once: true });
    }
    try {
      return await base(input, { ...init, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted && controller.signal.reason instanceof RequestTimeoutError) throw controller.signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
    }
  };
}
