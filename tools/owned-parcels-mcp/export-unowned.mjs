#!/usr/bin/env node
// Removes parcels we already own from a Land Portal export and writes the rest to a new CSV.
//
// Usage:  node tools/owned-parcels-mcp/export-unowned.mjs "<land portal export.csv>" ["<output.csv>"]
//
// Reads the APN, Parcel State and Parcel County columns (the Land Portal export layout), checks every county's APNs
// with the same owned lookup the connector uses (read-only, signed in as the admin profile), and writes every row that
// is NOT owned. All other columns and the header are kept as they are. The console shows counts only, never owner data.
// The output defaults to the same folder as the input, with the suffix "_not_owned.csv". "land portal data/" is
// gitignored, so the output is not pushed.

import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { checkOwned } from './lib.mjs';

const [, , inPath, outArg] = process.argv;
if (!inPath) {
  console.error('Usage: node export-unowned.mjs <input.csv> [output.csv]');
  process.exit(1);
}
const outPath = outArg ?? join(dirname(inPath), `${basename(inPath, extname(inPath))}_not_owned.csv`);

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
    else if (c === '\r') { /* skip, handled by \n */ }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const csvField = (v) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

const text = readFileSync(inPath, 'utf8').replace(/^﻿/, '');
const rows = parseCsv(text).filter((r) => r.length > 1 || (r[0] ?? '') !== '');
const header = rows[0];
const col = (name) => {
  const i = header.indexOf(name);
  if (i < 0) throw new Error(`column "${name}" not found in ${basename(inPath)}`);
  return i;
};
const iApn = col('APN');
const iState = col('Parcel State');
const iCounty = col('Parcel County');

const data = rows.slice(1);
// Group row numbers by county so each county is checked once, in batches of 500 APNs.
const byCounty = new Map();
data.forEach((r, idx) => {
  const key = `${r[iState]}|${r[iCounty]}`;
  if (!byCounty.has(key)) byCounty.set(key, []);
  byCounty.get(key).push(idx);
});

const ownedRows = new Set();
let checked = 0;
for (const [key, idxs] of byCounty) {
  const [state, county] = key.split('|');
  if (!state || !county) {
    console.log(`skipped ${idxs.length} rows with no state or county`);
    continue;
  }
  for (let s = 0; s < idxs.length; s += 500) {
    const batch = idxs.slice(s, s + 500);
    const apns = batch.map((idx) => data[idx][iApn]).filter(Boolean);
    const result = await checkOwned({ state, county, apns });
    checked += apns.length;
    const ownedApns = new Set(result.results.filter((x) => x.owned).map((x) => x.apn));
    batch.forEach((idx) => { if (ownedApns.has(data[idx][iApn])) ownedRows.add(idx); });
  }
  console.log(`${state} ${county}: ${idxs.length} rows checked`);
}

const kept = data.filter((_, idx) => !ownedRows.has(idx));
const out = [header, ...kept].map((r) => r.map(csvField).join(',')).join('\r\n') + '\r\n';
writeFileSync(outPath, out, 'utf8');

console.log(JSON.stringify({
  input_rows: data.length,
  apns_checked: checked,
  owned_removed: ownedRows.size,
  rows_written: kept.length,
  output: basename(outPath),
}, null, 2));
