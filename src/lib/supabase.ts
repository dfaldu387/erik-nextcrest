import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { supabasePublishableKey, supabaseUrl } from './env';
import { fetchWithTimeout } from './fetchWithTimeout';

// Browser-safe settings only. The publishable key is designed for the browser. Row-level
// security decides what it can read, so it is never a secret key.
// Every request has a time limit (fetchWithTimeout), so a database that stops answering gives an error, not endless loading.

// Null when the settings are missing. Screens then show an empty state, not a crash.
export const supabase: SupabaseClient | null =
  supabaseUrl && supabasePublishableKey
    ? createClient(supabaseUrl, supabasePublishableKey, { global: { fetch: fetchWithTimeout() } })
    : null;
