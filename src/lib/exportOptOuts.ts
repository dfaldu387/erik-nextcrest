import type { LandRecord } from '@/data/types';
import { planCampaignExport, type ExportPlan } from '@/lib/campaignExport';
import { supabase } from '@/lib/supabase';
import { getSuppressedPhones } from '@/services/nextcrestData';

// The export uses the opt-out data already stored in Supabase (suppressed phones and opted-out conversations). It does not
// call SmarterContact, so exports keep working when SmarterContact is unavailable. checkedAt is the last time the stored
// opt-out folder was synced from SmarterContact (sc_sync_state folders_synced_at).
export async function lastOptOutSync(): Promise<string> {
  if (!supabase) return new Date(0).toISOString();
  const { data } = await supabase.from("sc_sync_state").select("value").eq("key", "folders_synced_at").maybeSingle();
  const value = data?.value;
  return typeof value === "string" ? value : new Date(0).toISOString();
}

/** The export plan for these records, built from the stored opt-out data. */
export async function freshExportPlan(records: LandRecord[], alreadyLoaded?: Set<string>): Promise<{ ok: true; plan: ExportPlan; checkedAt: string } | { ok: false; message: string }> {
  // The screen passes the suppression list it has already loaded, so the export does not read it again (slow).
  const [phones, checkedAt] = await Promise.all([alreadyLoaded ?? getSuppressedPhones(), lastOptOutSync()]);
  return { ok: true, plan: planCampaignExport(records, phones), checkedAt };
}
