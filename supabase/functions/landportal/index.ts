// Land Portal V2 proxy for the hosted app (Supabase Edge Function). The same endpoints as the development proxy in
// vite.config.ts. The API key is a function secret (LANDPORT_V2_API_KEY) and is attached here, so the browser never sees it.
//
// Only a signed-in admin, owner or data manager may use it, the same roles the permission matrix gives Data Purchases and Import.
//
// Deploy:  npx supabase functions deploy landportal --no-verify-jwt --project-ref <ref>
// Secret:  npx supabase secrets set LANDPORT_V2_API_KEY=<key> --project-ref <ref>

import { createClient } from 'npm:@supabase/supabase-js@2.119.2';

const LANDPORT_V2_BASE = 'https://api.landportal.com/v2';
// Endpoints the app uses, with the HTTP methods each accepts. Anything else is refused.
const ROUTES: { pattern: RegExp; methods: string[] }[] = [
  { pattern: /^\/filter-data$/, methods: ['POST'] },
  { pattern: /^\/filter-data\/filters$/, methods: ['GET'] },
  { pattern: /^\/filter-data\/filters\/[A-Za-z0-9_]+\/values$/, methods: ['GET'] },
  { pattern: /^\/exports$/, methods: ['GET', 'POST'] },
  { pattern: /^\/exports\/[A-Za-z0-9_-]+$/, methods: ['GET'] },
  { pattern: /^\/skip-traces$/, methods: ['GET', 'POST'] },
  { pattern: /^\/skip-traces\/[A-Za-z0-9_-]+$/, methods: ['GET'] },
  // The parcel at a map point (Search & Buy map). Each call uses Land Portal's daily single-property allowance.
  { pattern: /^\/properties\/point$/, methods: ['GET'] },
];
const ALLOWED_ROLES = ['admin', 'owner', 'data_manager'];
const MAX_BODY_BYTES = 3 * 1024 * 1024; // a skip-trace order of 5,000 owners is about 2 MB

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, idempotency-key',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Expose-Headers': 'retry-after',
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...CORS_HEADERS } });

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
});

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

  const key = Deno.env.get('LANDPORT_V2_API_KEY');
  if (!key) return json(503, { success: false, message: 'Land Portal is not configured' });

  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!token) return json(401, { success: false, message: 'Sign in to NextCrest first.' });
  const { data: user, error: userError } = await db.auth.getUser(token);
  if (userError || !user.user) return json(401, { success: false, message: 'Sign in to NextCrest first.' });
  const { data: profile } = await db.from('profiles').select('role').eq('id', user.user.id).maybeSingle();
  if (!profile || !ALLOWED_ROLES.includes(profile.role as string)) {
    return json(403, { success: false, message: 'Your role cannot use Land Portal searches.' });
  }

  const method = req.method.toUpperCase();
  const url = new URL(req.url);
  // The endpoint is the part of the path after /landportal.
  const marker = url.pathname.indexOf('/landportal');
  const endpoint = (marker >= 0 ? url.pathname.slice(marker + '/landportal'.length) : url.pathname).replace(/\/+$/, '') || '/';
  const route = ROUTES.find((r) => r.pattern.test(endpoint));
  if (!route) return json(404, { success: false, message: 'Unknown Land Portal endpoint' });
  if (!route.methods.includes(method)) return json(405, { success: false, message: `${method} is not supported for ${endpoint}` });

  let body: string | undefined;
  if (method === 'POST') {
    body = await req.text();
    if (body.length > MAX_BODY_BYTES) return json(400, { success: false, message: 'Request body is too large' });
  }

  // Passed through for POSTs so a retried purchase or skip-trace order is not charged twice (Land Portal binds the key to
  // the request). Only a plain, bounded token is accepted.
  const idempotencyKey = req.headers.get('Idempotency-Key') ?? '';
  const forwardKey = method === 'POST' && /^[A-Za-z0-9:_\-.]{1,255}$/.test(idempotencyKey);

  try {
    const upstream = await fetch(`${LANDPORT_V2_BASE}${endpoint}${url.search}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(forwardKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body,
      // A little under the browser's 60 s, so the browser gets this function's answer rather than its own timeout.
      signal: AbortSignal.timeout(55000),
    });
    // Land Portal's Retry-After is passed on so the browser waits as long as the provider asks.
    const retryAfter = upstream.headers.get('Retry-After');
    const text = await upstream.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return json(502, { success: false, message: `Land Portal returned a non-JSON response (HTTP ${upstream.status})` });
    }
    const response = json(upstream.status, parsed);
    if (retryAfter) response.headers.set('Retry-After', retryAfter);
    return response;
  } catch {
    return json(502, { success: false, message: 'Land Portal did not respond' });
  }
});
