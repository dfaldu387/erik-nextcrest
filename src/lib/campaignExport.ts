import type { LandRecord } from '@/data/types';
import { formatOwnerParts, splitOwner } from './owner';

export const EXCLUSION_REASONS = [
  'Opted out',
  'Phone opted out (SmarterContact or suppression list)',
  'Wrong number',
  'Responder (handled manually)',
  'Missing phone',
  'Only landline numbers',
  'Duplicate phone',
] as const;

export type ExclusionReason = (typeof EXCLUSION_REASONS)[number];

export interface ExportPlan {
  total: number;
  included: LandRecord[];
  excluded: Record<ExclusionReason, number>;
}

// Returns 10 digits, or '' when the number cannot be used for texting.
export function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) return digits.slice(1);
  return digits.length === 10 ? digits : '';
}

const isLandline = (lineType: string | null) => /land/i.test(lineType ?? '');
// Mobile first, then VoIP or an unknown line type. Landlines cannot receive texts and are never picked.
const lineRank = (lineType: string | null) => (/mobile|wireless|cell/i.test(lineType ?? '') ? 0 : 1);

/**
 * The number to text for one property: its first usable phone in saved order (Land Portal's Phone, then Alt Phone 1-5),
 * skipping numbers that are suppressed (opted out, wrong number, Do Not Call) or already used for another record of this
 * export, preferring mobile numbers and never a landline. `why` says why no number was found.
 */
export function bestPhone(
  record: LandRecord,
  suppressedPhones: ReadonlySet<string>,
  usedPhones: ReadonlySet<string> = new Set(),
): { phone: string } | { phone: null; why: 'missing' | 'suppressed' | 'landline' | 'duplicate' } {
  const list = record.phoneList && record.phoneList.length > 0 ? record.phoneList : record.phone ? [{ number: record.phone, lineType: null }] : [];
  const candidates = list.map((p, order) => ({ phone: normalizePhone(p.number), lineType: p.lineType, order })).filter((p) => p.phone);
  if (candidates.length === 0) return { phone: null, why: 'missing' };
  const allowed = candidates.filter((p) => !suppressedPhones.has(p.phone));
  if (allowed.length === 0) return { phone: null, why: 'suppressed' };
  const textable = allowed.filter((p) => !isLandline(p.lineType));
  if (textable.length === 0) return { phone: null, why: 'landline' };
  const fresh = textable.filter((p) => !usedPhones.has(p.phone));
  if (fresh.length === 0) return { phone: null, why: 'duplicate' };
  fresh.sort((a, b) => lineRank(a.lineType) - lineRank(b.lineType) || a.order - b.order);
  return { phone: fresh[0].phone };
}

// Suppression is applied here, once, for every export. Nothing is dropped silently:
// each exclusion is counted under a reason the caller can display.
// suppressedPhones holds 10-digit numbers that must not be texted: opted out in SmarterContact, or on the suppression
// list (opt-outs, wrong numbers, Do Not Call). Each record is texted on its best usable number (bestPhone): a record is
// only left out when none of its numbers can be used, not because its FIRST number cannot.
// The included records carry the chosen number in `phone`.
export function planCampaignExport(records: LandRecord[], suppressedPhones: ReadonlySet<string> = new Set()): ExportPlan {
  const excluded = Object.fromEntries(EXCLUSION_REASONS.map((reason) => [reason, 0])) as Record<ExclusionReason, number>;
  const seenPhones = new Set<string>();
  const included: LandRecord[] = [];

  for (const record of records) {
    if (record.status === 'opted_out') {
      excluded['Opted out'] += 1;
      continue;
    }
    if (record.status === 'wrong_number') {
      excluded['Wrong number'] += 1;
      continue;
    }
    if (record.responded) {
      excluded['Responder (handled manually)'] += 1;
      continue;
    }
    const pick = bestPhone(record, suppressedPhones, seenPhones);
    if (pick.phone === null) {
      if (pick.why === 'missing') excluded['Missing phone'] += 1;
      else if (pick.why === 'suppressed') excluded['Phone opted out (SmarterContact or suppression list)'] += 1;
      else if (pick.why === 'landline') excluded['Only landline numbers'] += 1;
      else excluded['Duplicate phone'] += 1;
      continue;
    }
    seenPhones.add(pick.phone);
    included.push({ ...record, phone: pick.phone });
  }

  return { total: records.length, included, excluded };
}

export const SMARTERCONTACT_HEADERS = ['First Name', 'Last Name', 'Phone', 'APN', 'County', 'State', 'Acres'];

export function toSmarterContactRow(record: LandRecord): (string | number)[] {
  const owner = formatOwnerParts(splitOwner(record.ownerName));
  return [owner.first, owner.last, normalizePhone(record.phone), record.apn, record.county, record.state, record.acres];
}
