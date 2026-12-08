import { supabaseUrl, supabasePublishableKey } from '@/lib/env';
import { supabase } from '@/lib/supabase';

// Client for the Land Portal V2 API (https://api.landportal.com/v2). Calls go through a proxy that attaches the API key.
// Nothing here handles the key itself. In development the proxy is vite.config.ts. On the hosted site it is the
// landportal Edge Function, which also checks that the signed-in user may use Land Portal.
//
// The screens keep their existing shapes. This module converts the V2 responses into them, so the rest of the app
// does not change when the API does.

const DEV_PROXY = '/api/landportal';

function proxyBase(): string {
  if (import.meta.env.DEV) return DEV_PROXY;
  return supabaseUrl ? `${supabaseUrl}/functions/v1/landportal` : DEV_PROXY;
}

// The sign-in token of the person using the search, so the Edge Function can check their role.
async function authHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  if (supabasePublishableKey) headers.apikey = supabasePublishableKey;
  if (!supabase) return headers;
  const { data } = await supabase.auth.getSession();
  if (data.session) headers.Authorization = `Bearer ${data.session.access_token}`;
  return headers;
}
const MAX_FILTER_ROWS = 5000;
const FILTER_PAGE_SIZE = 100;

export class LandPortalError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'LandPortalError';
    this.status = status;
    this.body = body;
  }
}

export interface LandPortalMeta {
  requests_left?: number;
  rows_left?: number;
  rejected_filters?: Array<{ key: string; value: unknown; reason: string }>;
  message?: string;
  [extra: string]: unknown;
}

export interface LandPortalResult<T> {
  data: T;
  meta: LandPortalMeta;
  message?: string;
}

interface Envelope<T> {
  data?: T;
  message?: string;
  meta?: LandPortalMeta;
  error?: { message?: string };
}

// Reads a response body as JSON. Anything else (for example an HTML error page) gives null.
function parseEnvelope<T>(text: string): Envelope<T> | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as Envelope<T>;
  } catch {
    return null;
  }
}

// The V2 envelope is { data, message, meta }. Errors carry { error: { code, message } } and a top-level message.
// The provider allows 60 requests a minute. Requests start at least this far apart.
export const MIN_REQUEST_GAP_MS = 1000;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 4;
let lastRequestAt = 0;
let usageReportedAt = 0;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// How long to wait before trying again: the provider's Retry-After (seconds), else 2, 4, 8 seconds.
export function retryDelayMs(retryAfter: string | null, attempt: number): number {
  const seconds = Number(retryAfter);
  if (retryAfter !== null && Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 60) * 1000;
  return 2 ** attempt * 1000;
}

// Keeps a record of the remaining quota (at most one a minute) so use over time can be reviewed. Never blocks a request.
function reportUsage(endpoint: string, meta: LandPortalMeta | undefined) {
  if (!supabase || !meta || typeof meta.requests_left !== 'number') return;
  if (Date.now() - usageReportedAt < 60_000) return;
  usageReportedAt = Date.now();
  void Promise.resolve(
    supabase.rpc('record_api_usage', { p_endpoint: endpoint, p_requests_left: meta.requests_left, p_tokens_left: typeof meta.rows_left === 'number' ? meta.rows_left : null }),
  ).catch(() => undefined);
}

