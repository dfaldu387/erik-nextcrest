// Builds a Land Portal bulk skip-trace order from owners picked in the app. Pure functions, no network.
// Land Portal needs the owner's mailing city, state and ZIP. The owner key goes in custom_field_1 and our property id
// in custom_field_2, which Land Portal copies unchanged into its output file, so every result matches back to an owner.

import type { SkipTraceOrderRequest } from './landportal';
import { splitOwner } from './owner';

// What the ordering screen has for each owner (see skip_trace_candidates, migration 070).
export interface SkipCandidate {
  ownerKey: string;
  ownerName: string;
  mailingAddress: string;
  mailingCity: string;
  mailingState: string;
  mailingZip: string;
  propertyId: string;
  propertyAddress: string;
  propertyCity: string;
  propertyState: string;
  propertyZip: string;
}

/**
 * Drops owners who already have a usable phone (see owners_with_usable_phone, migration 120). Skip trace is only ordered
 * where a usable number is missing. Returns the owners to order and how many were skipped.
 */
export function withoutUsablePhone(
  candidates: SkipCandidate[],
  ownersWithUsable: ReadonlySet<string>,
): { toOrder: SkipCandidate[]; skippedUsable: number } {
  const toOrder = candidates.filter((c) => !ownersWithUsable.has(c.ownerKey));
  return { toOrder, skippedUsable: candidates.length - toOrder.length };
}

// Most owners in one order. Land Portal allows 50,000, but an order is a spend, so each one is kept reviewable.
export const MAX_ORDER_OWNERS = 5000;

// Land Portal writes an owner as "LAST FIRST MIDDLE", so a person is split on the first word. An organisation keeps its
// whole name in first_name and is never split.
export function skipTraceName(ownerName: string): { first: string; last: string } {
  const owner = splitOwner(ownerName);
  if (owner.isEntity) return { first: owner.first, last: '' };
  const words = ownerName.trim().replace(/\s+/g, ' ').split(' ').filter(Boolean);
  if (words.length <= 1) return { first: words[0] ?? '', last: '' };
  return { last: words[0], first: words.slice(1).join(' ') };
}

const FIELD_NAMES = [
  'first_name',
  'last_name',
  'mailing_address',
  'mailing_city',
  'mailing_state',
  'mailing_zip',
  'property_address',
  'property_city',
  'property_state',
  'property_zip',
] as const;

export interface BuiltOrder {
  request: SkipTraceOrderRequest;
  // The owners in the order, to record against the Land Portal job id once it is accepted.
  owners: { owner_key: string; property_id: string }[];
}

export function buildSkipTraceOrder(candidates: SkipCandidate[], testMode: boolean): BuiltOrder {
  const seen = new Set<string>();
  const unique = candidates.filter((c) => {
    if (!c.ownerKey || seen.has(c.ownerKey)) return false;
    seen.add(c.ownerKey);
    return true;
  });
  if (unique.length === 0) throw new Error('Choose at least one owner to order.');
  if (unique.length > MAX_ORDER_OWNERS) {
    throw new Error(`An order can hold at most ${MAX_ORDER_OWNERS.toLocaleString('en-US')} owners. Narrow the search.`);
  }
  const incomplete = unique.find((c) => !c.mailingCity.trim() || !c.mailingState.trim() || !c.mailingZip.trim());
  if (incomplete) throw new Error('Every owner needs a mailing city, state and ZIP code. Land Portal rejects the order otherwise.');

  const json_data = unique.map((c) => {
    const name = skipTraceName(c.ownerName);
    return {
      first_name: name.first,
      last_name: name.last,
      mailing_address: c.mailingAddress.trim(),
      mailing_city: c.mailingCity.trim(),
      mailing_state: c.mailingState.trim(),
      mailing_zip: c.mailingZip.trim(),
      property_address: c.propertyAddress.trim(),
      property_city: c.propertyCity.trim(),
      property_state: c.propertyState.trim(),
      property_zip: c.propertyZip.trim(),
      nc_owner_key: c.ownerKey,
      nc_property_id: c.propertyId,
    };
  });

  const fields: Record<string, string> = Object.fromEntries(FIELD_NAMES.map((name) => [name, name]));
  fields.custom_field_1 = 'nc_owner_key';
  fields.custom_field_2 = 'nc_property_id';

  return {
    // emails_trace is required by the Land Portal API; phone-only orders send false.
    request: { json_data, fields, emails_trace: false, test_mode: testMode },
    owners: unique.map((c) => ({ owner_key: c.ownerKey, property_id: c.propertyId })),
  };
}
