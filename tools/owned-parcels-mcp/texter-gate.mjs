#!/usr/bin/env node
// Marketing gate: run before every texter file is uploaded to Smarter Contact.
//
// Usage:  node tools/owned-parcels-mcp/texter-gate.mjs "<texter.csv>" ["<output.csv>"]
//
// 1. Every county in the texter file must have been owner-checked (owner-check.mjs writes
//    "land portal data/owner_check_summary.json"). If any county has not, nothing is written and the script exits 1.
// 2. Rows whose owner check came back owner_changed, review or no_stored_owner are removed. They are listed in the console
//    with counts only; the rows are written to "<texter>_held.csv" so they can be decided on.
// 3. Rows whose First Name is only an initial ("Hi L") are held as well, reason "first name is an initial only".
// 4. Every other row is written unchanged to "<texter>_owner_gated.csv" (default), same header and column order.
//
// Re-run owner-check.mjs on the latest Land Portal pulls before every export; the gate uses the summary as it stands.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apnKey } from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const landPortalDir = resolve(here, '../../land portal data');
const summaryPath = join(landPortalDir, 'owner_check_summary.json');

const [, , inPath, outArg] = process.argv;
if (!inPath) {
  console.error('Usage: node texter-gate.mjs <texter.csv> [output.csv]');
  process.exit(1);
}
if (!existsSync(summaryPath)) {
  console.error('No owner check summary. Run tools/owned-parcels-mcp/owner-check.mjs first. Nothing written.');
  process.exit(1);
}
const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));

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

const csvField = (v) => (/[",\r\n]/.test(String(v ?? '')) ? `"${String(v ?? '').replace(/"/g, '""')}"` : String(v ?? ''));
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

// Step 1: every county in the file must be checked.
const counties = new Set(data.map((r) => `${r[iState]}|${r[iCounty]}`));
const unchecked = [...counties].filter((k) => !summary.checked[k]);
if (unchecked.length) {
  console.error(`Not owner-checked, nothing written: ${unchecked.map((k) => k.replace('|', ' ')).join('; ')}`);
  console.error('Add a Land Portal pull for these counties and run owner-check.mjs again.');
  process.exit(1);
}

const isInitialOnly = (name) => {
  const words = String(name ?? '').trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => w.replace(/[^A-Za-z]/g, '').length <= 1);
};
const iFirst = col('First Name');

// Step 2: remove held parcels.
const held = new Set(summary.held.map((h) => `${h.state}|${h.county}|${h.apn}`));
const kept = [];
const removed = [];
for (const r of data) {
  const key = `${r[iState]}|${r[iCounty]}|${apnKey(r[iApn])}`;
  if (held.has(key)) removed.push([...r, 'owner check: changed, review or no stored owner']);
  else if (isInitialOnly(r[iFirst])) removed.push([...r, 'first name is an initial only']);
  else kept.push(r);
}

const base = basename(inPath, extname(inPath));
const outPath = outArg ?? join(dirname(inPath), `${base}_owner_gated.csv`);
const heldPath = join(dirname(inPath), `${base}_held.csv`);
const toText = (rs, extra = false) => [extra ? [...header, 'Hold Reason'] : header, ...rs].map((r) => r.map(csvField).join(',')).join('\r\n') + '\r\n';
writeFileSync(outPath, toText(kept), 'utf8');
writeFileSync(heldPath, toText(removed, true), 'utf8');

const perCounty = {};
for (const r of removed) {
  const k = `${r[iState]} ${r[iCounty]}`;
  perCounty[k] = (perCounty[k] ?? 0) + 1;
}
console.log(JSON.stringify({
  summary_generated: summary.generated,
  counties_in_file: [...counties].map((k) => ({ county: k.replace('|', ' '), land_portal_files: summary.checked[k].land_portal_files })),
  rows_in: data.length,
  held_removed: removed.length,
  held_by_reason: removed.reduce((o, r) => ((o[r[r.length - 1]] = (o[r[r.length - 1]] ?? 0) + 1), o), {}),
  held_by_county: perCounty,
  rows_written: kept.length,
  output: basename(outPath),
  held_list: basename(heldPath),
}, null, 2));
