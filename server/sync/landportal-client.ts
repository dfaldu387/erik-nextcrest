// Shared Land Portal V2 request helper for the server sync scripts (landportal-orders.ts, landportal-skip-traces.ts).
// Read-only: only GET requests. Retries on 429 and 503 and stays under the 60 requests per minute baseline.

export const API_BASE = 'https://api.landportal.com/v2';
export const PAUSE_MS = 500;

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function get<T>(apiKey: string, path: string, query: Record<string, string | number | undefined>): Promise<T> {
  const params = new URLSearchParams(
    Object.entries(query)
      .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
      .map(([k, v]) => [k, String(v)]),
  );
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${API_BASE}${path}${params.size ? `?${params}` : ''}`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });
    if ((res.status === 429 || res.status === 503) && attempt < 5) {
      const wait = Number(res.headers.get('retry-after') ?? 5) * 1000;
      await pause(wait);
      continue;
    }
    const body = (await res.json().catch(() => null)) as { data?: T; error?: { code?: string; message?: string } } | null;
    if (!res.ok || !body?.data) {
      throw new Error(`${path} failed: HTTP ${res.status} ${body?.error?.code ?? ''} ${body?.error?.message ?? ''}`.trim());
    }
    await pause(PAUSE_MS);
    return body.data;
  }
}
