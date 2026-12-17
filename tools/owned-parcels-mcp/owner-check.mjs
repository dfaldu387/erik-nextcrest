#!/usr/bin/env node
// Owner-change check for every county that has a Land Portal file.
//
// Usage:  node tools/owned-parcels-mcp/owner-check.mjs ["<folder or file.csv>" ...]
//         (no argument: every CSV under "land portal data/")
//
// For each owned parcel that appears in a Land Portal export, compares the Land Portal owner (Owner 1 Full Name) with the
// owner Nexcrest stores, using the same rule as the connector's check_owned_parcels (src/lib/ownerMatch.ts). Read-only:
// it only issues GET requests with the service key from .env.
//
// Verdicts for owned parcels:
//   same_owner          keep the stored owner
//   owner_changed       the stored owner is no longer the Land Portal owner: skip the old owner, check the new one
//   review              shares a surname or word, or one given name is missing from the stored name: check county GIS
//   no_stored_owner     Nexcrest has no owner name for the parcel
//   no_land_portal_owner  the Land Portal row has no owner name
//
// The console shows counts only. The report with owner names is written to "land portal data/owner_check_<date>.csv"
// (that folder is gitignored, so the report is not pushed).

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apnKey, loadEnv } from './lib.mjs';
import { compareOwners } from '../../src/lib/ownerMatch.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const landPortalDir = join(repo, 'land portal data');

const env = loadEnv();
const base = env.SUPABASE_URL;
const key = env.SUPABASE_SECRET_KEY;
if (!base || !key) throw new Error('SUPABASE_URL and SUPABASE_SECRET_KEY must be set in .env');
const H = { apikey: key, Authorization: `Bearer ${key}` };

// RFC 4180 CSV parser: quoted fields, escaped quotes, commas and newlines inside quotes.
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\r') { /* handled by \n */ }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function listCsvFiles(target) {
  if (statSync(target).isFile()) return extname(target).toLowerCase() === '.csv' ? [target] : [];
  return readdirSync(target).flatMap((name) => listCsvFiles(join(target, name)));
}

async function getJson(path, init = {}) {
  const res = await fetch(`${base}/rest/v1/${path}`, { ...init, headers: { ...H, ...(init.headers ?? {}) } });
  if (!res.ok) throw new Error(`${path.split('?')[0]} failed (HTTP ${res.status})`);
  return res.json();
}

// Every county we hold, from get_market_summary() (the same list the connector's list_counties returns).
const markets = await fetch(`${base}/rest/v1/rpc/get_market_summary`, {
  method: 'POST',
  headers: { ...H, 'Content-Type': 'application/json' },
  body: '{}',
});
if (!markets.ok) throw new Error(`get_market_summary failed (HTTP ${markets.status})`);
const heldCounties = new Set((await markets.json()).map((m) => `${m.state}|${m.county}`));

const inputs = process.argv.slice(2);
const targets = inputs.length ? inputs.map((p) => resolve(p)) : [landPortalDir];
const files = targets.flatMap((t) => (existsSync(t) ? listCsvFiles(t) : []));

// Group the Land Portal rows by county, so each county is looked up once in batches.
const byCounty = new Map();
for (const file of files) {
  const text = readFileSync(file, 'utf8').replace(/^﻿/, '');
  const rows = parseCsv(text).filter((r) => r.length > 1 || (r[0] ?? '') !== '');
  const header = rows[0] ?? [];
  const idx = (name) => header.indexOf(name);
  const iApn = idx('APN');
  const iState = idx('Parcel State');
  const iCounty = idx('Parcel County');
  const iOwner = idx('Owner 1 Full Name') >= 0 ? idx('Owner 1 Full Name') : idx('Owner Name(s)');
  if (iApn < 0 || iState < 0 || iCounty < 0 || iOwner < 0) {
    console.log(`skipped ${relative(repo, file)}: missing APN, Parcel State, Parcel County or owner column`);
    continue;
  }
  for (const r of rows.slice(1)) {
    const apn = r[iApn];
    const state = r[iState];
    const county = r[iCounty];
    if (!apn || !state || !county) continue;
    const k = `${state}|${county}`;
    if (!byCounty.has(k)) byCounty.set(k, []);
    byCounty.get(k).push({ apn, lpOwner: r[iOwner] ?? '', file: basename(file) });
  }
}

