import sellingZipCounts from '@/data/sellingZipCounts.json';

// Selling Zip: YES when a ZIP had at least this many vacant land sales in the last 12 months at or above the price floor.
// Comper rule from Erik (Dec 2026): YES zips get normal offers, NO zips get 10-15% lower offers or a pass.
export const SELLING_ZIP_MIN_SALES = 10;
export const SELLING_ZIP_MIN_PRICE = 20000;
export const SELLING_ZIP_SOLD_DAYS = 365;

export type SellingZipFlag = 'YES' | 'NO';

/** Pure rule: YES when the ZIP's count of qualifying sales reaches the minimum. */
export function sellingZipFlag(salesCount: number | null | undefined): SellingZipFlag {
  return typeof salesCount === 'number' && salesCount >= SELLING_ZIP_MIN_SALES ? 'YES' : 'NO';
}

/**
 * Counts from Land Portal, keyed by county FIPS then ZIP. Produced by scripts/landportal/selling-zip-counts.mjs
 * (free filtered searches, no export tokens). A ZIP missing from the snapshot is NO.
 */
export const SELLING_ZIP_SNAPSHOT: Record<string, Record<string, number>> = sellingZipCounts as Record<string, Record<string, number>>;

// Counties that have a snapshot, keyed by "County|ST" as the records carry them.
export const SNAPSHOT_COUNTY_FIPS: Record<string, string> = {
  'Smith|TX': '48423',
  'Cherokee|AL': '01055',
};

/** The flag for one record's ZIP inside its county, using the snapshot. Unknown county or ZIP is NO. */
export function sellingZipForRecord(
  county: string,
  state: string,
  zip: string | null | undefined,
  snapshot = SELLING_ZIP_SNAPSHOT,
  fipsByKey: Record<string, string> = SNAPSHOT_COUNTY_FIPS,
): SellingZipFlag {
  const fips = fipsByKey[`${county.trim()}|${state.trim().toUpperCase()}`];
  if (!fips || !zip) return 'NO';
  return sellingZipFlag(snapshot[fips]?.[zip.trim()]);
}

/**
 * The texter-ready file name, e.g. "TX Smith 12-26 10YR 0.25AC". The "/" in the requested "12/26" is written as "-"
 * because a file name cannot contain a slash.
 */
export function texterFileName(input: { state: string; county: string; date: Date; acres: number }): string {
  const mm = String(input.date.getMonth() + 1).padStart(2, '0');
  const yy = String(input.date.getFullYear() % 100).padStart(2, '0');
  const acres = Number.isInteger(input.acres) ? String(input.acres) : String(Number(input.acres.toFixed(2)));
  const county = input.county.replace(/\s+county$/i, '').replace(/[\\/:*?"<>|]/g, '').trim();
  return `${input.state.trim().toUpperCase()} ${county} ${mm}-${yy} 10YR ${acres}AC`;
}
