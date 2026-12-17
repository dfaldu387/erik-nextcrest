// Owned-parcel lookup for the MCP connector. Read-only: it only issues GET requests.
// Auth: signs in with the app's admin login (ADMIN_EMAIL / ADMIN_PASSWORD), then refuses to run unless the
// profile's role is "admin". Row-level security then applies to that user, exactly as it does in the app.
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

// Reads KEY=VALUE pairs from the repo .env. Values are kept in memory only and never printed.
export function loadEnv() {
  const envPath = resolve(here, '../../.env');
  const out = {};
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return { ...out, ...process.env };
}

// Same rule as parcel_apn_key() in supabase/migrations/076: uppercase, drop spaces and - . _ /
export function apnKey(raw) {
  return String(raw ?? '').replace(/[\s\-._/]/g, '').toUpperCase();
}

const NAME_RE = /^[A-Za-z][A-Za-z .'-]{0,63}$/;

export function validateInput({ state, county, apns }) {
  if (!NAME_RE.test(state ?? '')) throw new Error('state must be a state name or code, letters only');
  if (!NAME_RE.test(county ?? '')) throw new Error('county must be a county name, letters only');
  if (!Array.isArray(apns) || apns.length === 0) throw new Error('apns must be a non-empty list');
  if (apns.length > 500) throw new Error('at most 500 APNs per call');
}

export async function signInAsAdmin(env) {
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new Error('SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY must be set');
  if (!env.ADMIN_EMAIL || !env.ADMIN_PASSWORD) throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD must be set');

  const res = await fetch(`${url}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD }),
  });
  if (!res.ok) throw new Error(`sign-in failed (HTTP ${res.status})`);
  const session = await res.json();

  // Role check: only an admin profile may use this connector.
  const profile = await fetch(`${url}/rest/v1/profiles?select=role&id=eq.${session.user.id}`, {
    headers: { apikey: key, Authorization: `Bearer ${session.access_token}` },
  });
  const rows = profile.ok ? await profile.json() : [];
  if (rows[0]?.role !== 'admin') throw new Error('signed-in user is not an admin profile; connector refused');

  return { url, key, token: session.access_token };
}

export async function checkOwned(input, env = loadEnv()) {
  validateInput(input);
  const { url, key, token } = await signInAsAdmin(env);

  const keys = [...new Set(input.apns.map(apnKey).filter(Boolean))];
  const inList = keys.map((k) => `"${k.replace(/"/g, '')}"`).join(',');
  const params = new URLSearchParams({
    select: 'id,apn_raw,apn_normalized,state,county',
    state: `ilike.${input.state}`,
    county: `ilike.${input.county}`,
    apn_normalized: `in.(${inList})`,
  });

  const res = await fetch(`${url}/rest/v1/properties?${params}`, {
    headers: { apikey: key, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`lookup failed (HTTP ${res.status})`);
  const rows = await res.json();

  const owned = new Map();
  for (const r of rows) owned.set(r.apn_normalized, r.id);

  const results = input.apns.map((apn) => {
    const k = apnKey(apn);
    return { apn, owned: owned.has(k), property_id: owned.get(k) ?? null };
  });
  return {
    county: input.county,
    state: input.state,
    checked: input.apns.length,
    owned_count: results.filter((r) => r.owned).length,
    results,
  };
}

// Every county we hold, with its parcel count, from get_market_summary() (migration 095). Read-only, signed in as admin.
export async function listCounties(env = loadEnv()) {
  const { url, key, token } = await signInAsAdmin(env);
  const res = await fetch(`${url}/rest/v1/rpc/get_market_summary`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!res.ok) throw new Error(`county list failed (HTTP ${res.status})`);
  const rows = await res.json();
  const counties = rows
    .filter((r) => r.state && r.county)
    .map((r) => ({ state: r.state, county: r.county, parcels: Number(r.record_count) }));
  return { count: counties.length, counties };
}
