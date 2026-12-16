// Turns a reviewed import into the rows that get saved to the properties table.
// Only rows the review marked as new are saved. Owned parcels and repeats are left as they are, so
// an import never changes a property that already exists.

import type { BatchFile, BatchSummary, ReviewRow } from './importReview';
import { mapRow } from './importMapping';
import { normalizeApn } from './duplicates';
import { extractPhones, type PhoneLink } from './phones';

export interface PropertyInsert {
  internal_id: string;
  source: 'land_portal';
  state: string;
  county: string;
  zip_code: string | null;
  apn_raw: string;
  acreage: number | null;
  owner_name: string | null;
  owner_type: 'Individual' | 'Organization';
  first_acquired_at: string;
  marketing_status: 'never_contacted';
  total_contacts: number;
  import_batch_id: string;
  // Property details from the file (see propertyDetailsFrom). Optional so older callers still type-check.
  address?: string | null;
  city?: string | null;
  mailing_address?: string | null;
  mailing_city?: string | null;
  mailing_state?: string | null;
  mailing_zip?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  land_use?: string | null;
  zoning?: string | null;
  assessed_value?: number | null;
  market_value?: number | null;
  year_built?: number | null;
  import_fields?: Record<string, string>;
}

function numberOrNull(raw: string): number | null {
  const value = Number(raw.replace(/[$,\s]/g, ''));
  return raw.trim() !== '' && Number.isFinite(value) ? value : null;
}

const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * Reads the property details out of the rows of one file. Everything that depends only on the header row (which column
 * holds Latitude, which header names are kept in import_fields) is worked out once here, not once per row. A header is
 * found ignoring case and extra spaces, so "Mail Full Address" and "mail full address" both match; the first match wins.
 */
export function propertyDetailsReader(headers: string[]): (cells: string[]) => Partial<PropertyInsert> {
  const firstIndex = new Map<string, number>();
  const keys = headers.map((header, index) => {
    const key = squash(header);
    const lookup = key.toLowerCase();
    if (!firstIndex.has(lookup)) firstIndex.set(lookup, index);
    return key;
  });
  const at = (name: string) => firstIndex.get(name.toLowerCase()) ?? -1;
  const columns = {
    address: at('Parcel Full Address'),
    city: at('Parcel City'),
    mailAddress: at('Mail Full Address'),
    mailCity: at('Mail City'),
    mailState: at('Mail State'),
    mailZip: at('Mail Zip'),
    latitude: at('Latitude'),
    longitude: at('Longitude'),
    landUse: at('Land Use'),
    zoning: at('Zoning'),
    assessed: at('Total Assessed Value'),
    market: at('Total Market Value'),
    year: at('Year Built'),
  };

  return (cells) => {
    const value = (index: number) => (index >= 0 ? squash(cells[index] ?? '') : '');
    const text = (index: number) => value(index) || null;
    const importFields: Record<string, string> = {};
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      if (!key) continue;
      const cell = squash(cells[index] ?? '');
      if (cell) importFields[key] = cell;
    }
    const year = numberOrNull(value(columns.year));
    return {
      address: text(columns.address),
      city: text(columns.city),
      mailing_address: text(columns.mailAddress),
      mailing_city: text(columns.mailCity),
      mailing_state: text(columns.mailState),
      mailing_zip: text(columns.mailZip),
      latitude: numberOrNull(value(columns.latitude)),
      longitude: numberOrNull(value(columns.longitude)),
      land_use: text(columns.landUse),
      zoning: text(columns.zoning),
      assessed_value: numberOrNull(value(columns.assessed)),
      market_value: numberOrNull(value(columns.market)),
      year_built: year !== null && year > 0 ? Math.round(year) : null,
      import_fields: importFields,
    };
  };
}

/**
 * The property details of one file row: the fields the screens show, plus every non-empty column of the row
 * (import_fields), keyed by the file's own header. The mailing address comes from "Mail Full Address" and friends.
 * For many rows of one file, build propertyDetailsReader(headers) once and call it per row.
 */
export function propertyDetailsFrom(headers: string[], cells: string[]): Partial<PropertyInsert> {
  return propertyDetailsReader(headers)(cells);
}

// Stable identity for a parcel: state, county and normalized APN. Matches the duplicate check.
export function internalIdFor(state: string, county: string, apn: string): string {
  const countyCode = county.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return `${state.trim().toUpperCase()}-${countyCode}-${normalizeApn(apn)}`;
}

function parseAcres(raw: string): number | null {
  const value = Number(raw.replace(/,/g, '').trim());
  return raw.trim() !== '' && Number.isFinite(value) ? value : null;
}

