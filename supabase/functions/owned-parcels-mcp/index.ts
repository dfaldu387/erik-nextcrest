import { compareOwners, displayOwnerName, standardOwnerName } from './ownerMatch.ts';

// Nexcrest owned-parcels connector for claude.ai (remote MCP over HTTP, OAuth 2.1 with PKCE).
// Same shape as the Top Agent Tracker connector: a read-only MCP server, an OAuth approval page where the
// super admin signs in, and tokens that only allow read-only tools.
//
// Tools (read-only):
//   list_counties()  -> every state + county we hold, with its parcel count (get_market_summary, migration 095).
//   check_owned_parcels(state, county, apns)  -> which APNs we own, with the stored APN, owner name, mailing address and LP id.
//   list_owned_parcels(state, county, page_size<=500, page_token) -> every owned parcel in a county, one page at a time.
//
// Endpoints (base = <SUPABASE_URL>/functions/v1/owned-parcels-mcp):
//   /.well-known/oauth-protected-resource      resource metadata
//   /.well-known/oauth-authorization-server    authorization server metadata
//   /oauth/register   POST   dynamic client registration (stateless: client_id is a signed token)
//   /oauth/authorize  GET    login page;  POST  signs in as an admin profile, then redirects with a code
//   /oauth/token      POST   exchanges the code (PKCE S256) for a 1-hour access token
//   /mcp              POST   JSON-RPC: initialize, ping, tools/list, tools/call (needs a Bearer token)
//
// Optional secret: PUBLIC_BASE_URL=https://nextcrest.dev-build.in (the public address, when routed through the web host)
// Deploy:  npx supabase functions deploy owned-parcels-mcp --no-verify-jwt --project-ref <ref>
// Secret:  npx supabase secrets set MCP_SIGNING_SECRET=<random 48+ chars> --project-ref <ref>
// (SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided by the platform.)

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const SIGNING_SECRET = Deno.env.get('MCP_SIGNING_SECRET') ?? '';
// Pre-shared API key for claude.ai custom integrations (Bearer token auth).
// Set via: npx supabase secrets set MCP_API_KEY=<random48chars>
const MCP_API_KEY = Deno.env.get('MCP_API_KEY') ?? '';
// Public address that Claude connects to. Defaults to the Supabase function URL. Set PUBLIC_BASE_URL (for example
// https://nextcrest.dev-build.in) when the web host forwards /mcp, /oauth/* and /.well-known/oauth-* to this function.
const BASE = (Deno.env.get('PUBLIC_BASE_URL') || `${SUPABASE_URL}/functions/v1/owned-parcels-mcp`).replace(/\/+$/, '');
const FN_PREFIX = '/owned-parcels-mcp';
const SCOPE = 'mcp:admin';
const PROTOCOL_VERSION = '2025-06-18';
const NAME_RE = /^[A-Za-z][A-Za-z .'-]{0,63}$/;
const MAX_APNS = 500;
const enc = new TextEncoder();

// ---------- signed tokens (HMAC-SHA256, stateless) ----------

const b64u = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function hmacKey(): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', enc.encode(SIGNING_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

async function sign(payload: Record<string, unknown>): Promise<string> {
  const body = b64u(enc.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(), enc.encode(body)));
  return `${body}.${b64u(sig)}`;
}

// Returns the payload when the signature is valid and the token has not expired. Otherwise null.
async function verify(token: string, typ: string): Promise<Record<string, any> | null> {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  let ok = false;
  try {
    ok = await crypto.subtle.verify('HMAC', await hmacKey(), unb64u(parts[1]), enc.encode(parts[0]));
  } catch {
    return null;
  }
  if (!ok) return null;
  const payload = JSON.parse(new TextDecoder().decode(unb64u(parts[0])));
  if (payload.typ !== typ) return null;
  if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}

async function sha256b64u(text: string): Promise<string> {
  return b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text))));
}

// ---------- helpers ----------

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
};

const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...CORS_HEADERS, ...extra } });

const html = (status: number, body: string) =>
  new Response(new TextEncoder().encode(body), { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function validRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

// Admin check: the login must be a profile with role "admin". Returns the user id, or null.
async function adminLogin(email: string, password: string): Promise<string | null> {
  const r = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!r.ok) return null;
  const session = await r.json();
  const p = await fetch(`${SUPABASE_URL}/rest/v1/profiles?select=role&id=eq.${session.user.id}`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
  });
  const rows = p.ok ? await p.json() : [];
  return rows[0]?.role === 'admin' ? session.user.id : null;
}

// ---------- OAuth ----------

