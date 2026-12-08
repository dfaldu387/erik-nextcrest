// The file sent to a skip-trace provider (Direct Skip, Land Portal, ...) to re-skip owners with wrong or outdated numbers.
//
// One row per owner: a skip trace is per owner, so sending each of an owner's parcels would pay for the same person
// several times. The nc_owner_key column comes back in the provider's result file and lets the Skip Trace import match
// every returned number to exactly this owner (see OWNER_KEY_LABEL in skipTrace.ts). Rows without an owner key (no
// mailing address on file) are kept one per parcel; the import then matches them by APN, state and county.

import type { RefreshRecord } from '@/services/nextcrestData';
import { OWNER_KEY_LABEL } from './skipTrace';

export const RESKIP_HEADERS = [
  OWNER_KEY_LABEL,
  'Owner Name',
  'Mailing Address',
  'Mailing City',
  'Mailing State',
  'Mailing Zip',
  'Property Address',
  'Property City',
  'Property State',
  'Property Zip',
  'County',
  'APN',
  'Parcels',
  'Last Skip Traced',
  'Last Skip Provider',
  'Wrong Numbers',
  // The numbers marked wrong for this owner. Named "Wrong Phone", not "Phone", so the skip-trace importer rejects this
  // file: its rows are not results and must not be added back as phone numbers.
  'Wrong Phone',
] as const;

export interface ReskipFile {
  headers: string[];
  rows: string[][];
  owners: number;
  parcels: number;
}

const day = (iso: string | null) => (iso ? iso.slice(0, 10) : '');

// wrongPhones: property id -> the numbers marked wrong on that property (see getWrongPhonesByProperty).
export function buildReskipFile(records: RefreshRecord[], wrongPhones: ReadonlyMap<string, string[]> = new Map()): ReskipFile {
  const groups = new Map<string, RefreshRecord[]>();
  for (const r of records) {
    const key = r.ownerKey ? `k:${r.ownerKey}` : `p:${r.id}`;
    const list = groups.get(key);
    if (list) list.push(r);
    else groups.set(key, [r]);
  }
  const rows: string[][] = [];
  for (const list of groups.values()) {
    const first = list[0];
    const latest = list.reduce<RefreshRecord>((a, b) => ((b.lastSkipTracedAt ?? '') > (a.lastSkipTracedAt ?? '') ? b : a), first);
    rows.push([
      first.ownerKey ?? '',
      first.ownerName,
      first.mailingAddress,
      first.mailingCity,
      first.mailingState,
      first.mailingZip,
      first.propertyAddress,
      first.propertyCity,
      first.state,
      first.zip,
      first.county,
      first.apn,
      String(list.length),
      day(latest.lastSkipTracedAt),
      latest.lastSkipTraceProvider ?? '',
      String(Math.max(...list.map((r) => r.wrongNumberCount))),
      // Every wrong number across this owner's parcels, once each.
      [...new Set(list.flatMap((r) => wrongPhones.get(r.id) ?? []))].join('; '),
    ]);
  }
  return { headers: [...RESKIP_HEADERS], rows, owners: rows.length, parcels: records.length };
}
