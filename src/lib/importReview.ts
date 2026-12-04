import { classifyCandidate, matchKey } from './duplicates';
import type { DuplicateCheckRow, OwnedIndex } from './duplicates';
import { mapRow } from './importMapping';
import type { Mapping } from './importMapping';
import { splitOwner } from './owner';
import { ownerKey } from './ownerKey';

export interface BatchFile {
  name: string;
  table: string[][];
  mapping: Mapping;
}

export interface ReviewRow extends DuplicateCheckRow {
  source: string;
  fips: string;
  ownerName: string;
  isEntity: boolean;
  withinBatchDuplicate: boolean;
  firstSeenIn: string | null;
  fipsMissing: boolean;
  /** A different parcel the same owner (name + mailing address) already has in the database. Informational only. */
  sameOwnerParcel?: OwnerMatch;
}

// A stored property that has the same owner name and mailing address (its owner key), found in the database.
export interface OwnerMatch {
  apn: string;
  state: string;
  county: string;
}
export type OwnerMatches = Map<string, OwnerMatch>;

// The mailing address columns of a Land Portal export. Header names are matched ignoring case and spacing.
const MAIL_HEADERS = { address: 'mail full address', state: 'mail state', zip: 'mail zip' } as const;

function headerIndex(headers: string[], name: string): number {
  return headers.findIndex((h) => h.replace(/\s+/g, ' ').trim().toLowerCase() === name);
}

// Which columns hold the mailing address, state and ZIP. They depend only on the header row, so they are found once per
// table and kept, not searched again for every row.
const mailColumns = new WeakMap<string[][], { address: number; state: number; zip: number }>();

function mailColumnsOf(file: BatchFile): { address: number; state: number; zip: number } {
  let found = mailColumns.get(file.table);
  if (!found) {
    const headers = file.table[0] ?? [];
    found = {
      address: headerIndex(headers, MAIL_HEADERS.address),
      state: headerIndex(headers, MAIL_HEADERS.state),
      zip: headerIndex(headers, MAIL_HEADERS.zip),
    };
    mailColumns.set(file.table, found);
  }
  return found;
}

/** The owner key of one file row (owner name, mailing address, state and ZIP), or null when it cannot be built. */
export function ownerKeyForRow(file: BatchFile, cells: string[]): string | null {
  const columns = mailColumnsOf(file);
  const at = (index: number) => (index >= 0 ? (cells[index] ?? '') : '');
  const mapped = mapRow(cells, file.mapping);
  return ownerKey({
    name: mapped.ownerName,
    address: at(columns.address),
    state: at(columns.state),
    zip: at(columns.zip),
  });
}

/** Every owner key in the batch, so the database can be asked about them once. */
export function batchOwnerKeys(files: BatchFile[]): string[] {
  const keys = new Set<string>();
  for (const file of files) {
    for (const cells of file.table.slice(1)) {
      const key = ownerKeyForRow(file, cells);
      if (key) keys.add(key);
    }
  }
  return [...keys];
}

// Checks every row against the database, then against the rows already seen in this batch.
// The first occurrence of a parcel is kept as new. Later occurrences in any file are flagged,
// so a parcel listed in two files is never counted twice.
// A new parcel whose owner and mailing address match a DIFFERENT owned parcel is still a new parcel (an owner often has
// several) and is saved; the other parcel is noted. It used to be set aside "for review" and was never saved - about 380
// purchased parcels were lost that way (validated against the Land Portal files, Dec 2026).
export function reviewBatch(files: BatchFile[], owned: OwnedIndex, ownerMatches: OwnerMatches = new Map()): ReviewRow[] {
  const firstSeen = new Map<string, string>();
  const rows: ReviewRow[] = [];

  for (const file of files) {
    for (const cells of file.table.slice(1)) {
      const mapped = mapRow(cells, file.mapping);
      let result = classifyCandidate({ apn: mapped.apn, state: mapped.state, county: mapped.county }, owned);
      let sameOwnerParcel: OwnerMatch | undefined;

      if (result.status === 'new') {
        const key = ownerKeyForRow(file, cells);
        const hit = key ? ownerMatches.get(key) : undefined;
        if (hit) {
          const sameParcel = matchKey(hit.state, hit.county, hit.apn) === matchKey(mapped.state, mapped.county, mapped.apn);
          if (sameParcel) {
            result = { ...result, status: 'owned', reason: 'Already in your database' };
          } else {
            sameOwnerParcel = hit;
            result = { ...result, reason: `Not in your database. The same owner also has parcel ${hit.apn} (${hit.county}, ${hit.state}).` };
          }
        }
      }

      let withinBatchDuplicate = false;
      let firstSeenIn: string | null = null;
      if (result.status === 'new' && mapped.apn && mapped.state && mapped.county) {
        const key = matchKey(mapped.state, mapped.county, mapped.apn);
        const prior = firstSeen.get(key);
        if (prior) {
          withinBatchDuplicate = true;
          firstSeenIn = prior;
        } else {
          firstSeen.set(key, file.name);
        }
      }

      const owner = mapped.ownerName ? splitOwner(mapped.ownerName) : null;
      rows.push({
        ...result,
        source: file.name,
        fips: mapped.fips,
        ownerName: mapped.ownerName,
        isEntity: owner?.isEntity ?? false,
        withinBatchDuplicate,
        firstSeenIn,
        fipsMissing: mapped.fips === '',
        ...(sameOwnerParcel ? { sameOwnerParcel } : {}),
      });
    }
  }

  return rows;
}

// A review row tied back to the line it came from, so it can be found in the original file.
export interface ReviewedLine {
  source: string;
  /** Line number in the file as a spreadsheet shows it: the header is line 1, the first data row is line 2. */
  line: number;
  cells: string[];
  headers: string[];
  row: ReviewRow;
}

/**
 * The rows with the given status (default "review"), each with its file, line number and original cells.
 * `reviewed` must come from reviewBatch(files, ...) with the same files, in the same order.
 */
export function linesWithStatus(files: BatchFile[], reviewed: ReviewRow[], status: ReviewRow["status"] = "review"): ReviewedLine[] {
  const out: ReviewedLine[] = [];
  let index = 0;
  for (const file of files) {
    const headers = file.table[0] ?? [];
    const rows = file.table.slice(1);
    for (let i = 0; i < rows.length; i += 1) {
      const row = reviewed[index];
      index += 1;
      if (row && row.status === status) out.push({ source: file.name, line: i + 2, cells: rows[i], headers, row });
    }
  }
  return out;
}

export interface BatchSummary {
  total: number;
  new: number;
  owned: number;
  withinBatchDuplicate: number;
  invalid: number;
  review: number;
  entities: number;
  fipsMissing: number;
}

export function summarizeBatch(rows: ReviewRow[]): BatchSummary {
  const summary: BatchSummary = {
    total: rows.length,
    new: 0,
    owned: 0,
    withinBatchDuplicate: 0,
    invalid: 0,
    review: 0,
    entities: 0,
    fipsMissing: 0,
  };
  for (const row of rows) {
    if (row.withinBatchDuplicate) summary.withinBatchDuplicate += 1;
    else if (row.status === 'new') summary.new += 1;
    else if (row.status === 'owned') summary.owned += 1;
    else if (row.status === 'invalid') summary.invalid += 1;
    else summary.review += 1;
    if (row.isEntity) summary.entities += 1;
    if (row.fipsMissing) summary.fipsMissing += 1;
  }
  return summary;
}