// `reviewed` must come from reviewBatch(files, ...) with the same files, in the same order.
export function buildCommitRows(
  files: BatchFile[],
  reviewed: ReviewRow[],
  purchaseDate: string,
  batchId: string,
): PropertyInsert[] {
  const rows: PropertyInsert[] = [];
  let index = 0;

  for (const file of files) {
    const readDetails = propertyDetailsReader(file.table[0] ?? []);
    for (const cells of file.table.slice(1)) {
      const verdict = reviewed[index];
      index += 1;
      if (!verdict || verdict.status !== 'new' || verdict.withinBatchDuplicate) continue;

      const mapped = mapRow(cells, file.mapping);
      if (!mapped.apn.trim() || !mapped.state.trim() || !mapped.county.trim()) continue;

      const apn = mapped.apn.trim();
      const details = readDetails(cells);
      const importFields = details.import_fields ?? {};
      // Store the full owner name as Land Portal gives it, with co-owners. The separate Owner 1 first/middle/last
      // columns are only a fallback: they are sometimes cut short or out of order, and they drop co-owners.
      const firstName  = (importFields['Owner 1 First Name']  as string | undefined ?? '').trim();
      const middleName = (importFields['Owner 1 Middle Name'] as string | undefined ?? '').trim();
      const lastName   = (importFields['Owner 1 Last Name']   as string | undefined ?? '').trim();
      const builtName  = [firstName, middleName, lastName].filter(Boolean).join(' ');
      const ownerName  = mapped.ownerName.trim() || builtName || null;

      rows.push({
        internal_id: internalIdFor(mapped.state, mapped.county, apn),
        source: 'land_portal',
        state: mapped.state.trim().toUpperCase(),
        county: mapped.county.trim(),
        zip_code: mapped.zip.trim() || null,
        apn_raw: apn,
        acreage: parseAcres(mapped.acres),
        owner_name: ownerName,
        owner_type: verdict.isEntity ? 'Organization' : 'Individual',
        first_acquired_at: purchaseDate,
        marketing_status: 'never_contacted',
        total_contacts: 0,
        import_batch_id: batchId,
        ...details,
      });
    }
  }

  return rows;
}

// Splits rows into batches of at most `size`, so each database request stays small.
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// Counts shown on the save panel and written to the batch record.
export interface SaveCounts {
  total: number;
  newRows: number;
  existing: number;
  duplicate: number;
  invalid: number;
  missingApn: number;
}

const MISSING_APN_REASON = 'Missing APN / parcel ID';

export function countsFrom(summary: BatchSummary, reviewed: ReviewRow[]): SaveCounts {
  const missingApn = reviewed.filter(
    (r) => r.status === 'invalid' && r.reason === MISSING_APN_REASON && !r.withinBatchDuplicate,
  ).length;
  return {
    total: summary.total,
    newRows: summary.new,
    existing: summary.owned,
    duplicate: summary.withinBatchDuplicate,
    invalid: summary.invalid - missingApn,
    missingApn,
  };
}

// Phone numbers for each new property, keyed by its internal ID. Uses the same row order and checks as buildCommitRows.
export function buildCommitPhones(files: BatchFile[], reviewed: ReviewRow[]): Map<string, PhoneLink[]> {
  const out = new Map<string, PhoneLink[]>();
  let index = 0;
  for (const file of files) {
    const headers = file.table[0] ?? [];
    for (const cells of file.table.slice(1)) {
      const verdict = reviewed[index];
      index += 1;
      if (!verdict || verdict.status !== 'new' || verdict.withinBatchDuplicate) continue;

      const mapped = mapRow(cells, file.mapping);
      if (!mapped.apn.trim() || !mapped.state.trim() || !mapped.county.trim()) continue;

      const phones = extractPhones(headers, cells);
      if (phones.length > 0) out.set(internalIdFor(mapped.state, mapped.county, mapped.apn.trim()), phones);
    }
  }
  return out;
}

// Phone numbers for the properties of an import that was interrupted, read back from its saved files. `saved` holds the
// internal IDs of the properties that are in the database for the batch. Uses the same row checks and the same internal
// ID as buildCommitRows, so a number is linked to exactly the property the row created. Rows whose property was not
// saved are left out. The number of rows looked at and of rows matched to a saved property is returned too, so a wrong
// column mapping shows up as "matched 0" instead of silently linking nothing.
export function buildResumePhones(
  files: BatchFile[],
  saved: ReadonlySet<string>,
): { phones: Map<string, PhoneLink[]>; rowsChecked: number; rowsMatched: number } {
  const phones = new Map<string, PhoneLink[]>();
  let rowsChecked = 0;
  let rowsMatched = 0;
  for (const file of files) {
    const headers = file.table[0] ?? [];
    for (const cells of file.table.slice(1)) {
      const mapped = mapRow(cells, file.mapping);
      if (!mapped.apn.trim() || !mapped.state.trim() || !mapped.county.trim()) continue;
      rowsChecked += 1;
      const id = internalIdFor(mapped.state, mapped.county, mapped.apn.trim());
      if (!saved.has(id)) continue;
      rowsMatched += 1;
      const found = extractPhones(headers, cells);
      if (found.length > 0) phones.set(id, found);
    }
  }
  return { phones, rowsChecked, rowsMatched };
}

// Tags typed on the upload: trimmed, blanks and repeats dropped, at most 10.
export function parseTags(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(',')) {
    const tag = part.trim().replace(/\s+/g, ' ');
    if (tag) seen.add(tag);
  }
  return [...seen].slice(0, 10);
}
