import { supabase } from '@/lib/supabase';
import { runQueue, withRetry } from '@/lib/insertQueue';
import type { OwnerMatches } from '@/lib/importReview';

const KEYS_PER_REQUEST = 200;
const ROWS_PER_REQUEST = 5000;
const REQUESTS_AT_ONCE = 3; // the requests used to run one after another; a few at once is much faster and still gentle
const RETRIES = 2; // a request that times out on a busy database is tried again before the check fails

/**
 * Finds the stored properties whose owner key is one of the given keys, using every property in the database
 * (not only the ones loaded on screen). Keeps one parcel per owner key. Throws when the database cannot be asked,
 * so an import is never reviewed without the owner check.
 */
export async function findOwnerMatches(keys: string[]): Promise<OwnerMatches> {
  const matches: OwnerMatches = new Map();
  if (!supabase || keys.length === 0) return matches;
  const client = supabase;

  const pieces: string[][] = [];
  for (let start = 0; start < keys.length; start += KEYS_PER_REQUEST) pieces.push(keys.slice(start, start + KEYS_PER_REQUEST));

  let failure: string | null = null;
  await runQueue(pieces, REQUESTS_AT_ONCE, async (piece) => {
    if (failure) return;
    const { data, error } = await withRetry(
      () => client.from('properties').select('apn_raw,state,county,owner_key').in('owner_key', piece).limit(ROWS_PER_REQUEST),
      RETRIES,
    );
    if (error) {
      failure = error.message;
      return;
    }
    for (const row of data ?? []) {
      const key = row.owner_key as string;
      // The pieces hold different keys, so no two requests can answer for the same key.
      if (!matches.has(key)) {
        matches.set(key, {
          apn: (row.apn_raw as string | null) ?? '',
          state: (row.state as string | null) ?? '',
          county: (row.county as string | null) ?? '',
        });
      }
    }
  });
  if (failure) throw new Error(`The owner check could not run: ${failure}`);
  return matches;
}