const summary = {};
const report = [['State', 'County', 'APN (Land Portal)', 'Verdict', 'Stored owner', 'Land Portal owner', 'Note', 'Land Portal file']];
const countyCoverage = [];
const verdictTotals = {};
// Held parcels for the marketing gate (texter-gate.mjs): every owned parcel whose owner check did not come back same_owner.
const held = [];
const checkedCounties = {};

for (const [k, lpRows] of [...byCounty.entries()].sort()) {
  const [state, county] = k.split('|');
  const counts = {};
  let owned = 0;
  if (!heldCounties.has(k)) {
    countyCoverage.push(`${state} ${county}: not held in Nexcrest (${lpRows.length} Land Portal rows, no owned parcels)`);
    continue;
  }
  const keyList = [...new Set(lpRows.map((r) => apnKey(r.apn)).filter(Boolean))];
  const stored = new Map();
  for (let s = 0; s < keyList.length; s += 200) {
    const chunk = keyList.slice(s, s + 200).map((x) => `"${x.replace(/"/g, '')}"`).join(',');
    const rows = await getJson(
      `properties?select=apn_raw,apn_normalized,owner_name&state=eq.${encodeURIComponent(state)}` +
        `&county=ilike.${encodeURIComponent(county)}&apn_normalized=in.(${chunk})`,
    );
    for (const row of rows) stored.set(row.apn_normalized, row);
  }
  for (const lp of lpRows) {
    const hit = stored.get(apnKey(lp.apn));
    if (!hit) continue; // not owned: a new buy, not an owner change
    owned += 1;
    const cmp = compareOwners(lp.lpOwner, hit.owner_name);
    counts[cmp.verdict] = (counts[cmp.verdict] ?? 0) + 1;
    verdictTotals[cmp.verdict] = (verdictTotals[cmp.verdict] ?? 0) + 1;
    if (cmp.verdict !== 'same_owner' && cmp.verdict !== 'not_owned') {
      report.push([state, county, lp.apn, cmp.verdict, hit.owner_name ?? '', lp.lpOwner, cmp.note, lp.file]);
      held.push({ state, county, apn: apnKey(lp.apn), verdict: cmp.verdict });
    }
  }
  summary[k.replace('|', ' ')] = { land_portal_rows: lpRows.length, owned_parcels: owned, ...counts };
  checkedCounties[`${state}|${county}`] = { land_portal_files: [...new Set(lpRows.map((r) => r.file))].sort(), owned_parcels: owned };
}

const stamp = new Date().toISOString().slice(0, 10);
const reportPath = join(landPortalDir, `owner_check_${stamp}.csv`);
const csvField = (v) => (/[",\r\n]/.test(String(v ?? '')) ? `"${String(v ?? '').replace(/"/g, '""')}"` : String(v ?? ''));
writeFileSync(reportPath, report.map((r) => r.map(csvField).join(',')).join('\r\n') + '\r\n', 'utf8');
// Summary for the marketing gate (texter-gate.mjs). A county missing from "checked" cannot be exported.
writeFileSync(
  join(landPortalDir, 'owner_check_summary.json'),
  JSON.stringify({ generated: new Date().toISOString(), checked: checkedCounties, held }, null, 1),
  'utf8',
);

console.log(JSON.stringify({ files: files.length, counties_checked: Object.keys(summary).length, totals: verdictTotals, counties: summary, not_held: countyCoverage }, null, 2));
console.log(`report: ${relative(repo, reportPath)} (${report.length - 1} rows needing a decision)`);
