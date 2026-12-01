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
];
const ALLOWED_ROLES = ['admin', 'owner', 'data_manager'];
const MAX_BODY_BYTES = 3 * 1024 * 1024; // a skip-trace order of 5,000 owners is about 2 MB

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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

  try {
    const upstream = await fetch(`${LANDPORT_V2_BASE}${endpoint}${url.search}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body,
      signal: AbortSignal.timeout(30000),
    });
    const text = await upstream.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return json(502, { success: false, message: `Land Portal returned a non-JSON response (HTTP ${upstream.status})` });
    }
    return json(upstream.status, parsed);
  } catch {
    return json(502, { success: false, message: 'Land Portal did not respond' });
  }
});
