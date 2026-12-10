import type { LandRecord, MarketingStatus, OwnerType, PhoneOption } from '@/data/types';
import { followUpDue } from './followUp';

// Row shape returned by the properties query in src/services/nextcrestData.ts.
export interface PropertyRow {
  id: string;
  internal_id: string;
  apn_raw: string | null;
  state: string;
  county: string | null;
  zip_code: string | null;
  acreage: string | number | null;
  owner_name: string | null;
  owner_type: string | null;
  marketing_status: string | null;
  total_contacts: number | null;
  last_contacted_at: string | null;
  first_acquired_at: string | null;
  created_at: string;
  owner_key?: string | null;
  property_owners?: Array<{ phone_numbers: string[] | null }> | null;
  // Phone numbers linked to the property (property_phones -> phone_numbers), e.g. from an import, with their order.
  property_phones?: Array<{ position?: number | null; phone_numbers: { phone_number: string; line_type?: string | null } | null }> | null;
}

// The database stores the marketing stage as one word. The app's screens use a status per contact count.
// Follow-up and re-hit timing (followUp.ts) applies to contacted properties that are not responders, opted out or wrong.
export function toMarketingStatus(
  marketing: string | null,
  totalContacts: number,
  lastContactedAt: string | null = null,
  now: Date = new Date(),
): MarketingStatus {
  const contacts = Math.max(0, totalContacts);
  const contactedStage: MarketingStatus = contacts >= 3 ? 'contacted_3' : contacts === 2 ? 'contacted_2' : 'contacted_1';

  if (marketing === 'opted_out') return 'opted_out';
  if (marketing === 'wrong_number') return 'wrong_number';
  if (marketing === 'follow_up_due') return 'followup_due';
  if (marketing !== 'responded') {
    const due = followUpDue(contacts, lastContactedAt, now);
    if (due) return due;
  }
  if (marketing === 'contacted' || marketing === 'responded') return contacts === 0 ? 'contacted_1' : contactedStage;
  return contacts > 0 ? contactedStage : 'never_marketed';
}

// Business owners are recognised from their name. Anything else is an individual.
export function toOwnerType(ownerType: string | null, ownerName: string | null): OwnerType {
  if (ownerType !== 'Organization') return 'Individual';
  const name = (ownerName ?? '').toUpperCase();
  if (/\bTRUST\b/.test(name)) return 'Trust';
  if (/\bL\.?L\.?C\b/.test(name)) return 'LLC';
  return 'Corporation';
}

// One row from the search_properties() database function (supabase/migrations/007_properties_search.sql).
// It already derives the app status and the first phone number.
export interface PropertySearchRow {
  id: string;
  apn: string;
  owner_name: string | null;
  owner_type: string | null;
  state: string;
  county: string | null;
  zip_code: string | null;
  acres: string | number | null;
  status: MarketingStatus;
  marketing_status: string | null;
  total_contacts: number;
  last_contacted_at: string | null;
  first_acquired_at: string | null;
  created_at: string;
  phone: string | null;
  total_count: number | string;
}

export function toLandRecordFromSearch(row: PropertySearchRow): LandRecord {
  return {
    id: row.id,
    apn: row.apn,
    state: row.state,
    county: row.county ?? '',
    zip: row.zip_code ?? '',
    acres: Number(row.acres ?? 0),
    ownerName: row.owner_name ?? '',
    ownerType: toOwnerType(row.owner_type, row.owner_name),
    phone: row.phone ?? '',
    status: row.status,
    timesContacted: row.total_contacts,
    responded: row.marketing_status === 'responded',
    lastContactedAt: row.last_contacted_at,
    acquiredAt: row.first_acquired_at ?? row.created_at,
    assignedTo: null,
  };
}