// 429 means the provider did not process the request, so every call may be retried. 503 is retried for reads only.
// A timeout is never retried for a POST: the first request may still have been processed.
async function call<T>(
  endpoint: string,
  init: {
    method?: 'GET' | 'POST';
    query?: Record<string, string | number | undefined>;
    body?: unknown;
    // Sent as the Idempotency-Key header. Land Portal binds it to this exact request, so a retry of the same POST is never
    // charged twice; with a key a POST may therefore be retried after a timeout or a 503.
    idempotencyKey?: string;
  } = {},
): Promise<LandPortalResult<T>> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(init.query ?? {})) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  const query = params.size > 0 ? `?${params.toString()}` : '';
  const method = init.method ?? 'GET';

  let response: Response | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
    lastRequestAt = Math.max(Date.now(), lastRequestAt + MIN_REQUEST_GAP_MS);
    if (wait > 0) await sleep(wait);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = await authHeaders();
      if (init.body !== undefined) headers['Content-Type'] = 'application/json';
      if (init.idempotencyKey) headers['Idempotency-Key'] = init.idempotencyKey;
      response = await fetch(`${proxyBase()}${endpoint}${query}`, {
        method,
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        cache: 'no-store',
        signal: controller.signal,
      });
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === 'AbortError';
      const safeToRetry = method === 'GET' || !!init.idempotencyKey;
      if (timedOut && !safeToRetry) {
        throw new LandPortalError('Land Portal did not answer in time. Check the exports list before trying again.', 0, null);
      }
      if (attempt < MAX_ATTEMPTS && safeToRetry) {
        await sleep(retryDelayMs(null, attempt));
        continue;
      }
      throw new LandPortalError(timedOut ? 'Land Portal did not answer in time' : 'Could not reach the Land Portal proxy', 0, null);
    } finally {
      clearTimeout(timer);
    }
    const retryable = response.status === 429 || (response.status === 503 && (method === 'GET' || !!init.idempotencyKey));
    if (!retryable || attempt === MAX_ATTEMPTS) break;
    await sleep(retryDelayMs(response.headers.get('retry-after'), attempt));
  }
  if (!response) throw new LandPortalError('Could not reach the Land Portal proxy', 0, null);

  const json = parseEnvelope<T>(await response.text());

  if (!response.ok || !json || json.data === undefined) {
    const message =
      response.status === 429
        ? 'Land Portal is rate limiting requests (60 a minute). Wait a minute and try again.'
        : (json?.error?.message ?? json?.message ?? `Land Portal request failed (HTTP ${response.status})`);
    throw new LandPortalError(message, response.status, json);
  }
  reportUsage(endpoint, json.meta);
  return { data: json.data, meta: json.meta ?? {}, message: json.message };
}

// ---------------------------------------------------------------------------
// Filter data
// ---------------------------------------------------------------------------

export interface LandPortalFilterDefinition {
  key: string;
  label: string;
  type: string;
  example: unknown;
}

// GET /filter-data/filters (no quota). Lists every filter key and whether its values can be looked up.
export async function getFilterList(): Promise<LandPortalResult<LandPortalFilterDefinition[]>> {
  const result = await call<{ filters: LandPortalFilterDefinition[] | null }>('/filter-data/filters');
  return { ...result, data: result.data.filters ?? [] };
}

interface FilterValuesData {
  key: string;
  type: 'county' | 'dictionary';
  values: Record<string, string>;
}

// GET /filter-data/filters/{key}/values (no quota).
// Returns { [key]: values }. County-backed values (cities, ZIP codes) are a sorted list of names. Dictionary values
// (land-use codes, vacancy sources, counties by FIPS) are a flat map of code to label, as the API sends them.
export async function getFilterValues(filter: string, fips?: string) {
  const result = await call<FilterValuesData>(`/filter-data/filters/${encodeURIComponent(filter)}/values`, {
    query: fips ? { fips } : undefined,
  });
  const values = result.data.values ?? {};
  const shaped = result.data.type === 'county' ? Object.keys(values).sort() : values;
  return { ...result, data: { [filter]: shaped } as Record<string, unknown> };
}

/** The parcel at a map point, as the Search & Buy map shows it. */
export interface ParcelAtPoint {
  propertyId: string;
  apn: string;
  owner: string;
  acres: number | null;
  address: string;
  city: string;
  state: string;
  county: string;
  zip: string;
  fips: string;
  /** [longitude, latitude] of the parcel, when Land Portal knows it. */
  location: [number, number] | null;
  /** The parcel's boundary (GeoJSON Polygon or MultiPolygon), for outlining it on the map. */
  boundary: { type: 'Polygon' | 'MultiPolygon'; coordinates: unknown } | null;
}

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const firstOf = (p: Record<string, unknown>, keys: string[]) => {
  for (const k of keys) {
    const v = text(p[k]);
    if (v) return v;
  }
  return '';
};
const num = (v: unknown) => {
  const n = typeof v === 'number' ? v : Number(text(v));
  return Number.isFinite(n) ? n : null;
};