function loginPage(params: Record<string, string>, error?: string): Response {
  const hidden = Object.entries(params)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join('');
  return html(
    200,
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Nexcrest Supabase MCP - connect Claude</title>
<body style="font-family:system-ui;max-width:360px;margin:60px auto;padding:0 16px">
<h2>Connect Claude to Nexcrest</h2>
<p>Sign in with your Nexcrest admin account. Claude will get read-only access to the owned-parcel check.</p>
${error ? `<p style="color:#b00020">${esc(error)}</p>` : ''}
<form method="POST">${hidden}
<label>Email<br><input name="email" type="email" required style="width:100%"></label><br><br>
<label>Password<br><input name="password" type="password" required style="width:100%"></label><br><br>
<button type="submit">Approve</button>
</form></body>`,
  );
}

async function registerClient(req: Request): Promise<Response> {
  const body = await req.json().catch(() => null);
  const uris: unknown = body?.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === 'string' && validRedirect(u))) {
    return json(400, { error: 'invalid_redirect_uri' });
  }
  const clientId = await sign({ typ: 'client', uris });
  return json(201, {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: typeof body?.client_name === 'string' ? body.client_name.slice(0, 100) : 'Claude',
    redirect_uris: uris,
    grant_types: ['authorization_code'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  });
}

async function checkAuthorizeParams(q: URLSearchParams): Promise<{ ok: true; params: Record<string, string> } | { ok: false; message: string }> {
  const clientId = q.get('client_id') ?? '';
  const redirectUri = q.get('redirect_uri') ?? '';
  const challenge = q.get('code_challenge') ?? '';
  const state = q.get('state') ?? '';
  const client = await verify(clientId, 'client');
  if (!client || !Array.isArray(client.uris) || !client.uris.includes(redirectUri)) {
    return { ok: false, message: 'Unknown client or redirect URI.' };
  }
  if (q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !challenge) {
    return { ok: false, message: 'PKCE with S256 is required.' };
  }
  return {
    ok: true,
    params: { client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, state },
  };
}

async function authorize(req: Request): Promise<Response> {
  if (req.method === 'GET') {
    const sp = new URL(req.url).searchParams;
    const check = await checkAuthorizeParams(sp);
    if (!check.ok) return json(400, { error: 'invalid_request', error_description: check.message });
    // Serve the login page as a static file from the app host to avoid Supabase
    // Edge Runtime forcing Content-Type: text/plain on HTML responses.
    const loginUrl = new URL(`${BASE}/oauth-login.html`);
    for (const [k, v] of sp) loginUrl.searchParams.set(k, v);
    return Response.redirect(loginUrl.toString(), 302);
  }

  // POST: sign in and issue a short-lived code
  const form = await req.formData();
  const params: Record<string, string> = {};
  for (const k of ['client_id', 'redirect_uri', 'code_challenge', 'state']) params[k] = String(form.get(k) ?? '');
  const search = new URLSearchParams({ ...params, response_type: 'code', code_challenge_method: 'S256' });
  const check = await checkAuthorizeParams(search);
  if (!check.ok) return json(400, { error: 'invalid_request', error_description: check.message });

  const userId = await adminLogin(String(form.get('email') ?? ''), String(form.get('password') ?? ''));
  if (!userId) {
    const loginUrl = new URL(`${BASE}/oauth-login.html`);
    for (const [k, v] of Object.entries(params)) loginUrl.searchParams.set(k, v);
    loginUrl.searchParams.set('response_type', 'code');
    loginUrl.searchParams.set('code_challenge_method', 'S256');
    loginUrl.searchParams.set('error', 'Sign-in failed, or this account is not an admin.');
    return Response.redirect(loginUrl.toString(), 302);
  }

  const code = await sign({
    typ: 'code',
    sub: userId,
    cid: params.client_id,
    ru: params.redirect_uri,
    cc: params.code_challenge,
    exp: Math.floor(Date.now() / 1000) + 120,
  });
  const target = new URL(params.redirect_uri);
  target.searchParams.set('code', code);
  if (params.state) target.searchParams.set('state', params.state);
  return Response.redirect(target.toString(), 302);
}

async function token(req: Request): Promise<Response> {
  const form = await req.formData().catch(() => null);
  if (!form || form.get('grant_type') !== 'authorization_code') {
    return json(400, { error: 'unsupported_grant_type' });
  }
  const code = await verify(String(form.get('code') ?? ''), 'code');
  if (!code) return json(400, { error: 'invalid_grant' });
  if (code.cid !== form.get('client_id') || code.ru !== form.get('redirect_uri')) {
    return json(400, { error: 'invalid_grant' });
  }
  const verifier = String(form.get('code_verifier') ?? '');
  if (!verifier || (await sha256b64u(verifier)) !== code.cc) return json(400, { error: 'invalid_grant' });

  const now = Math.floor(Date.now() / 1000);
  const accessToken = await sign({ typ: 'access', sub: code.sub, scope: SCOPE, exp: now + 3600 });
  return json(200, { access_token: accessToken, token_type: 'Bearer', expires_in: 3600, scope: SCOPE });
}

// ---------- MCP ----------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const COUNTIES_TOOL = {
  name: 'list_counties',
  description:
    'Read-only. Lists every County (State + County) Nexcrest holds, with the number of parcels in each. ' +
    'Use the state and county names it returns as the state and county inputs of the other tools.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: READ_ONLY,
};

const TOOL = {
  name: 'check_owned_parcels',
  description:
    'Read-only. For one County (State + County) and a list of APNs, reports which parcels Nexcrest already owns. ' +
    'Matches on normalized APN (spaces, dashes, dots, underscores and slashes are ignored). For each APN it returns the ' +
    'APN exactly as stored (apn_stored), the owner name, the full mailing address (street, city, state ZIP) and the Land Portal property id. ' +
    'When land_portal_owners is given (one Land Portal owner per APN, same order), each owned parcel also gets owner_match: ' +
    'same_owner (keep), owner_changed (the old owner has sold, so skip the old owner and send the new owner for skip trace), ' +
    'review (shares a surname or word, check county GIS first) or no_stored_owner / no_land_portal_owner.',
  inputSchema: {
    type: 'object',
    properties: {
      state: { type: 'string', description: 'State name or code, e.g. "North Carolina" or "NC"' },
      county: { type: 'string', description: 'County name, e.g. "Durham"' },
      apns: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_APNS, description: 'APNs as written in Land Portal' },
      land_portal_owners: {
        type: 'array',
        items: { type: 'string' },
        maxItems: MAX_APNS,
        description: 'Optional. The current Land Portal owner name for each APN, in the same order as apns (use "" if unknown).',
      },
    },
    required: ['state', 'county', 'apns'],
    additionalProperties: false,
  },
  annotations: READ_ONLY,
};

const LIST_TOOL = {
  name: 'list_owned_parcels',
  description:
    'Read-only. Lists every parcel Nexcrest owns in one County (State + County), one page at a time. Each parcel has the APN ' +
    'as stored, the normalized APN, the owner name, the full mailing address (street, city, state ZIP), acres and the Nexcrest internal ID. ' +
    'When next_page_token is not null, pass it back as page_token to get the next page.',
  inputSchema: {
    type: 'object',
    properties: {
      state: { type: 'string', description: 'State name or code, e.g. "North Carolina" or "NC"' },
      county: { type: 'string', description: 'County name, e.g. "Durham"' },
      page_size: { type: 'integer', minimum: 1, maximum: 500, default: 500, description: 'Parcels per page (1 to 500)' },
      page_token: { type: 'string', description: 'next_page_token from the previous page; omit for the first page' },
    },
    required: ['state', 'county'],
    additionalProperties: false,
  },
  annotations: READ_ONLY,
};

async function checkOwnedParcels(args: any) {
  const state = String(args?.state ?? '');
  const county = String(args?.county ?? '');
  const apns: unknown = args?.apns;
  if (!NAME_RE.test(state)) throw new Error('state must be a state name or code, letters only');
  if (!NAME_RE.test(county)) throw new Error('county must be a county name, letters only');
  if (!Array.isArray(apns) || apns.length === 0 || apns.length > MAX_APNS || !apns.every((a) => typeof a === 'string')) {
    throw new Error(`apns must be 1 to ${MAX_APNS} strings`);
  }
  // The matching rules live in the database (owned_parcels_lookup, migration 122). This only passes the APNs through.
  const list = apns as string[];
  const lpOwners: unknown = args?.land_portal_owners;
  if (lpOwners !== undefined && (!Array.isArray(lpOwners) || lpOwners.length !== list.length || !lpOwners.every((o) => typeof o === 'string'))) {
    throw new Error('land_portal_owners must be one string per APN, in the same order as apns');
  }
  const rows = await rpc<LookupRow>('owned_parcels_lookup', { p_state: state, p_county: county, p_apns: list });
  const columns = await ownerColumns(rows.filter((r) => r.property_id).map((r) => r.property_id as string));
  const results = rows.map((row, i) => {
    const cached = row.property_id ? columns.get(row.property_id) : undefined;
    const f = cached?.fields ?? {};
    const col = (k: string) => (typeof f[k] === 'string' ? (f[k] as string) : null);
    const base = {
      apn: row.apn_input,
      owned: row.owned,
      property_id: row.property_id,
      apn_stored: row.apn_stored,
      owner_full_name: row.owner_full_name,
      owner_name_standard: standardOwnerName(row.owner_full_name, col('Owner 1 First Name'), col('Owner 1 Middle Name'), col('Owner 1 Last Name')),
      last_sale_date: cached?.last_sale_date ?? lastSaleDate(f),
      mailing_address: row.mailing_address,
      lp_property_id: row.lp_property_id,
    };
    if (!Array.isArray(lpOwners)) return base;
    // Owner comparison only makes sense for parcels Nexcrest owns; unowned parcels are new buys, not owner changes.
    if (!row.owned) return { ...base, owner_match: 'not_owned' as const };
    const cmp = compareOwners(lpOwners[i] as string, row.owner_full_name);
    return { ...base, owner_match: cmp.verdict, matched_stored_owner: cmp.matchedStoredOwner, owner_match_note: cmp.note };
  });
  return { state, county, checked: list.length, owned_count: results.filter((x) => x.owned).length, results };
}

type LookupRow = {
  apn_input: string;
  owned: boolean;
  property_id: string | null;
  apn_stored: string | null;
  owner_full_name: string | null;
  mailing_address: string | null;
  lp_property_id: string | null;
};

// Calls a database function with the service key. Throws with the database message when it fails.
async function rpc<T>(name: string, body: Record<string, unknown>): Promise<T[]> {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    throw new Error(`${name} failed (HTTP ${r.status}) ${detail.slice(0, 200)}`);
  }
  return ((await r.json()) ?? []) as T[];
}

// The latest sale date Land Portal reports (current sale recording or contract date, else the previous sale), as YYYY-MM-DD.
// This is Land Portal's own record, so it can show that the owner changed after the parcel was bought.
function lastSaleDate(fields: Record<string, unknown>): string | null {
  const dates = ['Current Sale Recording Date', 'Current Sale Contract Date', 'Prev Sale Recording Date', 'Prev Sale Contract Date']
    .map((k) => (typeof fields[k] === 'string' ? (fields[k] as string).trim().slice(0, 10) : ''))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  return dates.length ? dates.sort().reverse()[0] : null;
}

// The Land Portal first, middle and last name columns for some properties (service key, read-only), keyed by property id.
async function ownerColumns(ids: string[]): Promise<Map<string, { fields: Record<string, unknown>; last_sale_date: string | null }>> {
  const out = new Map<string, { fields: Record<string, unknown>; last_sale_date: string | null }>();
  const valid = [...new Set(ids)].filter((id) => UUID_RE.test(id));
  for (let i = 0; i < valid.length; i += 200) {
    const chunk = valid.slice(i, i + 200);
    const r = await fetch(`${SUPABASE_URL}/rest/v1/properties?select=id,import_fields,last_sale_date&id=in.(${chunk.join(',')})`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
    });
    if (!r.ok) throw new Error(`properties lookup failed (HTTP ${r.status})`);
    for (const row of ((await r.json()) ?? []) as { id: string; import_fields: Record<string, unknown> | null; last_sale_date: string | null }[]) {
      out.set(row.id, { fields: row.import_fields ?? {}, last_sale_date: row.last_sale_date ?? null });
    }
  }
  return out;
}

// One page of every owned parcel in a county, ordered by id. next_page_token is the last id when the page is full.
async function listOwnedParcels(args: any) {
  const state = String(args?.state ?? '');
  const county = String(args?.county ?? '');
  if (!NAME_RE.test(state)) throw new Error('state must be a state name or code, letters only');
  if (!NAME_RE.test(county)) throw new Error('county must be a county name, letters only');
  const pageSize = args?.page_size === undefined || args?.page_size === null ? 500 : Number(args.page_size);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) throw new Error('page_size must be a whole number from 1 to 500');
  const token = args?.page_token === undefined || args?.page_token === null || args?.page_token === '' ? null : String(args.page_token);
  if (token !== null && !UUID_RE.test(token)) throw new Error('page_token is not valid; use next_page_token from the previous page');

  // Paging and the county rule come from owned_parcels_after (migration 102).
  const rows = await rpc<ParcelRow>('owned_parcels_after', { p_state: state, p_county: county, p_after: token, p_limit: pageSize });
  const parcels = rows.map((row) => {
    const fields = row.import_fields ?? {};
    const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

    // Owner name: the full owner name as imported, with co-owners kept. The separate Owner 1 first/middle/last
    // columns from Land Portal are not rebuilt here: they are sometimes cut short or out of order, and rebuilding
    // from them dropped co-owners and changed the word order. Only a doubled name ("JOHN SMITH JOHN SMITH") is cleaned.
    const rawName = (row.owner_name ?? '').trim();
    const nameMatch = rawName.match(/^(.+) \1$/);
    const owner_full_name = nameMatch ? nameMatch[1] : rawName || null;

    // Full mailing address. For older imports city/state/zip may be null in dedicated columns
    // but still present in import_fields under the original LP column names.
    const city  = row.mailing_city?.trim()  || str(fields['Mail City']);
    const mst   = row.mailing_state?.trim() || str(fields['Mail State']);
    const zip   = row.mailing_zip?.trim()   || str(fields['Mail Zip']);
    const stateZip = [mst, zip].filter(Boolean).join(' ');
    const mailing_address = [(row.mailing_address ?? '').trim(), city, stateZip]
      .filter(Boolean)
      .join(', ') || null;

    return {
      apn_stored: row.apn_raw,
      apn_normalized: row.apn_normalized,
      property_id: row.id,
      owner_full_name,
      owner_name_standard: standardOwnerName(owner_full_name, str(fields['Owner 1 First Name']), str(fields['Owner 1 Middle Name']), str(fields['Owner 1 Last Name'])),
      last_sale_date: row.last_sale_date ?? lastSaleDate(fields),
      mailing_address,
      acres: row.acreage,
      // The real Land Portal ID only. internal_id is our own key, never a Land Portal ID, so it is not used here.
      lp_property_id: row.landportal_property_id?.trim() || null,
    };
  });
  const next = rows.length === pageSize ? rows[rows.length - 1].id : null;
  return { state, county, page_size: pageSize, count: parcels.length, next_page_token: next, parcels };
}

// Every county we hold, with its parcel count, from list_counties() (migration 127). No arguments.
async function listCounties(_args: any) {
  const rows = await rpc<{ state: string; county: string; parcels: number }>('list_counties', {});
  const counties = rows
    .filter((r) => r.state && r.county)
    .map((r) => ({ state: r.state, county: r.county, parcels: Number(r.parcels) }));
  return { count: counties.length, counties };
}

const PLAN_TOOL = {
  name: 'plan_purchase_run',
  description:
    'Read-only dry run for one County (State + County). Give the APNs from a Land Portal search, the Land Portal owner for each APN, and the prices. ' +
    'It reports, before any purchase or skip trace: parcels already owned (excluded), new parcels to buy and their cost, owned parcels whose owner changed, ' +
    'parcels to review (held), and the skip-trace count and cost after reusing contacts already on file. ' +
    'It never buys, imports, exports or skip traces, and it writes nothing. Each run needs the caller to approve any spend.',
  inputSchema: {
    type: 'object',
    properties: {
      state: { type: 'string', description: 'State name or code, e.g. "Alabama" or "AL"' },
      county: { type: 'string', description: 'County name, e.g. "Macon"' },
      apns: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_APNS, description: 'APNs from the Land Portal search' },
      land_portal_owners: {
        type: 'array',
        items: { type: 'string' },
        maxItems: MAX_APNS,
        description: 'Land Portal owner name for each APN, same order as apns. Needed for the owner-change and contact-reuse checks.',
      },
      price_per_new_parcel: { type: 'number', minimum: 0, description: 'Land Portal cost of one new parcel, in dollars' },
      price_per_skip_trace: { type: 'number', minimum: 0, description: 'Cost of one skip trace, in dollars' },
    },
    required: ['state', 'county', 'apns', 'price_per_new_parcel', 'price_per_skip_trace'],
    additionalProperties: false,
  },
  annotations: READ_ONLY,
};

// Owner keys for owner names as Land Portal gives them (exact match on properties.owner_name), keyed by owner name.
async function ownerKeysByName(names: string[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  const valid = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  for (let i = 0; i < valid.length; i += 100) {
    const chunk = valid.slice(i, i + 100);
    const list = `(${chunk.map((n) => `"${n.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')})`;
    const r = await fetch(
      `${SUPABASE_URL}/rest/v1/properties?select=owner_name,owner_key&owner_key=not.is.null&owner_name=in.${encodeURIComponent(list)}`,
      { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } },
    );
    if (!r.ok) throw new Error(`owner key lookup failed (HTTP ${r.status})`);
    for (const row of ((await r.json()) ?? []) as { owner_name: string; owner_key: string }[]) {
      if (!out.has(row.owner_name)) out.set(row.owner_name, new Set());
      out.get(row.owner_name)!.add(row.owner_key);
    }
  }
  return out;
}

async function planPurchaseRun(args: any) {
  const state = String(args?.state ?? '');
  const county = String(args?.county ?? '');
  const apns: unknown = args?.apns;
  if (!NAME_RE.test(state)) throw new Error('state must be a state name or code, letters only');
  if (!NAME_RE.test(county)) throw new Error('county must be a county name, letters only');
  if (!Array.isArray(apns) || apns.length === 0 || apns.length > MAX_APNS || !apns.every((a) => typeof a === 'string')) {
    throw new Error(`apns must be 1 to ${MAX_APNS} strings; split a longer list into runs`);
  }
  const pNew = Number(args?.price_per_new_parcel);
  const pTrace = Number(args?.price_per_skip_trace);
  if (!Number.isFinite(pNew) || pNew < 0) throw new Error('price_per_new_parcel must be a number of 0 or more');
  if (!Number.isFinite(pTrace) || pTrace < 0) throw new Error('price_per_skip_trace must be a number of 0 or more');

  const list = apns as string[];
  const lpOwners: string[] | null = Array.isArray(args?.land_portal_owners) ? args.land_portal_owners : null;
  const check = await checkOwnedParcels({ state, county, apns: list, land_portal_owners: lpOwners ?? undefined });
  const results = check.results as any[];

  const newParcels: any[] = [];
  const ownedSame: any[] = [];
  const ownerChanged: any[] = [];
  const review: any[] = [];
  results.forEach((r, i) => {
    const lpOwner = lpOwners ? (lpOwners[i] ?? '').trim() : '';
    if (!r.owned) {
      newParcels.push({ apn: r.apn, lp_owner: lpOwner || null });
    } else if (r.owner_match === 'same_owner') {
      ownedSame.push({ apn: r.apn });
    } else if (r.owner_match === 'owner_changed') {
      ownerChanged.push({ apn: r.apn, stored_owner: r.owner_full_name, lp_owner: lpOwner || null, last_sale_date: r.last_sale_date });
    } else if (r.owner_match === undefined) {
      // No Land Portal owners were given, so the owner check did not run. The parcel is owned and is kept as is.
      ownedSame.push({ apn: r.apn, note: 'owner check not run' });
    } else {
      review.push({ apn: r.apn, verdict: r.owner_match, stored_owner: r.owner_full_name, lp_owner: lpOwner || null });
    }
  });

  // Skip-trace candidates: parcels to buy (owner comes with the purchase; the Land Portal owner stands in for it)
  // and owned parcels whose owner changed (the new owner is the one to trace). Held parcels are not traced.
  const candidates = [...newParcels, ...ownerChanged];
  let reusable = 0;
  const reusedApns: string[] = [];
  if (lpOwners && candidates.length) {
    const keysByName = await ownerKeysByName(candidates.map((c) => c.lp_owner ?? '').filter(Boolean));
    const allKeys = [...new Set([...keysByName.values()].flatMap((s) => [...s]))];
    const usable = new Set<string>();
    for (let i = 0; i < allKeys.length; i += 200) {
      const rows = await rpc<{ owner_key: string }>('owners_with_usable_phone', { p_owner_keys: allKeys.slice(i, i + 200) });
      rows.forEach((r) => usable.add(r.owner_key));
    }
    for (const c of candidates) {
      const keys = c.lp_owner ? keysByName.get(c.lp_owner) : undefined;
      if (keys && [...keys].some((k) => usable.has(k))) {
        reusable++;
        reusedApns.push(c.apn);
      }
    }
  }
  const toTrace = candidates.length - reusable;

  const purchaseCost = Math.round(newParcels.length * pNew * 100) / 100;
  const traceCost = Math.round(toTrace * pTrace * 100) / 100;
  const notes: string[] = [];
  if (!lpOwners) notes.push('No land_portal_owners given: owner changes and contact reuse were not checked, so every parcel to buy is counted for skip trace.');
  notes.push('Owners of parcels to buy are not known until the purchase arrives; the Land Portal owner name is used to estimate reuse, so the reuse count is approximate and the skip-trace count may be high.');
  notes.push('Contact reuse matches the Land Portal owner name to stored owner names and checks for a usable phone (same rule as the skip-trace planner). The reuse window in months is not applied.');
  if (new Set(list).size !== list.length) notes.push('Some APNs were repeated in the input; each counts once in the totals.');

  return {
    state,
    county,
    apns_checked: list.length,
    dry_run: true,
    summary: {
      already_owned_excluded: results.length - newParcels.length,
      new_to_buy: newParcels.length,
      owned_same_owner: ownedSame.length,
      owner_changed: ownerChanged.length,
      review_held: review.length,
    },
    purchase: { parcels: newParcels.length, price_per_parcel: pNew, estimated_cost: purchaseCost },
    skip_trace: {
      candidates: candidates.length,
      reusable_contact_on_file: reusable,
      to_trace: toTrace,
      price_per_trace: pTrace,
      estimated_cost: traceCost,
    },
    estimated_total: Math.round((purchaseCost + traceCost) * 100) / 100,
    approval_needed: 'Nothing is bought or traced by this tool. Each purchase and each skip-trace batch needs the owner’s explicit approval.',
    lists: {
      new_to_buy_apns: newParcels.map((p) => p.apn),
      owner_changed: ownerChanged,
      review_held: review,
      skip_trace_reused_apns: reusedApns,
    },
    notes,
  };
}

// ---------------------------------------------------------------------------
// Land Portal county search (step 1 of the county job). Filter search only: it reads parcels and never creates an
// export, so no export tokens are used. The filters come in with each call (from the project that holds the rules);
// nothing about the rules is stored here. Requests run about 1 a second, under the 60 a minute limit.
// ---------------------------------------------------------------------------
const LANDPORT_API = 'https://api.landportal.com/v2';
const SEARCH_MAX_PAGES = 40; // 100 rows a page, so up to 4,000 parcels a county list

const SEARCH_TOOL = {
  name: 'search_land_portal_county',
  description:
    'Read-only. Searches Land Portal for one county using the filter list given in this call (filters). The rules are not stored here: ' +
    'pass the exact Land Portal filter objects from the project that holds the criteria. Filter search only: no export, no purchase, no writes. ' +
    'Removes repeated APNs and marks each parcel owned or new against our records.',
  inputSchema: {
    type: 'object',
    properties: {
      state: { type: 'string', description: 'State name or code, e.g. "Texas" or "TX"' },
      county: { type: 'string', description: 'County name, e.g. "Smith"' },
      fips: { type: 'string', description: '5-digit county FIPS code, e.g. "48423" for Smith County, TX' },
      filters: {
        type: 'array',
        minItems: 1,
        maxItems: 40,
        description:
          'Land Portal V2 filter objects, exactly as the project sends them, e.g. {"key":"vacant","operator":"boolean","value":true}. Do not include fips here; the county goes in fips.',
        items: {
          type: 'object',
          properties: { key: { type: 'string' }, operator: { type: 'string' } },
          required: ['key', 'operator'],
          additionalProperties: true,
        },
      },
    },
    required: ['state', 'county', 'fips', 'filters'],
    additionalProperties: false,
  },
  annotations: READ_ONLY,
};

async function searchLandPortalCounty(args: any) {
  const state = String(args?.state ?? '');
  const county = String(args?.county ?? '');
  const fips = String(args?.fips ?? '');
  if (!NAME_RE.test(state)) throw new Error('state must be a state name or code, letters only');
  if (!NAME_RE.test(county)) throw new Error('county must be a county name, letters only');
  if (!/^\d{5}$/.test(fips)) throw new Error('fips must be a 5-digit county code');
  const filters: unknown = args?.filters;
  if (!Array.isArray(filters) || filters.length === 0 || filters.length > 40) throw new Error('filters must be 1 to 40 filter objects');
  for (const f of filters as any[]) {
    if (!f || typeof f !== 'object' || typeof f.key !== 'string' || typeof f.operator !== 'string') {
      throw new Error('each filter needs a key and an operator (Land Portal V2 format)');
    }
    if (f.key === 'fips') throw new Error('do not put fips in filters; pass it as fips');
  }
  const key = Deno.env.get('LANDPORT_V2_API_KEY') ?? '';
  if (!key) throw new Error('Land Portal key is not set on the connector');

  type LpRow = { apn: string; owner_full_name: string | null; lot_size_acres: number | null; street_address: string | null; property_id: string | null };
  const raw: LpRow[] = [];
  let total = 0;
  let token: string | undefined;
  let pages = 0;
  do {
    const q = new URLSearchParams({ page_size: '100' });
    if (token) q.set('page_token', token);
    const r = await fetch(`${LANDPORT_API}/filter-data?${q}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fips: [fips], filters }),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.data) throw new Error(`Land Portal search failed (HTTP ${r.status}) ${String(j?.message ?? '').slice(0, 160)}`);
    if (pages === 0) total = Number(j.data.count) || 0;
    raw.push(...((j.data.properties ?? []) as LpRow[]));
    token = j.data.next_page_token || undefined;
    pages++;
    if (token) await new Promise((res) => setTimeout(res, 1000));
  } while (token && pages < SEARCH_MAX_PAGES);
  const truncated = Boolean(token);

  // Remove repeated APNs, keeping the first occurrence.
  const seen = new Set<string>();
  const unique: LpRow[] = [];
  for (const row of raw) {
    const k = String(row.apn ?? '').trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    unique.push({ ...row, apn: k });
  }

  // Owned check against our records, in batches (read-only database function).
  const ownedSet = new Set<string>();
  for (let i = 0; i < unique.length; i += 200) {
    const batch = unique.slice(i, i + 200).map((r) => r.apn);
    const rows = await rpc<{ apn_input: string; owned: boolean }>('owned_parcels_lookup', { p_state: state, p_county: county, p_apns: batch });
    rows.forEach((r) => {
      if (r.owned) ownedSet.add(r.apn_input);
    });
  }

  const parcels = unique.map((r) => ({
    apn: r.apn,
    owner: r.owner_full_name,
    acres: r.lot_size_acres,
    address: r.street_address,
    already_owned: ownedSet.has(r.apn),
  }));
  const alreadyOwned = parcels.filter((p) => p.already_owned).length;
  return {
    state,
    county,
    fips,
    filter_keys: (filters as any[]).map((f) => f.key),
    land_portal_count: total,
    found: raw.length,
    duplicates_removed: raw.length - unique.length,
    unique: unique.length,
    already_owned: alreadyOwned,
    new: unique.length - alreadyOwned,
    truncated,
    no_export_used: true,
    parcels,
  };
}

type ParcelRow = {
  id: string;
  internal_id: string | null;
  landportal_property_id: string | null;
  apn_raw: string | null;
  apn_normalized: string | null;
  owner_name: string | null;
  mailing_address: string | null;
  mailing_city: string | null;
  mailing_state: string | null;
  mailing_zip: string | null;
  import_fields: Record<string, unknown> | null;
  last_sale_date: string | null;
  acreage: number | string | null;
};


function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

async function handleRpc(msg: any): Promise<Record<string, unknown> | null> {
  const isRequest = msg && typeof msg === 'object' && 'id' in msg && typeof msg.method === 'string';
  if (!isRequest) return null; // notifications and responses get no reply
  const id = msg.id;
  try {
    switch (msg.method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'Nexcrest Supabase MCP', version: '1.0.0' },
            instructions:
              'Read-only access to Nexcrest owned parcels. Use list_counties to see every county we hold. Use check_owned_parcels with State, County and APNs before exporting from Land Portal. Use list_owned_parcels to page through every owned parcel in a county. Use plan_purchase_run for a dry run before any purchase: it counts what is already owned, what is new, owner changes and skip-trace needs, with estimated costs. It never buys or traces anything; every spend needs the owner’s approval.',
          },
        };
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: [COUNTIES_TOOL, TOOL, LIST_TOOL, SEARCH_TOOL, PLAN_TOOL] } };
      case 'tools/call': {
        const name = msg.params?.name;
        const handler =
          name === COUNTIES_TOOL.name ? listCounties : name === TOOL.name ? checkOwnedParcels : name === LIST_TOOL.name ? listOwnedParcels : name === PLAN_TOOL.name ? planPurchaseRun : name === SEARCH_TOOL.name ? searchLandPortalCounty : null;
        if (!handler) return rpcError(id, -32602, 'Unknown tool');
        try {
          const data = await handler(msg.params.arguments);
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] } };
        } catch (err) {
          return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `${name} failed: ${(err as Error).message}` }] } };
        }
      }
      default:
        return rpcError(id, -32601, `Method not found: ${msg.method}`);
    }
  } catch (err) {
    return rpcError(id, -32603, (err as Error).message);
  }
}

async function mcp(req: Request): Promise<Response> {
  const bearer = req.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1] ?? '';
  // Accept either an OAuth access token OR the pre-shared MCP_API_KEY.
  const apiKeyOk = MCP_API_KEY.length >= 32 && bearer === MCP_API_KEY;
  const session = bearer && !apiKeyOk ? await verify(bearer, 'access') : null;
  const authed = apiKeyOk || (session?.scope === SCOPE);
  if (!authed) {
    return json(401, { error: 'unauthorized' }, {
      'WWW-Authenticate': `Bearer resource_metadata="${BASE}/mcp/.well-known/oauth-protected-resource"`,
    });
  }
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' }, { Allow: 'POST' });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(400, rpcError(null, -32700, 'Parse error'));
  }
  const messages = Array.isArray(body) ? body : [body];
  const replies = (await Promise.all(messages.map((m) => handleRpc(m)))).filter((r) => r !== null);
  if (replies.length === 0) return new Response(null, { status: 202 });
  return json(200, Array.isArray(body) ? replies : replies[0]);
}

// ---------- routing ----------

const protectedResourceBody = () => ({
  resource: `${BASE}/mcp`,
  authorization_servers: [BASE],
  scopes_supported: [SCOPE],
  bearer_methods_supported: ['header'],
});

const authServerBody = () => ({
  issuer: BASE,
  authorization_endpoint: `${BASE}/authorize`,
  token_endpoint: `${BASE}/token`,
  registration_endpoint: `${BASE}/register`,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  scopes_supported: [SCOPE],
});

Deno.serve(async (req) => {
  if (!SUPABASE_URL || !ANON_KEY || !SERVICE_KEY || SIGNING_SECRET.length < 32) {
    return json(500, { error: 'server_not_configured' });
  }

  // CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(req.url);
  // Strip the Supabase function prefix AND an optional /mcp segment so that
  // clients that resolve well-known paths relative to the /mcp URL still work.
  let path = url.pathname.startsWith(FN_PREFIX) ? url.pathname.slice(FN_PREFIX.length) || '/' : url.pathname;
  if (path.startsWith('/mcp/')) path = path.slice(4); // /mcp/.well-known/... → /.well-known/...

  if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') {
    return json(200, protectedResourceBody());
  }
  if (path === '/.well-known/oauth-authorization-server') {
    return json(200, authServerBody());
  }
  // Root paths (/authorize, /token, /register) are the ones advertised in the metadata; the /oauth/* paths still work.
  if ((path === '/register' || path === '/oauth/register') && req.method === 'POST') return registerClient(req);
  if ((path === '/authorize' || path === '/oauth/authorize') && (req.method === 'GET' || req.method === 'POST')) {
    return authorize(req);
  }
  if ((path === '/token' || path === '/oauth/token') && req.method === 'POST') return token(req);
  if (path === '/mcp') return mcp(req);
  return json(404, { error: 'not_found' });
});
