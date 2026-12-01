// Land Portal skip-trace results sync (V2 API). For each completed bulk skip trace that has not been loaded yet, it
// downloads the output file and stores the outcome per owner (skip_trace_results) and each phone (skip_trace_phones),
// migration 066. Those tables are what the app checks before ordering a skip trace again.
//
//   npm run sync:landportal-skip-traces            saves the results
//   npm run sync:landportal-skip-traces -- --dry-run   reads and attributes everything, saves nothing
//
// Environment (from .env): LANDPORT_V2_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_SECRET_KEY).
// Read-only with Land Portal: only GET requests. The output file is downloaded without the API key, because it is a
// separate download link.
//
// Each output row is attributed to an owner key in order of trust (see resolveRows in src/lib/skipTrace.ts): the
// nc_owner_key column that new orders send; the parcel (state, county, APN) when it is one of our properties; and last
// the owner name plus mailing address. Rows that match none of these are counted and reported, never guessed at.
// Re-running is safe: rows are upserted.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { get } from './landportal-client.ts';
import {
  parcelKey,
  parseSkipTraceCsv,
  resolveRows,
  summariseOwners,
  type OwnerOutcome,
  type ParcelOwner,
} from '../../src/lib/skipTrace.ts';

const JOB_PREFIX = 'skip_trace:';
const BATCH = 500;
const PAGE = 1000;

interface SkipTraceJob {
  skip_trace_id?: unknown;
  status?: unknown;
  download_url?: unknown;
}

async function completedJobIds(db: SupabaseClient): Promise<{ id: string; created_at: string | null; updated_at: string | null }[]> {
  const { data, error } = await db
    .from('landportal_order_history')
    .select('id,created_at,updated_at')
    .eq('order_type', 'skip_trace')
    .eq('status', 'completed')
    .order('created_at', { ascending: true, nullsFirst: true });
  if (error) throw new Error(`Reading the skip-trace order history failed: ${error.message}`);
  return (data ?? []) as { id: string; created_at: string | null; updated_at: string | null }[];
}

async function alreadyLoaded(db: SupabaseClient, jobId: string): Promise<boolean> {
  const { data, error } = await db.from('skip_trace_results').select('owner_key').eq('skip_trace_job_id', jobId).limit(1);
  if (error) throw new Error(`Checking skip trace ${jobId} failed: ${error.message}`);
  return (data ?? []).length > 0;
}

// Every property we hold, by state, county and APN, with its owner key. A parcel that appears twice is ambiguous and
// maps to null, and a property with no owner key (no mailing address) cannot give an owner, so it also maps to null.
async function loadParcels(db: SupabaseClient): Promise<Map<string, ParcelOwner | null>> {
  const parcels = new Map<string, ParcelOwner | null>();
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db
      .from('properties')
      .select('id,state,county,apn_raw,owner_key')
      .order('id')
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`Reading the properties failed: ${error.message}`);
    const page = data ?? [];
    for (const row of page) {
      if (!row.apn_raw || !row.state || !row.county) continue;
      const key = parcelKey(row.state as string, row.county as string, row.apn_raw as string);
      const value: ParcelOwner | null = row.owner_key ? { ownerKey: row.owner_key as string, propertyId: row.id as string } : null;
      parcels.set(key, parcels.has(key) ? null : value);
    }
    if (page.length < PAGE) break;
  }
  return parcels;
}

// The owner keys already in our owners table (migration 067), to report how many traced owners we also hold.
async function loadOwnerKeys(db: SupabaseClient): Promise<Set<string>> {
  const keys = new Set<string>();
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db.from('owners').select('owner_key').order('owner_key').range(from, from + PAGE - 1);
    if (error) throw new Error(`Reading the owners failed: ${error.message}`);
    for (const row of data ?? []) keys.add(row.owner_key as string);
    if ((data ?? []).length < PAGE) break;
  }
  return keys;
}

// The download links are temporary (the API docs give no lifetime for skip traces; exports last 15 minutes).
// If a link has expired, fetch the job again for a fresh one and retry once.
async function downloadOutput(apiKey: string, jobId: string, firstLink: string): Promise<string> {
  let link = firstLink;
  for (let attempt = 1; ; attempt++) {
    if (!link.startsWith('https://')) throw new Error('The output link is not HTTPS, so it was not downloaded.');
    const res = await fetch(link, { headers: { Accept: 'text/csv' } });
    if (res.ok) return res.text();
    if (attempt >= 2) throw new Error(`The output file could not be downloaded: HTTP ${res.status}`);
    const fresh = await get<SkipTraceJob>(apiKey, `/skip-traces/${encodeURIComponent(jobId)}`, {});
    link = typeof fresh.download_url === 'string' ? fresh.download_url : '';
    if (!link) throw new Error('The output link has expired and no new link was returned.');
  }
}