/** Reads a GET /properties/point (or /properties/{id}) Feature into what the map shows. Field names verified live. */
export function parseParcelFeature(feature: { geometry?: { type?: string; coordinates?: unknown } | null; properties?: Record<string, unknown> }): ParcelAtPoint {
  const p = feature.properties ?? {};
  const g = feature.geometry;
  const lat = num(p.latitude);
  const lng = num(p.longitude);
  const acres = num(p.lot_size_acres) ?? num(p.calc_acres);
  return {
    propertyId: firstOf(p, ['property_id']),
    apn: firstOf(p, ['apn', 'parcelnumb']),
    owner: firstOf(p, ['owner_full_name']),
    acres: acres !== null && acres > 0 ? acres : null,
    address: firstOf(p, ['street_address']),
    city: firstOf(p, ['city']),
    state: firstOf(p, ['state']),
    county: firstOf(p, ['county']),
    zip: firstOf(p, ['zip_code', 'zip']),
    fips: firstOf(p, ['fips']),
    location:
      lat !== null && lng !== null
        ? [lng, lat]
        : g?.type === 'Point' && Array.isArray(g.coordinates)
          ? [Number((g.coordinates as number[])[0]), Number((g.coordinates as number[])[1])]
          : null,
    boundary: g && (g.type === 'Polygon' || g.type === 'MultiPolygon') ? { type: g.type, coordinates: g.coordinates } : null,
  };
}

/**
 * GET /properties/point - the parcel containing a map point. Land Portal allows only a few of these a day (about 10 on
 * this account); after that each one is charged to export tokens. Call it only when the user asks. Returns null when
 * there is no parcel there (a "not found" is not charged).
 */
export async function getParcelAtPoint(latitude: number, longitude: number): Promise<{ parcel: ParcelAtPoint | null; requestsLeft: number | null }> {
  try {
    const result = await call<{ geometry?: { type?: string; coordinates?: unknown } | null; properties?: Record<string, unknown> }>('/properties/point', {
      query: { latitude: latitude.toFixed(6), longitude: longitude.toFixed(6) },
    });
    return {
      parcel: parseParcelFeature(result.data),
      requestsLeft: typeof result.meta.requests_left === 'number' ? result.meta.requests_left : null,
    };
  } catch (error) {
    if (error instanceof LandPortalError && error.status === 404) return { parcel: null, requestsLeft: null };
    throw error;
  }
}

export interface LandPortalFilterRequest {
  filters: Record<string, unknown>;
  duplicates?: boolean;
  empty_mailing_addresses?: boolean;
  // Read only the first page, to get the total count without listing every parcel.
  countOnly?: boolean;
}

// The app's filters are keyed by field name, with the counties under "fips". V2 takes a list of filter objects,
// and the counties go in their own field.
export function splitFilters(filters: Record<string, unknown>): { fips: string[]; list: Array<Record<string, unknown>> } {
  const { fips: fipsFilter, ...rest } = filters;
  const fipsValue = (fipsFilter as { value?: unknown } | undefined)?.value;
  const fips = Array.isArray(fipsValue) ? fipsValue.map(String) : typeof fipsValue === 'string' ? [fipsValue] : [];
  const list = Object.entries(rest).map(([key, filter]) => ({ key, ...(filter as Record<string, unknown>) }));
  return { fips, list };
}

// The V2 row names, mapped back to the names the Search & Buy screen reads.
export function toLegacyRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    propertyid: row.property_id,
    fips: row.fips,
    apn: row.apn,
    ownername1full: row.owner_full_name,
    situsfullstreetaddress: row.street_address,
    lotsizeacres: row.lot_size_acres,
  };
}

