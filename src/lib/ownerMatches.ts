import { supabase } from '@/lib/supabase';
import type { OwnerMatches } from '@/lib/importReview';

const KEYS_PER_REQUEST = 200;
const ROWS_PER_REQUEST = 5000;

/**
 * Finds the stored properties whose owner key is one of the given keys, using every property in the database
 * (not only the ones loaded on screen). Keeps one parcel per owner key. Throws when the database cannot be asked,
 * so an import is never reviewed without the owner check.
 */
export async function findOwnerMatches(keys: string[]): Promise<OwnerMatches> {
  const matches: OwnerMatches = new Map();
  if (!supabase || keys.length === 0) return matches;

  for (let start = 0; start < keys.length; start += KEYS_PER_REQUEST) {
    const chunk = keys.slice(start, start + KEYS_PER_REQUEST);
    const { data, error } = await supabase
      .from('properties')
      .select('apn_raw,state,county,owner_key')
      .in('owner_key', chunk)
      .limit(ROWS_PER_REQUEST);
    if (error) throw new Error(`The owner check could not run: ${error.message}`);
    for (const row of data ?? []) {
      const key = row.owner_key as string;
      if (!matches.has(key)) {
        matches.set(key, {
          apn: (row.apn_raw as string | null) ?? '',
          state: (row.state as string | null) ?? '',
          county: (row.county as string | null) ?? '',
        });
      }
    }
  }
  return matches;
}
