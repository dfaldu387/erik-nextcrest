// Refreshes src/data/sellingZipCounts.json: vacant land sold in the last 365 days at $20k+, counted per ZIP.
// Uses Land Portal filtered searches only (no export tokens). Usage: node scripts/landportal/selling-zip-counts.mjs 48423
// The API key is read from .env (LANDPORT_V2_API_KEY) and is never printed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const env = Object.fromEntries(
  fs.readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/)
    .filter((l) => l.includes('=') && !l.startsWith('#'))
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }),
);
const key = env.LANDPORT_V2_API_KEY;
if (!key) throw new Error('LANDPORT_V2_API_KEY is missing from .env');

const fips = process.argv[2];
if (!/^\d{5}$/.test(fips ?? '')) throw new Error('Pass a 5-digit county FIPS, e.g. 48423');
const API = 'https://api.landportal.com/v2';
const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const zipsRes = await fetch(`${API}/filter-data/filters/situszip5/values?fips=${fips}`, { headers });
const zipValues = (await zipsRes.json())?.data?.values ?? {};
const zips = Object.keys(zipValues);

const counts = {};
for (const zip of zips) {
  const body = {
    fips: [fips],
    filters: [
      { key: 'vacant', operator: 'boolean', value: true },
      { key: 'mls_sold', operator: 'mls_condition', value: 'sold', days: 365 },
      { key: 'mls_price', operator: 'range', include_nulls: false, value: { min: 20000 } },
      { key: 'situszip5', operator: 'condition', comparison: 'is', value: zip },
    ],
  };
  const r = await fetch(`${API}/filter-data?page_size=1`, { method: 'POST', headers, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!j.data) throw new Error(`Count failed for ZIP ${zip}: HTTP ${r.status}`);
  counts[zip] = j.data.count;
  await sleep(1100); // stays under the 60 requests a minute limit
}

const file = path.join(root, 'src', 'data', 'sellingZipCounts.json');
const all = JSON.parse(fs.readFileSync(file, 'utf8'));
all[fips] = counts;
fs.writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`);
console.log(`Wrote ${zips.length} ZIP counts for ${fips} to ${file}`);
