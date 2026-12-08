// Automatic loading of Land Portal skip-trace results (Supabase Edge Function). Run by pg_cron every 10 minutes
// (migration 074), or on demand by a signed-in admin, owner or data manager from the Skip Trace page.
//
// Each run: list the account's completed skip-trace jobs (GET /v2/skip-traces), ask the database which ones are not loaded yet
// (skip_trace_unhandled), then for each one: fetch its output link (GET /v2/skip-traces/{id}), download the CSV, read it, and
// send the rows to skip_trace_ingest(), which matches them to owners and saves them. Read-only with Land Portal.
//
// Limits, so a run stays inside an Edge Function's time and memory: at most 3 jobs and about 8,000 rows per run, and a job of
// more than 15,000 rows is skipped with a note (use "Import a skip-trace file" for it). A job that fails is tried again on the
// next run, up to 5 times.
//
// Secrets: LANDPORT_V2_API_KEY, SC_CRON_SECRET (the shared cron secret). SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided.
// Deploy:  npx supabase functions deploy skiptrace-sync --no-verify-jwt --use-api --remote=<ref>

import { createClient } from 'npm:@supabase/supabase-js@2.119.2';
import { parseSkipTraceOutput } from './parse.ts';

const LANDPORT_BASE = 'https://api.landportal.com/v2';
const MAX_JOBS_PER_RUN = 3;
const MAX_ROWS_PER_RUN = 8000;
const MAX_JOB_ROWS = 15000;
const ALLOWED_ROLES = ['admin', 'owner', 'data_manager'];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...CORS_HEADERS } });

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const CRON_SECRET = Deno.env.get('SC_CRON_SECRET') ?? '';

