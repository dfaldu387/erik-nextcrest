// Skip-trace helpers for Land Portal bulk skip traces (V2 API). Pure functions: no network and no database,
// so the browser and the server sync (server/sync/landportal-skip-traces.ts) share one reading of the output file.
//
// Output file layout (from the V2 docs, GET /v2/skip-traces/{id}): every input row is kept, in order. The input
// columns come after the phone columns. Phone columns are `Phone` and `Alt Phone 1`..`Alt Phone 5` (the label is the
// number itself). `Phone` and `Alt Phone 1` also have `<label> (Line Type)` and DNC columns; each DNC cell holds its
// own flag label (for example "DNC") when the number matched that flag, and is empty otherwise.

import { parseCsv } from './csv.ts';
import { normalizeApn } from './duplicates.ts';
import { ownerKey as buildOwnerKey } from './ownerKey.ts';
import { normalizePhone } from './phones.ts';

// The input column that carries the owner key. New orders send it, so each result matches back to an owner directly.
export const OWNER_KEY_LABEL = 'nc_owner_key';

const DNC_FLAG_COLUMNS = ['DNC', 'DNC Litigator', 'DNC Complainers', 'DNC Federal'];

// Phone columns in priority order. rank 1 is the primary number.
const PHONE_SLOTS: { label: string; rank: number; hasDetails: boolean }[] = [
  { label: 'Phone', rank: 1, hasDetails: true },
  { label: 'Alt Phone 1', rank: 2, hasDetails: true },
  { label: 'Alt Phone 2', rank: 3, hasDetails: false },
  { label: 'Alt Phone 3', rank: 4, hasDetails: false },
  { label: 'Alt Phone 4', rank: 5, hasDetails: false },
  { label: 'Alt Phone 5', rank: 6, hasDetails: false },
];

export interface SkipTracePhone {
  phone: string; // 10 digits
  rank: number; // 1 = Phone, 2..6 = Alt Phone 1..5
  lineType: string | null;
  dncFlags: string[];
}

// What the input columns of a row say about who and what was traced. Older skip traces were ordered without an owner
// key, but their output keeps the original input columns, so these identify the row after the fact.
export interface RowIdentity {
  propertyId: string; // custom_field_2 of an order made in the app (our property id), when present
  apn: string;
  propertyState: string;
  county: string;
  name: string;
  mailAddress: string;
  mailState: string;
  mailZip: string;
}

export interface SkipTraceRow {
  ownerKey: string | null; // the owner key column, when the order sent one
  identity: RowIdentity;
  phones: SkipTracePhone[];
}

export interface OwnerOutcome {
  ownerKey: string;
  propertyId: string | null;
  outcome: 'matched' | 'no_match';
  phones: SkipTracePhone[];
}

export interface SkipTraceSummary {
  owners: OwnerOutcome[];
  rowsWithoutOwnerKey: number;
}

// Header names (lower case, single spaces) that carry each identity field, best first.
const IDENTITY_HEADERS = {
  apn: ['apn', 'parcel apn', 'parcel number'],
  propertyState: ['parcel state', 'property state', 'state'],
  county: ['parcel county', 'property county', 'county'],
  fullName: ['owner 1 full name', 'owner name(s)', 'owner name', 'owner full name', 'full name'],
  firstName: ['first name', 'owner 1 first name'],
  lastName: ['last name', 'owner 1 last name'],
  mailAddress: ['mail full address', 'mailing address', 'mail address'],
  mailState: ['mail state', 'mailing state'],
  mailZip: ['mail zip', 'mailing zip'],
} as const;

function cell(headers: Map<string, number>, cells: string[], label: string): string {
  const index = headers.get(label.toLowerCase());
  return index === undefined ? '' : (cells[index] ?? '').trim();
}

function firstCell(headers: Map<string, number>, cells: string[], labels: readonly string[]): string {
  for (const label of labels) {
    const value = cell(headers, cells, label);
    if (value) return value;
  }
  return '';
}

function identityOf(headers: Map<string, number>, cells: string[]): RowIdentity {
  const first = firstCell(headers, cells, IDENTITY_HEADERS.firstName);
  const last = firstCell(headers, cells, IDENTITY_HEADERS.lastName);
  // Land Portal writes a full name as "LAST FIRST", so a first and last name column are joined the same way.
  const name = firstCell(headers, cells, IDENTITY_HEADERS.fullName) || [last, first].filter(Boolean).join(' ');
  const custom2 = firstCell(headers, cells, ['custom_field_2', 'input custom_field_2']);
  return {
    propertyId: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(custom2) ? custom2 : '',
    apn: firstCell(headers, cells, IDENTITY_HEADERS.apn),
    propertyState: firstCell(headers, cells, IDENTITY_HEADERS.propertyState),
    county: firstCell(headers, cells, IDENTITY_HEADERS.county),
    name,
    mailAddress: firstCell(headers, cells, IDENTITY_HEADERS.mailAddress),
    mailState: firstCell(headers, cells, IDENTITY_HEADERS.mailState),
    mailZip: firstCell(headers, cells, IDENTITY_HEADERS.mailZip),
  };
}

// Orders made in the app send the owner key as custom_field_1. Land Portal copies it into the output file, in a column
// called "Input custom_field_1" (a real output file) or "custom_field_1". An order built by hand may use nc_owner_key.
// An owner key always contains "|", which keeps other uses of custom_field_1 (a row number, for example) from being
// mistaken for one.
function ownerKeyOf(headers: Map<string, number>, cells: string[]): string | null {
  const direct = cell(headers, cells, OWNER_KEY_LABEL);
  if (direct) return direct;
  const custom = firstCell(headers, cells, ['custom_field_1', 'input custom_field_1']);
  return custom.includes('|') ? custom : null;
}