// POST /filter-data, following page_token until every match is read (capped at MAX_FILTER_ROWS).
// count is the total number of matches, from the first page.
export async function filterProperties(request: LandPortalFilterRequest) {
  const { fips, list } = splitFilters(request.filters);
  // Counties are optional when a drawn area (polygon filter) gives the place; an empty county list is left out.
  const body: Record<string, unknown> = fips.length > 0 ? { fips, filters: list } : { filters: list };
  if (request.duplicates !== undefined) body.duplicates = request.duplicates;
  if (request.empty_mailing_addresses !== undefined) body.empty_mailing_addresses = request.empty_mailing_addresses;

  const rows: Array<Record<string, unknown>> = [];
  let count = 0;
  let meta: LandPortalMeta = {};
  let message: string | undefined;
  let pageToken: string | undefined;
  do {
    const page = await call<{ count: number; properties: Array<Record<string, unknown>> | null; next_page_token?: string }>(
      '/filter-data',
      { method: 'POST', body, query: { page_size: request.countOnly ? 1 : FILTER_PAGE_SIZE, page_token: pageToken } },
    );
    if (pageToken === undefined) {
      count = page.data.count;
      meta = page.meta;
      message = page.message;
    }
    rows.push(...(page.data.properties ?? []).map(toLegacyRow));
    pageToken = page.data.next_page_token || undefined;
  } while (pageToken && !request.countOnly && rows.length < MAX_FILTER_ROWS);

  return { data: { count, properties: rows }, meta, message };
}

// ---------------------------------------------------------------------------
// Skip traces. A bulk order charges one skip-trace token per submitted row when it is created; rows with no match are
// refunded when it finishes. A test-mode order uses simulated data and no tokens.
// ---------------------------------------------------------------------------

export interface SkipTraceOrderRequest {
  json_data: Array<Record<string, string>>;
  // Maps each Land Portal field name to the name of the key in json_data that holds it.
  fields: Record<string, string>;
  // Required by the Land Portal API (400/422 "expected required property emails_trace" when missing).
  emails_trace: boolean;
  test_mode?: boolean;
}

export interface SkipTraceCreated {
  skip_trace_id: string;
  status: string;
  total_rows: number;
  tokens_left: number;
  test_mode: boolean;
}

export interface SkipTraceStatus {
  skip_trace_id: string;
  status: string;
  test_mode: boolean;
  total_rows?: number;
  success_rows?: number;
  no_match_rows?: number;
  failed_rows?: number;
}

// One job in Land Portal's skip-trace list. The download links are temporary.
export interface SkipTraceJob {
  skip_trace_id: string;
  status: string;
  test_mode: boolean;
  total_rows: number;
  success_rows: number;
  no_match_rows: number;
  failed_rows?: number;
  created_at: string;
  updated_at: string;
  download_url?: string;
  xlsx_download_url?: string;
}

// GET /skip-traces, every page, newest first. The account's whole skip-trace history.
export async function listSkipTraceJobs(): Promise<SkipTraceJob[]> {
  const jobs: SkipTraceJob[] = [];
  for (let page = 1; page <= 20; page += 1) {
    const result = await call<{ skip_traces: SkipTraceJob[] | null; pages?: number }>('/skip-traces', { query: { page, page_size: 100 } });
    // A job still processing can omit its counts, so default them to 0 here rather than in every screen.
    jobs.push(...(result.data.skip_traces ?? []).map((j) => ({ ...j, total_rows: j.total_rows ?? 0, success_rows: j.success_rows ?? 0, no_match_rows: j.no_match_rows ?? 0 })));
    if (!result.data.skip_traces?.length || (result.data.pages !== undefined && page >= result.data.pages)) break;
  }
  return jobs;
}

// GET /skip-traces/{id}: a fresh temporary download link for the output file (CSV and Excel).
export async function getSkipTraceLinks(id: string) {
  const result = await call<{ download_url?: string; xlsx_download_url?: string }>(`/skip-traces/${encodeURIComponent(id)}`);
  return { csv: result.data.download_url ?? null, xlsx: result.data.xlsx_download_url ?? null };
}

// POST /skip-traces. Spends skip-trace tokens (none in test mode).
export async function createSkipTrace(request: SkipTraceOrderRequest) {
  return call<SkipTraceCreated>('/skip-traces', { method: 'POST', body: request });
}

// GET /skip-traces/{id}.
export async function getSkipTrace(id: string) {
  return call<SkipTraceStatus>(`/skip-traces/${encodeURIComponent(id)}`);
}

// ---------------------------------------------------------------------------
// Export tasks (CSV). Charges one export row per property. Spends export rows.
// ---------------------------------------------------------------------------

