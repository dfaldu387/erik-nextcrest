// Browser-safe settings. The unprefixed names (SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_JWKS_URL) are the ones to use;
// vite.config.ts exposes exactly these three. The old VITE_ names still work so a hosted build does not break.
// SUPABASE_SECRET_KEY is never exposed to the browser: it is not in the list of exposed names.
const env = import.meta.env as Record<string, string | undefined>;

export const supabaseUrl: string | undefined = env.SUPABASE_URL || env.VITE_SUPABASE_URL;
export const supabasePublishableKey: string | undefined = env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY;
export const supabaseJwksUrl: string | undefined =
  env.SUPABASE_JWKS_URL || (supabaseUrl ? `${supabaseUrl}/auth/v1/.well-known/jwks.json` : undefined);

// Read at call time, for code that must see settings changed after this module loaded (and for tests).
export const getSupabaseUrl = (): string | undefined => (import.meta.env as Record<string, string | undefined>).SUPABASE_URL || (import.meta.env as Record<string, string | undefined>).VITE_SUPABASE_URL;
export const getSupabasePublishableKey = (): string | undefined =>
  (import.meta.env as Record<string, string | undefined>).SUPABASE_PUBLISHABLE_KEY || (import.meta.env as Record<string, string | undefined>).VITE_SUPABASE_PUBLISHABLE_KEY;