// One row from export_properties_page() (supabase/migrations/085_export_properties_keyset.sql).
export interface PropertyExportRow {
  id: string;
  apn: string;
  owner_name: string | null;
  owner_type: string | null;
  property_address: string | null;
  property_city: string | null;
  state: string;
  county: string | null;
  zip_code: string | null;
  mailing_address: string | null;
  mailing_city: string | null;
  mailing_state: string | null;
  mailing_zip: string | null;
  acres: string | number | null;
  status: MarketingStatus;
  marketing_status: string | null;
  total_contacts: number;
  last_contacted_at: string | null;
  first_acquired_at: string | null;
  created_at: string;
  source: string | null;
  phones: string[] | null;
}

// An exported property: the list fields plus the property address, the owner's mailing address (kept apart, never
// mixed), every phone number and the data source.
export interface ExportedProperty extends LandRecord {
  propertyAddress: string;
  propertyCity: string;
  mailingAddress: string;
  mailingCity: string;
  mailingState: string;
  mailingZip: string;
  phones: string[];
  source: string;
}

const clean = (v: string | null | undefined) => (v ?? '').trim();

export function toExportedProperty(row: PropertyExportRow): ExportedProperty {
  const phones = (row.phones ?? []).map((p) => p.trim()).filter(Boolean);
  return {
    id: row.id,
    apn: row.apn,
    state: row.state,
    county: clean(row.county),
    zip: clean(row.zip_code),
    acres: Number(row.acres ?? 0),
    ownerName: clean(row.owner_name),
    ownerType: toOwnerType(row.owner_type, row.owner_name),
    phone: phones[0] ?? '',
    status: row.status,
    timesContacted: row.total_contacts,
    responded: row.marketing_status === 'responded',
    lastContactedAt: row.last_contacted_at,
    acquiredAt: row.first_acquired_at ?? row.created_at,
    assignedTo: null,
    propertyAddress: clean(row.property_address),
    propertyCity: clean(row.property_city),
    mailingAddress: clean(row.mailing_address),
    mailingCity: clean(row.mailing_city),
    mailingState: clean(row.mailing_state),
    mailingZip: clean(row.mailing_zip),
    phones,
    source: clean(row.source),
  };
}

// ownerVerification is the owner's status from the owners table (see ownerVerification.ts). Undefined means unverified.
export function toLandRecord(row: PropertyRow, ownerVerification?: LandRecord['ownerVerification']): LandRecord {
  // Phones linked to the property come first, in their saved order (Land Portal's Phone, then Alt Phone 1-5); owner
  // phone lists are also used. Without the order, "the first phone" was whichever the database returned first.
  const linked = [...(row.property_phones ?? [])]
    .sort((a, b) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER))
    .flatMap((link) => (link.phone_numbers ? [{ number: link.phone_numbers.phone_number, lineType: link.phone_numbers.line_type ?? null }] : []));
  const fromOwners = (row.property_owners ?? []).flatMap((owner) => (owner.phone_numbers ?? []).map((number) => ({ number, lineType: null })));
  const phoneList: PhoneOption[] = [];
  for (const p of [...linked, ...fromOwners]) if (p.number && !phoneList.some((x) => x.number === p.number)) phoneList.push(p);
  const phones = phoneList.map((p) => p.number);
  const totalContacts = row.total_contacts ?? 0;
  return {
    phoneList,
    id: row.id,
    apn: row.apn_raw ?? row.internal_id,
    state: row.state,
    county: row.county ?? '',
    zip: row.zip_code ?? '',
    acres: Number(row.acreage ?? 0),
    ownerName: row.owner_name ?? '',
    ownerType: toOwnerType(row.owner_type, row.owner_name),
    phone: phones[0] ?? '',
    status: toMarketingStatus(row.marketing_status, totalContacts, row.last_contacted_at),
    timesContacted: totalContacts,
    responded: row.marketing_status === 'responded',
    lastContactedAt: row.last_contacted_at,
    acquiredAt: row.first_acquired_at ?? row.created_at,
    assignedTo: null,
    ownerVerification,
  };
}
