// The texter-ready file for Smarter Contact, in the exact layout of the Cherokee sample (Erik, Dec 2026).
// One row per lot. Phone, then Phone 2 to Phone 6, each a usable number of the lot; Smarter Contact splits them on upload.
// If the owner has no first name (LLCs, trusts), the full owner name goes in First Name so it shows in the text.
// Selling Zip (YES/NO) is the last column.

import type { LandRecord } from '@/data/types';
import { formatOwnerParts, splitOwner } from './owner';
import { normalizePhone } from './campaignExport';

export const TEXTER_HEADERS = [
  'First Name',
  'Last Name',
  'Phone',
  'Property Address',
  'APN',
  'Parcel Acres',
  'Parcel City',
  'Parcel State',
  'Parcel Zip',
  'Parcel County',
  'Owner Full Name',
  'Latitude',
  'Longitude',
  'Hyperlink',
  'FEMA Flood Zone',
  'Zoning',
  'TLP Value',
  'Road Frontage',
  'Phone 2',
  'Phone 3',
  'Phone 4',
  'Phone 5',
  'Phone 6',
  'Selling Zip',
] as const;

export const TEXTER_MAX_PHONES = 6;

// The Land Portal fields kept on each property (properties.import_fields), by the name the texter file uses.
// Some files name a field differently, so the first key that has a value is used.
const FIELD_SOURCES: Record<string, string[]> = {
  'Property Address': ['Parcel Full Address'],
  'Parcel Acres': ['Lot Acres', 'Calc Acreage'],
  'Parcel City': ['Parcel City'],
  'Parcel Zip': ['Parcel Zip'],
  'Owner Full Name': ['Owner 1 Full Name', 'Owner Name(s)'],
  Latitude: ['Latitude'],
  Longitude: ['Longitude'],
  Hyperlink: ['Hyperlink'],
  'FEMA Flood Zone': ['FEMA Flood Zone', 'FEMA Flood Coverage'],
  Zoning: ['Zoning'],
  'TLP Value': ['TLP Estimate', 'TLP Value'],
  'Road Frontage': ['Road Frontage'],
};

const LANDLINE = /land/i;

// 'JUBILEIGH LLC' -> 'Jubileigh Llc', as in the example from Erik.
function titleCase(value: string): string {
  return value.toLowerCase().replace(/([a-z])/g, (c) => c.toUpperCase());
}

function text(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function field(fields: Record<string, unknown> | undefined, sources: string[]): string {
  if (!fields) return '';
  for (const key of sources) {
    const value = text(fields[key]);
    if (value) return value;
  }
  return '';
}

/**
 * The numbers to text for one lot, in saved order: usable (not suppressed, not a landline), no repeats, at most six.
 * A verified owner is texted on the primary number only, the same rule as the rest of the export.
 */
export function texterPhones(record: LandRecord, suppressed: ReadonlySet<string>): string[] {
  const list = record.phoneList && record.phoneList.length > 0 ? record.phoneList : record.phone ? [{ number: record.phone, lineType: null }] : [];
  const usable: string[] = [];
  for (const p of list) {
    const phone = normalizePhone(p.number);
    if (!phone || suppressed.has(phone) || LANDLINE.test(p.lineType ?? '') || usable.includes(phone)) continue;
    usable.push(phone);
  }
  if (record.ownerVerification === 'verified') return usable.slice(0, 1);
  return usable.slice(0, TEXTER_MAX_PHONES);
}

/** How many usable numbers a lot has, before the six-number limit (for the validation summary). */
export function usablePhoneCount(record: LandRecord, suppressed: ReadonlySet<string>): number {
  const list = record.phoneList && record.phoneList.length > 0 ? record.phoneList : record.phone ? [{ number: record.phone, lineType: null }] : [];
  const seen = new Set<string>();
  for (const p of list) {
    const phone = normalizePhone(p.number);
    if (!phone || suppressed.has(phone) || LANDLINE.test(p.lineType ?? '')) continue;
    seen.add(phone);
  }
  return record.ownerVerification === 'verified' ? Math.min(seen.size, 1) : seen.size;
}

/**
 * The first and last name used in the greeting. Land Portal's own split first name is used when it is one word that
 * appears in the full name. Otherwise the full name is read in Land Portal's order (LAST FIRST MIDDLE), so a bad split
 * (e.g. "H Hampton" for "Boles H Hampton H") cannot put a wrong first name in the text.
 */
function greetingName(splitFirst: string, splitLast: string, fullName: string, fallbackFirst: string, fallbackLast: string): { first: string; last: string } {
  const words = fullName.trim().split(/\s+/).filter(Boolean);
  const inFullName = (w: string) => words.some((x) => x.replace(/[^A-Za-z]/g, '').toUpperCase() === w.replace(/[^A-Za-z]/g, '').toUpperCase());
  if (splitFirst && !/\s/.test(splitFirst) && inFullName(splitFirst)) {
    return { first: splitFirst, last: splitLast || fallbackLast };
  }
  if (splitFirst && words.length >= 2 && words[1].replace(/[^A-Za-z]/g, '').length > 1) {
    return { first: words[1], last: words[0] };
  }
  return { first: splitFirst || fallbackFirst, last: splitFirst ? splitLast || fallbackLast : fallbackLast };
}

/**
 * One texter row. fields are the lot's Land Portal fields (properties.import_fields); anything missing falls back to the
 * record. sellingZip is YES or NO.
 */
export function texterRow(record: LandRecord, fields: Record<string, unknown> | undefined, phones: readonly string[], sellingZip: 'YES' | 'NO' | ''): string[] {
  // Land Portal's own first and last name are used first, because splitting the owner name can put them the wrong way round.
  const owner = formatOwnerParts(splitOwner(record.ownerName));
  const fullName = field(fields, FIELD_SOURCES['Owner Full Name']) || text(record.ownerName);
  const { first, last } = greetingName(field(fields, ['Owner 1 First Name']), field(fields, ['Owner 1 Last Name']), fullName, text(owner.first), text(owner.last));
  // A blank first name (LLCs, trusts, estates) gets the full owner name, so the text does not go out without a name.
  const firstName = first || titleCase(fullName);
  const lastName = first ? last : '';
  const cell = (header: string, fallback = '') => field(fields, FIELD_SOURCES[header] ?? [header]) || fallback;

  const row: string[] = [
    firstName,
    lastName,
    phones[0] ?? '',
    cell('Property Address'),
    text(record.apn),
    cell('Parcel Acres', String(record.acres ?? '')),
    cell('Parcel City'),
    text(record.state),
    cell('Parcel Zip', text(record.zip)),
    text(record.county),
    fullName,
    cell('Latitude'),
    cell('Longitude'),
    cell('Hyperlink'),
    cell('FEMA Flood Zone'),
    cell('Zoning'),
    cell('TLP Value'),
    cell('Road Frontage'),
    phones[1] ?? '',
    phones[2] ?? '',
    phones[3] ?? '',
    phones[4] ?? '',
    phones[5] ?? '',
    sellingZip,
  ];
  if (row.length !== TEXTER_HEADERS.length) throw new Error('Texter row does not match the header');
  return row;
}
