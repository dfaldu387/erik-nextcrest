import type { LandRecord } from '@/data/types';
import { classifyCandidate, matchKey } from './duplicates';
import type { DuplicateCheckRow } from './duplicates';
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

/** The owner key of one file row (owner name, mailing address, state and ZIP), or null when it cannot be built. */
export function ownerKeyForRow(file: BatchFile, cells: string[]): string | null {
  const headers = file.table[0] ?? [];
  const at = (index: number) => (index >= 0 ? (cells[index] ?? '') : '');
  const mapped = mapRow(cells, file.mapping);
  return ownerKey({
    name: mapped.ownerName,
    address: at(headerIndex(headers, MAIL_HEADERS.address)),
    state: at(headerIndex(headers, MAIL_HEADERS.state)),
    zip: at(headerIndex(headers, MAIL_HEADERS.zip)),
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
// A new parcel whose owner and mailing address match a different owned parcel is flagged for review, not saved.
export function reviewBatch(files: BatchFile[], owned: Map<string, LandRecord>, ownerMatches: OwnerMatches = new Map()): ReviewRow[] {
  const firstSeen = new Map<string, string>();
  const rows: ReviewRow[] = [];

  for (const file of files) {
    for (const cells of file.table.slice(1)) {
      const mapped = mapRow(cells, file.mapping);
      let result = classifyCandidate({ apn: mapped.apn, state: mapped.state, county: mapped.county }, owned);

      if (result.status === 'new') {
        const key = ownerKeyForRow(file, cells);
        const hit = key ? ownerMatches.get(key) : undefined;
        if (hit) {
          const sameParcel = matchKey(hit.state, hit.county, hit.apn) === matchKey(mapped.state, mapped.county, mapped.apn);
          result = sameParcel
            ? { ...result, status: 'owned', reason: 'Already in your database' }
            : {
                ...result,
                status: 'review',
                reason: `Same owner and mailing address as parcel ${hit.apn} (${hit.county}, ${hit.state}). Check before adding.`,
              };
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
      });
    }
  }

  return rows;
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
