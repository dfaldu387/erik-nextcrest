// Owner-change gate for marketing exports. The owner check (tools/owned-parcels-mcp/owner-check.mjs) writes
// owner_check_summary.json: which counties were checked, and every owned parcel whose owner check did not come back
// same_owner. An export is blocked for a county that is not in the summary, and held parcels are left out of the file.

export interface OwnerCheckSummary {
  generated: string;
  checked: Record<string, { land_portal_files: string[]; owned_parcels: number }>;
  held: { state: string; county: string; apn: string; verdict: string }[];
}

const normalizeApn = (apn: string) => String(apn ?? '').replace(/[\s\-._/]/g, '').toUpperCase();

/** Reads the summary file. Throws a readable error when the file is not an owner-check summary. */
export function parseOwnerCheckSummary(json: unknown): OwnerCheckSummary {
  const o = json as Partial<OwnerCheckSummary> | null;
  if (!o || typeof o !== 'object' || typeof o.checked !== 'object' || o.checked === null || !Array.isArray(o.held)) {
    throw new Error('This is not an owner check summary (owner_check_summary.json).');
  }
  return { generated: String(o.generated ?? ''), checked: o.checked, held: o.held };
}

export interface GateResult<T> {
  /** County keys ("AL|Macon") that have no owner check. An export is blocked while this is not empty. */
  unchecked: string[];
  /** Rows that stay in the file. */
  kept: T[];
  /** Rows left out because their owner check did not come back same_owner. */
  held: T[];
}

/** Splits rows into kept and held, and reports counties that have not been owner-checked. */
export function applyOwnerGate<T extends { state: string; county: string; apn: string }>(rows: T[], summary: OwnerCheckSummary): GateResult<T> {
  const counties = [...new Set(rows.map((r) => `${r.state}|${r.county}`))];
  const unchecked = counties.filter((k) => !summary.checked[k]);
  const heldKeys = new Set(summary.held.map((h) => `${h.state}|${h.county}|${normalizeApn(h.apn)}`));
  const kept: T[] = [];
  const held: T[] = [];
  for (const r of rows) {
    (heldKeys.has(`${r.state}|${r.county}|${normalizeApn(r.apn)}`) ? held : kept).push(r);
  }
  return { unchecked, kept, held };
}
