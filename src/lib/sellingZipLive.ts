// Selling Zip counts for any county, built on demand from Land Portal (spec step 2).
// The rule (Erik): a ZIP is YES when it had 10 or more vacant land sales at $20k+ in the last 365 days.
// Counts come from free filtered searches (no export tokens). Each county is counted once per session.

import { STATE_CODES, countiesFromFips } from './landportalFilters';
import { SELLING_ZIP_MIN_PRICE, SELLING_ZIP_SOLD_DAYS } from './sellingZip';
import { filterProperties, getFilterValues } from './landportal';

export type CountFn = (fips: string, zip: string) => Promise<number>;

const RATE_GAP_MS = 1100; // stays under 60 requests a minute
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The filters for one ZIP: vacant lots, sold in the last 365 days, price at least $20k, in that ZIP. */
export function sellingZipFilters(fips: string, zip: string): Record<string, unknown> {
  return {
    fips: { operator: 'condition', comparison: 'is', value: [fips] },
    vacant: { operator: 'boolean', value: true },
    mls_sold: { operator: 'mls_condition', value: 'sold', days: SELLING_ZIP_SOLD_DAYS },
    mls_price: { operator: 'range', include_nulls: false, value: { min: SELLING_ZIP_MIN_PRICE } },
    situszip5: { operator: 'condition', comparison: 'is', value: zip },
  };
}

/** Counts every ZIP of one county. A ZIP that fails is reported as null, so it is never guessed. */
export async function countSellingZips(zips: readonly string[], count: CountFn, fips: string, gapMs = RATE_GAP_MS): Promise<Record<string, number | null>> {
  const out: Record<string, number | null> = {};
  for (const zip of zips) {
    try {
      out[zip] = await count(fips, zip);
    } catch {
      out[zip] = null;
    }
    await sleep(gapMs);
  }
  return out;
}

const cache = new Map<string, Record<string, number | null>>();
let fipsList: Record<string, Record<string, string>> | null = null;

/** County FIPS by state code and county name, from Land Portal's county list (loaded once). */
export async function findCountyFips(state: string, county: string): Promise<string | null> {
  if (!fipsList) {
    const res = await getFilterValues('fips');
    fipsList = countiesFromFips(res.data.fips);
  }
  const stateName = Object.keys(STATE_CODES).find((name) => STATE_CODES[name] === state.toUpperCase());
  if (!stateName) return null;
  const wanted = county.trim().toLowerCase();
  for (const [fips, name] of Object.entries(fipsList[stateName] ?? {})) {
    if (name.trim().toLowerCase() === wanted) return fips;
  }
  return null;
}

/** Land Portal's ZIP list for a county. */
export async function zipsForCounty(fips: string): Promise<string[]> {
  const res = await getFilterValues('situszip5', fips);
  const list = res.data.situszip5;
  return Array.isArray(list) ? list.map(String) : Object.keys((list as Record<string, unknown>) ?? {});
}

/**
 * Live counts for one county, cached for this session. extraZips are the ZIPs of the lots being exported: a ZIP missing
 * from Land Portal's county list has no sales in the filter, so it is still counted (it will be NO, not blank).
 */
export async function liveSellingZipCounts(fips: string, extraZips: readonly string[] = []): Promise<Record<string, number | null>> {
  const have = cache.get(fips) ?? {};
  const wanted = [...new Set([...(await zipsForCounty(fips)), ...extraZips.map((z) => z.trim()).filter(Boolean)])];
  const missing = wanted.filter((z) => !(z in have));
  if (missing.length === 0) return have;
  const counts = await countSellingZips(missing, async (f, zip) => {
    const res = await filterProperties({ filters: sellingZipFilters(f, zip), countOnly: true });
    return res.data.count;
  }, fips);
  const merged = { ...have, ...counts };
  cache.set(fips, merged);
  return merged;
}

/**
 * The Selling Zip for one lot, from counts that were actually found. Returns '' when the county or ZIP has no counts,
 * so the lot is flagged for review instead of being given NO by default.
 */
export function sellingZipFor(
  lot: { county: string; state: string; zip: string | null | undefined },
  fipsByKey: Record<string, string>,
  snapshot: Record<string, Record<string, number | null>>,
): 'YES' | 'NO' | '' {
  const fips = fipsByKey[`${lot.county.trim()}|${lot.state.trim().toUpperCase()}`];
  const zip = (lot.zip ?? '').trim();
  if (!fips || !zip) return '';
  const counts = snapshot[fips];
  if (!counts || counts[zip] === undefined || counts[zip] === null) return '';
  return (counts[zip] as number) >= 10 ? 'YES' : 'NO';
}

/** Finds and counts every county in a list of lots. Counties Land Portal does not know are left out. */
export async function countyCountsFor(lots: readonly { county: string; state: string; zip?: string | null }[]): Promise<{
  fipsByKey: Record<string, string>;
  snapshot: Record<string, Record<string, number | null>>;
}> {
  const fipsByKey: Record<string, string> = {};
  const snapshot: Record<string, Record<string, number | null>> = {};
  const keys = [...new Set(lots.map((l) => `${l.county.trim()}|${l.state.trim().toUpperCase()}`))];
  for (const key of keys) {
    const [county, state] = key.split('|');
    const fips = await findCountyFips(state, county);
    if (!fips) continue;
    fipsByKey[key] = fips;
    const zips = lots.filter((l) => `${l.county.trim()}|${l.state.trim().toUpperCase()}` === key).map((l) => (l as { zip?: string }).zip ?? "");
    snapshot[fips] = await liveSellingZipCounts(fips, zips);
  }
  return { fipsByKey, snapshot };
}
