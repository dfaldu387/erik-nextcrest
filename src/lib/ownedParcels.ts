// "Which parcels of this file do we already own?", answered by the database (import_existing_parcels, migration 084)
// instead of by loading every property into the browser. Only the parcels of the file are sent, in batches.

import type { BatchFile } from './importReview';
import { matchKey, normalizeApn, type OwnedIndex } from './duplicates';
import { mapRow } from './importMapping';
import { runQueue, withRetry } from './insertQueue';
import { supabase } from './supabase';

const PARCELS_PER_REQUEST = 2000;
const REQUESTS_AT_ONCE = 3;
const RETRIES = 2;

type Parcel = [state: string, county: string, apn: string];

/**
 * The distinct parcels of the batch that can be looked up: a row needs an APN, a state and a county, the same rule the
 * review uses before it asks whether a parcel is owned.
 */
export function batchParcels(files: BatchFile[]): Parcel[] {
  const seen = new Set<string>();
  const parcels: Parcel[] = [];
  for (const file of files) {
    for (const cells of file.table.slice(1)) {
      const mapped = mapRow(cells, file.mapping);
      const apn = mapped.apn.trim();
      if (!normalizeApn(apn) || !mapped.state.trim() || !mapped.county.trim()) continue;
      const key = matchKey(mapped.state, mapped.county, apn);
      if (seen.has(key)) continue;
      seen.add(key);
      parcels.push([mapped.state, mapped.county, apn]);
    }
  }
  return parcels;
}

// True when the database does not have the function yet (migration 084 not applied): PostgREST answers PGRST202, or
// Postgres 42883 for a missing function. Then the caller falls back to the full-table check.
function isMissingFunction(error: { code?: string; message?: string }): boolean {
  return error.code === 'PGRST202' || error.code === '42883' || /could not find the function|does not exist/i.test(error.message ?? '');
}

/**
 * The parcels of the batch that are already stored, keyed like duplicates.ts matchKey, with when they were acquired.
 * Returns null when the database function is not installed, so the caller can use the older whole-table check.
 * Throws for any other failure: a batch is never reviewed without knowing which parcels are owned.
 */
export async function findOwnedParcels(files: BatchFile[]): Promise<OwnedIndex | null> {
  const owned: OwnedIndex = new Map();
  if (!supabase) return owned;
  const client = supabase;

  const parcels = batchParcels(files);
  if (parcels.length === 0) return owned;

  const pieces: Parcel[][] = [];
  for (let start = 0; start < parcels.length; start += PARCELS_PER_REQUEST) pieces.push(parcels.slice(start, start + PARCELS_PER_REQUEST));

  let missing = false;
  let failure: string | null = null;
  await runQueue(pieces, REQUESTS_AT_ONCE, async (piece) => {
    if (missing || failure) return; // one piece failed: the rest are not needed
    const { data, error } = await withRetry(() => client.rpc('import_existing_parcels', { p_parcels: piece }), RETRIES);
    if (error) {
      if (isMissingFunction(error)) missing = true;
      else failure = error.message;
      return;
    }
    for (const row of (data ?? []) as { k_state: string; k_county: string; k_apn: string; acquired_at: string }[]) {
      owned.set(`${row.k_state}|${row.k_county}|${row.k_apn}`, { acquiredAt: row.acquired_at });
    }
  });

  if (failure) throw new Error(`The duplicate check could not run: ${failure}`);
  return missing ? null : owned;
}

/**
 * Which Land Portal search results are already in the master database, from any source: matched in the database by
 * state + county + normalized APN (case and separators ignored, migration 084) and by Land Portal property ID.
 * Returns the Land Portal property IDs that are owned. Used before a purchase so nothing we own is bought again.
 */
export async function ownedSearchResults(
  results: { propertyId: string; state: string; county: string; apn: string }[],
): Promise<Set<string>> {
  const owned = new Set<string>();
  if (!supabase || results.length === 0) return owned;
  const client = supabase;

  // 1. By parcel key.
  const byKey = new Map<string, string[]>();
  for (const r of results) {
    if (!r.apn || !r.state || !r.county) continue;
    const key = matchKey(r.state, r.county, r.apn);
    const list = byKey.get(key);
    if (list) list.push(r.propertyId);
    else byKey.set(key, [r.propertyId]);
  }
  const parcels: Parcel[] = results.filter((r) => r.apn && r.state && r.county).map((r) => [r.state, r.county, r.apn]);
  for (let start = 0; start < parcels.length; start += PARCELS_PER_REQUEST) {
    const piece = parcels.slice(start, start + PARCELS_PER_REQUEST);
    const { data, error } = await withRetry(() => client.rpc('import_existing_parcels', { p_parcels: piece }), RETRIES);
    if (error) {
      if (isMissingFunction(error)) break; // older database: the browser-side check already ran
      throw new Error(`The owned-parcel check could not run: ${error.message}`);
    }
    for (const row of (data ?? []) as { k_state: string; k_county: string; k_apn: string }[]) {
      for (const id of byKey.get(matchKey(row.k_state, row.k_county, row.k_apn)) ?? []) owned.add(id);
    }
  }

  // 2. By Land Portal property ID (unique in properties, migration 076).
  const ids = [...new Set(results.map((r) => r.propertyId).filter(Boolean))];
  for (let start = 0; start < ids.length; start += 200) {
    const piece = ids.slice(start, start + 200);
    const { data, error } = await withRetry(() => client.from('properties').select('landportal_property_id').in('landportal_property_id', piece), RETRIES);
    if (error) throw new Error(`The owned-parcel check could not run: ${error.message}`);
    for (const row of (data ?? []) as { landportal_property_id: string | null }[]) if (row.landportal_property_id) owned.add(row.landportal_property_id);
  }
  return owned;
}
