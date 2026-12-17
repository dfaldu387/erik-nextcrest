#!/usr/bin/env node
// Cut-off name check for owned parcels. Read-only.
// For each owned parcel that appears in a Land Portal export, lists Land Portal owner words that are missing from the
// owner name Nexcrest stores (a name that was cut short on import). Writes "land portal data/cutoff_names_<date>.csv"
// (gitignored). The console shows counts per county only.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apnKey, loadEnv } from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const landPortalDir = join(repo, 'land portal data');
const env = loadEnv();
const base = env.SUPABASE_URL;
const key = env.SUPABASE_SECRET_KEY;
const H = { apikey: key, Authorization: `Bearer ${key}` };
const SUFFIX = new Set(['JR', 'SR', 'II', 'III', 'IV', 'ET', 'AL', 'ETAL', 'AND', 'THE', 'OF']);

function parseCsv(text) {
  const rows = []; let row = []; let field = ''; let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === '"' && text[i + 1] === '"') { field += '"'; i++; } else if (c === '"') quoted = false; else field += c; }
    else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\r') { /* skip */ }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}
const listCsv = (t) => (statSync(t).isFile() ? (extname(t).toLowerCase() === '.csv' ? [t] : []) : readdirSync(t).flatMap((n) => listCsv(join(t, n))));
const words = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').split(' ').filter((w) => w && !SUFFIX.has(w));

const markets = await (await fetch(`${base}/rest/v1/rpc/get_market_summary`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: '{}' })).json();
const held = new Set(markets.map((m) => `${m.state}|${m.county}`));
const byCounty = new Map();
for (const file of listCsv(landPortalDir)) {
  const rows = parseCsv(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const header = rows[0] ?? [];
  const i = (n) => header.indexOf(n);
  const iApn = i('APN'), iSt = i('Parcel State'), iCo = i('Parcel County');
  const iOwner = i('Owner 1 Full Name') >= 0 ? i('Owner 1 Full Name') : i('Owner Name(s)');
  if (iApn < 0 || iSt < 0 || iCo < 0 || iOwner < 0) continue;
  for (const r of rows.slice(1)) {
    if (!r[iApn] || !r[iSt] || !r[iCo]) continue;
    const k = `${r[iSt]}|${r[iCo]}`;
    if (!byCounty.has(k)) byCounty.set(k, []);
    byCounty.get(k).push({ apn: r[iApn], lp: r[iOwner] ?? '', file: basename(file) });
  }
}
const report = [['State', 'County', 'APN', 'Stored owner', 'Land Portal owner', 'Words missing from stored name', 'Land Portal file']];
const counts = {}; let total = 0;
for (const [k, list] of [...byCounty].sort()) {
  if (!held.has(k)) continue;
  const [state, county] = k.split('|');
  const keys = [...new Set(list.map((x) => apnKey(x.apn)))];
  const stored = new Map();
  for (let s = 0; s < keys.length; s += 200) {
    const chunk = keys.slice(s, s + 200).map((x) => `"${x}"`).join(',');
    const rows = await (await fetch(`${base}/rest/v1/properties?select=apn_normalized,owner_name&state=eq.${encodeURIComponent(state)}&county=ilike.${encodeURIComponent(county)}&apn_normalized=in.(${chunk})`, { headers: H })).json();
    for (const row of rows) stored.set(row.apn_normalized, row.owner_name ?? '');
  }
  for (const x of list) {
    const s = stored.get(apnKey(x.apn));
    if (s === undefined) continue;
    const have = new Set(words(s));
    const missing = [...new Set(words(x.lp).filter((w) => w.length > 1 && !have.has(w)))];
    if (missing.length === 0) continue;
    counts[k.replace('|', ' ')] = (counts[k.replace('|', ' ')] ?? 0) + 1;
    total += 1;
    report.push([state, county, x.apn, s, x.lp, missing.join(' '), x.file]);
  }
}
const esc = (v) => (/[",\r\n]/.test(String(v ?? '')) ? `"${String(v ?? '').replace(/"/g, '""')}"` : String(v ?? ''));
const out = join(landPortalDir, `cutoff_names_${new Date().toISOString().slice(0, 10)}.csv`);
writeFileSync(out, report.map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n', 'utf8');
console.log(JSON.stringify({ parcels_with_cut_off_names: total, counties: Object.keys(counts).length, by_county: counts }, null, 1));
console.log(`report: ${relative(repo, out)}`);