export type ExportTaskStatus = 'queued' | 'processing' | 'completed' | 'failed' | 'stopped';

// The app's export status: task_id is the V2 export_id, file_url is the temporary CSV download link.
export interface LandPortalExportStatus {
  task_id: string;
  status: ExportTaskStatus;
  file_url?: string;
  rows?: number;
  error_message?: string;
}

interface ExportTaskData {
  export_id: string;
  status: ExportTaskStatus;
  download_url?: string;
  rows?: number;
  total_rows?: number;
  error_message?: string;
}

function toExportStatus(data: ExportTaskData): LandPortalExportStatus {
  return {
    task_id: data.export_id,
    status: data.status,
    file_url: data.download_url || undefined,
    rows: data.rows ?? data.total_rows,
    error_message: data.error_message || undefined,
  };
}

// Converts property IDs to integers and drops duplicates. Throws when an ID is not a whole number.
export function propertyIdsAsIntegers(ids: Array<string | number>): number[] {
  const out = new Set<number>();
  for (const id of ids) {
    const value = typeof id === 'number' ? id : Number(String(id).trim());
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new LandPortalError(`Property ID "${id}" is not a whole number.`, 0, null);
    }
    out.add(value);
  }
  return [...out];
}

// POST /exports. The row balance is charged when the task is created (meta.rows_left is what remains).
// idempotencyKey: the same key for the same selection (the hash of its sorted property IDs), so a retried or repeated
// submission of that selection is not charged again.
export async function createExport(_fips: Array<string | number>, propertyid: Array<string | number>, idempotencyKey?: string) {
  const result = await call<ExportTaskData>('/exports', {
    method: 'POST',
    // V2 takes property IDs as whole numbers. Values that are not whole numbers are rejected here, before the request.
    body: { export_type: 'property_csv', property_ids: propertyIdsAsIntegers(propertyid) },
    idempotencyKey: idempotencyKey ? idempotencyKey.slice(0, 255) : undefined,
  });
  return {
    ...result,
    data: { task_id: result.data.export_id, export_tokens_left: result.meta.rows_left ?? 0, message: result.message ?? '' },
  };
}

// GET /exports/{export_id}
export async function getExportStatus(taskId: string) {
  const result = await call<ExportTaskData>(`/exports/${encodeURIComponent(taskId)}`);
  return { ...result, data: toExportStatus(result.data) };
}

// ---------------------------------------------------------------------------
// Mapping into NextCrest property fields
// ---------------------------------------------------------------------------

// Fields from a Land Portal property (legacy names) that map onto the app's Property record.
export interface LandPortalProperty {
  propertyid: number;
  apn?: string;
  situsfullstreetaddress?: string;
  situscity?: string;
  situszip5?: string;
  situsstate?: string;
  situscounty?: string;
  legaldescription?: string;
  ownername1full?: string;
  owner1firstname?: string;
  owner1lastname?: string;
  mailingfullstreetaddress?: string;
  [extraField: string]: unknown;
}

// Fields from a Land Portal property that map onto the app's Property record.
// Fields the API did not return are left out, not set to null.
export interface LandPortalPropertyFields {
  source: 'land_portal';
  originalSourceId: string;
  state?: string;
  county?: string;
  city?: string;
  zipCode?: string;
  address?: string;
  legalDescription?: string;
  ownerName?: string;
  mailingAddress?: string;
}

function clean(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

export function toPropertyFields(property: LandPortalProperty): LandPortalPropertyFields {
  const splitName = [clean(property.owner1firstname), clean(property.owner1lastname)].filter(Boolean).join(' ');
  const owner = clean(property.ownername1full) ?? (splitName || undefined);

  const fields: LandPortalPropertyFields = {
    source: 'land_portal',
    originalSourceId: String(property.propertyid),
    state: clean(property.situsstate),
    county: clean(property.situscounty),
    city: clean(property.situscity),
    zipCode: clean(property.situszip5),
    address: clean(property.situsfullstreetaddress),
    legalDescription: clean(property.legaldescription),
    ownerName: owner,
    mailingAddress: clean(property.mailingfullstreetaddress),
  };

  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as LandPortalPropertyFields;
}