// Reads a skip-trace output CSV. Header labels are matched ignoring case, extra spaces and surrounding spaces.
export function parseSkipTraceCsv(text: string): SkipTraceRow[] {
  const [headerRow = [], ...dataRows] = parseCsv(text.replace(/^﻿/, ''));
  const headers = new Map<string, number>();
  headerRow.forEach((h, i) => {
    const key = h.trim().toLowerCase().replace(/\s+/g, ' ');
    if (key && !headers.has(key)) headers.set(key, i);
  });

  return dataRows
    .filter((cells) => cells.some((c) => c.trim() !== ''))
    .map((cells) => {
      const ownerKey = ownerKeyOf(headers, cells);
      const phones: SkipTracePhone[] = [];
      for (const slot of PHONE_SLOTS) {
        const phone = normalizePhone(cell(headers, cells, slot.label));
        if (!phone) continue;
        const dncFlags = slot.hasDetails
          ? DNC_FLAG_COLUMNS.flatMap((flag) => {
              const value = cell(headers, cells, `${slot.label} (${flag})`);
              return value ? [value] : [];
            })
          : [];
        phones.push({
          phone,
          rank: slot.rank,
          lineType: slot.hasDetails ? cell(headers, cells, `${slot.label} (Line Type)`) || null : null,
          dncFlags,
        });
      }
      return { ownerKey, identity: identityOf(headers, cells), phones };
    });
}

// A property we hold, by state, county and APN. Used to attribute a row to its owner.
export interface ParcelOwner {
  ownerKey: string;
  propertyId: string;
}

// "FL|lafayette|0102": the same parcel written with or without a "County" suffix, dashes or spacing gives the same key.
export function parcelKey(state: string, county: string, apn: string): string {
  const place = county.trim().toLowerCase().replace(/\s+county$/, '');
  return `${state.trim().toUpperCase()}|${place}|${normalizeApn(apn)}`;
}

export type ResolvedVia = 'column' | 'parcel' | 'name_address';

export interface ResolvedRow {
  ownerKey: string | null;
  propertyId: string | null;
  via: ResolvedVia | null;
  phones: SkipTracePhone[];
}

export interface ResolveSummary {
  rows: ResolvedRow[];
  byColumn: number;
  byParcel: number;
  byNameAddress: number;
  unresolved: number;
}

// Attributes each row to an owner key, in order of trust: the owner key column; the parcel (state, county, APN) when it
// is one of ours, which gives the owner we hold for it; and last the owner name plus mailing address, built the same way
// the database builds owner keys. A parcel that is ambiguous (maps to null) is not used.
export function resolveRows(rows: SkipTraceRow[], parcels: ReadonlyMap<string, ParcelOwner | null>): ResolveSummary {
  const out: ResolvedRow[] = [];
  let byColumn = 0;
  let byParcel = 0;
  let byNameAddress = 0;
  let unresolved = 0;
  for (const row of rows) {
    let ownerKey: string | null = null;
    let propertyId: string | null = null;
    let via: ResolvedVia | null = null;
    const id = row.identity;
    const parcel = id.apn && id.propertyState && id.county ? (parcels.get(parcelKey(id.propertyState, id.county, id.apn)) ?? null) : null;
    if (row.ownerKey) {
      ownerKey = row.ownerKey;
      via = 'column';
      propertyId = parcel?.propertyId ?? (id.propertyId || null);
    } else if (parcel) {
      ownerKey = parcel.ownerKey;
      propertyId = parcel.propertyId;
      via = 'parcel';
    } else {
      ownerKey = buildOwnerKey({ name: id.name, address: id.mailAddress, state: id.mailState, zip: id.mailZip });
      if (ownerKey) via = 'name_address';
    }
    if (via === 'column') byColumn += 1;
    else if (via === 'parcel') byParcel += 1;
    else if (via === 'name_address') byNameAddress += 1;
    else unresolved += 1;
    out.push({ ownerKey, propertyId, via, phones: row.phones });
  }
  return { rows: out, byColumn, byParcel, byNameAddress, unresolved };
}

// Combines the rows for each owner. An owner is matched when at least one phone was found on any of its rows.
// Rows without an owner key are counted, not guessed at.
export function summariseOwners(rows: Pick<ResolvedRow, 'ownerKey' | 'propertyId' | 'phones'>[]): SkipTraceSummary {
  const byOwner = new Map<string, { propertyId: string | null; phones: Map<string, SkipTracePhone> }>();
  let rowsWithoutOwnerKey = 0;
  for (const row of rows) {
    if (!row.ownerKey) {
      rowsWithoutOwnerKey += 1;
      continue;
    }
    const entry = byOwner.get(row.ownerKey) ?? { propertyId: row.propertyId, phones: new Map<string, SkipTracePhone>() };
    if (!entry.propertyId && row.propertyId) entry.propertyId = row.propertyId;
    for (const p of row.phones) {
      if (!entry.phones.has(p.phone)) entry.phones.set(p.phone, p);
    }
    byOwner.set(row.ownerKey, entry);
  }
  const owners: OwnerOutcome[] = [...byOwner].map(([ownerKey, entry]) => {
    const list = [...entry.phones.values()].sort((a, b) => a.rank - b.rank);
    return { ownerKey, propertyId: entry.propertyId, outcome: list.length > 0 ? 'matched' : 'no_match', phones: list };
  });
  return { owners, rowsWithoutOwnerKey };
}

// The owner keys that still need a skip trace: unique, non-empty, and not already traced.
export function ownersNotYetTraced(ownerKeys: string[], alreadyTraced: ReadonlySet<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of ownerKeys) {
    const trimmed = key.trim();
    if (!trimmed || seen.has(trimmed) || alreadyTraced.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}