async function save(db: SupabaseClient, jobId: string, owners: OwnerOutcome[], tracedAt: string | null): Promise<void> {
  const results = owners.map((o) => ({
    owner_key: o.ownerKey,
    property_id: o.propertyId,
    skip_trace_job_id: jobId,
    outcome: o.outcome,
    phone_count: o.phones.length,
    traced_at: tracedAt,
    synced_at: new Date().toISOString(),
  }));
  const phones = owners.flatMap((o) =>
    o.phones.map((p) => ({
      owner_key: o.ownerKey,
      skip_trace_job_id: jobId,
      phone_number: p.phone,
      phone_rank: p.rank,
      line_type: p.lineType,
      dnc_flags: p.dncFlags,
    })),
  );
  for (let i = 0; i < results.length; i += BATCH) {
    const { error } = await db.from('skip_trace_results').upsert(results.slice(i, i + BATCH), { onConflict: 'owner_key,skip_trace_job_id' });
    if (error) throw new Error(`Saving skip trace ${jobId} results failed: ${error.message}`);
  }
  for (let i = 0; i < phones.length; i += BATCH) {
    const { error } = await db
      .from('skip_trace_phones')
      .upsert(phones.slice(i, i + BATCH), { onConflict: 'owner_key,skip_trace_job_id,phone_number' });
    if (error) throw new Error(`Saving skip trace ${jobId} phones failed: ${error.message}`);
  }
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const apiKey = process.env.LANDPORT_V2_API_KEY;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SECRET_KEY;
  if (!apiKey) throw new Error('Set LANDPORT_V2_API_KEY in .env.');
  if (!url || !key) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_SECRET_KEY) in .env.');

  const db = createClient(url, key, { auth: { persistSession: false } });
  const jobs = await completedJobIds(db);
  const parcels = await loadParcels(db);
  const ownerKeys = await loadOwnerKeys(db);

  let loaded = 0;
  let skipped = 0;
  const total = { rows: 0, column: 0, parcel: 0, nameAddress: 0, unresolved: 0, owners: 0, matchedOwners: 0, phones: 0, inOurOwners: 0 };

  for (const job of jobs) {
    const jobId = job.id.startsWith(JOB_PREFIX) ? job.id.slice(JOB_PREFIX.length) : job.id;
    if (!dryRun && (await alreadyLoaded(db, jobId))) {
      skipped += 1;
      continue;
    }

    const detail = await get<SkipTraceJob>(apiKey, `/skip-traces/${encodeURIComponent(jobId)}`, {});
    const link = typeof detail.download_url === 'string' ? detail.download_url : '';
    if (!link) {
      console.log(`  ${jobId}: no output file yet, skipped`);
      skipped += 1;
      continue;
    }

    const rows = parseSkipTraceCsv(await downloadOutput(apiKey, jobId, link));
    const resolved = resolveRows(rows, parcels);
    const summary = summariseOwners(resolved.rows);
    console.log(
      `  ${jobId}: ${rows.length} rows -> column ${resolved.byColumn}, parcel ${resolved.byParcel}, name+address ${resolved.byNameAddress}, unresolved ${resolved.unresolved}; ${summary.owners.length} owners`,
    );
    // The status endpoint has no updated_at; the order history (from the list endpoint) does.
    if (!dryRun) await save(db, jobId, summary.owners, job.updated_at);

    loaded += 1;
    total.rows += rows.length;
    total.column += resolved.byColumn;
    total.parcel += resolved.byParcel;
    total.nameAddress += resolved.byNameAddress;
    total.unresolved += resolved.unresolved;
    total.owners += summary.owners.length;
    total.inOurOwners += summary.owners.filter((o) => ownerKeys.has(o.ownerKey)).length;
    total.matchedOwners += summary.owners.filter((o) => o.outcome === 'matched').length;
    total.phones += summary.owners.reduce((sum, o) => sum + o.phones.length, 0);
  }

  console.log(dryRun ? 'Land Portal skip-trace results (DRY RUN, nothing saved):' : 'Land Portal skip-trace results saved:');
  console.log(`  Jobs read:                   ${loaded}`);
  console.log(`  Jobs skipped:                ${skipped}`);
  console.log(`  Rows:                        ${total.rows}`);
  console.log(`    attributed by owner key:   ${total.column}`);
  console.log(`    attributed by parcel:      ${total.parcel}`);
  console.log(`    attributed by name+address:${total.nameAddress}`);
  console.log(`    not attributable:          ${total.unresolved}`);
  console.log(`  Owners (unique):             ${total.owners}  (${total.matchedOwners} with a phone)`);
  console.log(`  Phones:                      ${total.phones}`);
  console.log(`  Owners we also hold:         ${total.inOurOwners}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