interface Job {
  id: string;
  totalRows: number;
  updatedAt: string | null;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function landportal<T>(path: string, query: Record<string, string | number> = {}): Promise<T> {
  const key = Deno.env.get('LANDPORT_V2_API_KEY');
  if (!key) throw new Error('Land Portal is not configured (LANDPORT_V2_API_KEY).');
  const params = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]));
  for (let attempt = 1; ; attempt += 1) {
    const res = await fetch(`${LANDPORT_BASE}${path}${params.size ? `?${params}` : ''}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(30000),
    });
    if (res.status === 429 && attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, Number(res.headers.get('retry-after') ?? 5) * 1000));
      continue;
    }
    const body = (await res.json().catch(() => null)) as { data?: T; error?: { message?: string } } | null;
    if (!res.ok || !body?.data) throw new Error(`Land Portal ${path} failed: HTTP ${res.status} ${body?.error?.message ?? ''}`.trim());
    return body.data;
  }
}

// Completed jobs, newest page first, then sorted oldest first so the backlog is cleared in order.
async function completedJobs(): Promise<Job[]> {
  const jobs: Job[] = [];
  for (let page = 1; page <= 20; page += 1) {
    const data = await landportal<{ skip_traces: Record<string, unknown>[] | null; pages?: number }>('/skip-traces', { page, page_size: 100 });
    for (const item of data.skip_traces ?? []) {
      // Test-mode jobs (simulated data, no tokens) are never loaded: their phone numbers are not real results.
      if (item.status !== 'completed' || item.test_mode === true || typeof item.skip_trace_id !== 'string') continue;
      jobs.push({
        id: item.skip_trace_id,
        totalRows: typeof item.total_rows === 'number' ? item.total_rows : 0,
        updatedAt: typeof item.updated_at === 'string' ? item.updated_at : null,
      });
    }
    if (!data.skip_traces?.length || (data.pages !== undefined && page >= data.pages)) break;
  }
  return jobs.sort((a, b) => (a.updatedAt ?? '').localeCompare(b.updatedAt ?? ''));
}

async function note(jobId: string, status: 'skipped' | 'failed', text: string): Promise<void> {
  const { error } = await db.rpc('skip_trace_sync_note', { p_job_id: jobId, p_status: status, p_note: text });
  if (error) console.error(`Could not log ${jobId}: ${error.message}`);
}

async function loadJob(job: Job): Promise<{ owners: number; phones: number; rows: number } | 'skipped'> {
  const detail = await landportal<{ download_url?: string }>(`/skip-traces/${encodeURIComponent(job.id)}`);
  const link = detail.download_url;
  if (!link || !link.startsWith('https://')) {
    await note(job.id, 'skipped', 'No output file was available.');
    return 'skipped';
  }
  const res = await fetch(link, { headers: { Accept: 'text/csv' }, signal: AbortSignal.timeout(90000) });
  if (!res.ok) throw new Error(`The output file could not be downloaded: HTTP ${res.status}`);
  const rows = parseSkipTraceOutput(await res.text());
  if (rows.length === 0) {
    await note(job.id, 'skipped', 'The output file had no rows.');
    return 'skipped';
  }
  const { data, error } = await db.rpc('skip_trace_ingest', { p_job_id: job.id, p_rows: rows, p_traced_at: job.updatedAt });
  if (error) throw new Error(`Saving the results failed: ${error.message}`);
  const result = data as { owners: number; phones_added: number; rows_total: number };
  return { owners: result.owners, phones: result.phones_added, rows: result.rows_total };
}

async function runSync() {
  const jobs = await completedJobs();
  const { data, error } = await db.rpc('skip_trace_unhandled', { p_job_ids: jobs.map((j) => j.id) });
  if (error) throw new Error(`Could not check which jobs are loaded: ${error.message}`);
  const todo = jobs.filter((j) => (data as string[]).includes(j.id));

  const loaded: { job: string; rows: number; owners: number; phones: number }[] = [];
  const skipped: { job: string; reason: string }[] = [];
  const failed: { job: string; reason: string }[] = [];
  let rowsLeft = MAX_ROWS_PER_RUN;

  for (const job of todo) {
    if (loaded.length >= MAX_JOBS_PER_RUN) break;
    if (job.totalRows > MAX_JOB_ROWS) {
      const reason = `Too large for the automatic sync (${job.totalRows} rows). Use "Import a skip-trace file".`;
      await note(job.id, 'skipped', reason);
      skipped.push({ job: job.id, reason });
      continue;
    }
    if (job.totalRows > rowsLeft && loaded.length > 0) break; // the next run takes it
    try {
      const result = await loadJob(job);
      if (result === 'skipped') {
        skipped.push({ job: job.id, reason: 'No usable output file.' });
        continue;
      }
      rowsLeft -= result.rows;
      loaded.push({ job: job.id, ...result });
    } catch (error) {
      const reason = errorText(error);
      await note(job.id, 'failed', reason);
      failed.push({ job: job.id, reason });
    }
  }

  return { ok: true, jobsOnAccount: jobs.length, waiting: todo.length - loaded.length - skipped.length - failed.length, loaded, skipped, failed };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (req.method !== 'POST') return json(405, { error: 'POST only' });

  // The schedule, with the shared cron secret; or a signed-in admin, owner or data manager.
  const cronHeader = req.headers.get('x-cron-secret') ?? '';
  let allowed = Boolean(CRON_SECRET) && cronHeader === CRON_SECRET;
  if (!allowed) {
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!token) return json(401, { error: 'Not signed in.' });
    const { data: user, error: userError } = await db.auth.getUser(token);
    if (userError || !user.user) return json(401, { error: 'Sign in to NextCrest first.' });
    const { data: profile } = await db.from('profiles').select('role').eq('id', user.user.id).maybeSingle();
    if (!profile || !ALLOWED_ROLES.includes(profile.role as string)) return json(403, { error: 'Your role cannot load skip-trace results.' });
    allowed = true;
  }

  try {
    return json(200, await runSync());
  } catch (error) {
    return json(502, { ok: false, error: errorText(error) });
  }
});
