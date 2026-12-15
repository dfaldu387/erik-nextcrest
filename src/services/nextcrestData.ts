import type { NotificationInput } from '@/lib/notifications';
import type { ActivityEvent, DataResult, LandRecord, Market } from '@/data/types';
import { supabase } from '@/lib/supabase';
import {
  type ExportedProperty,
  type PropertyExportRow,
  type PropertyRow,
  type PropertySearchRow,
  toExportedProperty,
  toLandRecord,
  toLandRecordFromSearch,
} from '@/lib/propertyRecords';
import { marketLabel } from '@/lib/metrics';
import { normalizePhone } from '@/lib/campaignExport';
import { DEFAULT_FOLLOW_UP_RULES, getFollowUpRules, setFollowUpRules, type FollowUpRules } from '@/lib/followUp';
import { buildResumePhones, chunk, type PropertyInsert } from '@/lib/importCommit';
import { parseCsv } from '@/lib/csv';
import { autoMap } from '@/lib/autoMap';
import type { Mapping } from '@/lib/importMapping';
import type { BatchFile } from '@/lib/importReview';
import { readImportFile, readImportManifest, saveImportFiles } from '@/lib/importFiles';
import { finishedStatus } from '@/lib/importResume';
import type { PhoneLink } from '@/lib/phones';
import type { MarketingRow } from '@/lib/marketingHistory';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { InboxFilters } from '@/lib/inboxFilters';
import { isTransientError, runQueue, withRetry } from '@/lib/insertQueue';
import { ratePerSecond } from '@/lib/importTiming';
import { IMPORT_STAGES } from '@/lib/importStages';
import { fetchAllPages } from '@/lib/pagedRows';

// Single data boundary for the UI. Screens call these functions and never query the database directly.
// Reads go through the browser client, so row-level security applies: a visitor who is not signed in
// sees no rows.

const PAGE_SIZE = 1000;
const PROPERTY_PAGE_SIZE = 100; // properties per request; small pages keep each query under the database timeout

function wrap<T>(data: T, source: DataResult<T>['source']): Promise<DataResult<T>> {
  return Promise.resolve({ data, source, fetchedAt: new Date().toISOString() });
}

// PostgREST returns at most 1000 rows per request, and offset paging gets slower with every page: past about 8,800 rows
// the deep pages timed out (HTTP 500). So the table is read by primary key instead. The id space is split into 16 parts
// by the first hex digit of the id, and each part is read page by page with "id greater than the last id seen", which
// uses the primary key index whatever the depth. Parts are read a few at a time so the small startup requests are not
// queued behind them.
const PROPERTY_PARTS_AT_ONCE = 3;
const PROPERTY_SELECT =
  'id,internal_id,owner_key,apn_raw,state,county,zip_code,acreage,owner_name,owner_type,marketing_status,total_contacts,last_contacted_at,first_acquired_at,created_at,property_owners(phone_numbers),property_phones(position,phone_numbers(phone_number,line_type))';

// Lowest id and highest id (exclusive) of one part, for hex digit d (0-15). The last part has no upper bound.
function propertyPartBounds(d: number): { lower: string; upper: string | null } {
  const at = (digit: number) => `${digit.toString(16)}0000000-0000-0000-0000-000000000000`;
  return { lower: at(d), upper: d < 15 ? at(d + 1) : null };
}

// Reads one part from start to end in id order. onRows is called with each page as it arrives.
async function fetchPropertyPart(d: number, onRows?: (rows: PropertyRow[]) => void): Promise<PropertyRow[]> {
  if (!supabase) return [];
  const client = supabase;
  const { lower, upper } = propertyPartBounds(d);
  const out: PropertyRow[] = [];
  let last: string | null = null;
  for (;;) {
    // A page that times out on a busy database is tried once more after a wait, so one slow page does not fail the whole
    // list. Only once: repeated retries from every open tab kept a struggling database from recovering.
    const { data, error } = await withRetry(
      () => {
        let query = client.from('properties').select(PROPERTY_SELECT).order('id').limit(PROPERTY_PAGE_SIZE);
        query = last === null ? query.gte('id', lower) : query.gt('id', last);
        if (upper !== null) query = query.lt('id', upper);
        return query;
      },
      1,
      2000,
    );
    if (error) throw new Error(`Could not load properties: ${error.message}`);
    const page = (data ?? []) as unknown as PropertyRow[];
    out.push(...page);
    onRows?.(page);
    if (page.length < PROPERTY_PAGE_SIZE) return out;
    last = page[page.length - 1].id;
  }
}

// Reads every property. Parts are read PROPERTY_PARTS_AT_ONCE at a time; onChunk is called with each page as it arrives.
// The result is sorted by id, as before.
async function fetchAllProperties(onChunk?: (rows: PropertyRow[]) => void): Promise<PropertyRow[]> {
  if (!supabase) return [];
  const parts = Array.from({ length: 16 }, (_, d) => d);
  const rows: PropertyRow[] = [];
  await runQueue(parts, PROPERTY_PARTS_AT_ONCE, async (d) => {
    rows.push(...(await fetchPropertyPart(d, onChunk)));
  });
  rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return rows;
}

// One property, with the same fields the list uses. The property page reads this instead of the whole list.
export async function getPropertyRecord(id: string): Promise<LandRecord | null> {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('properties')
    .select(
      'id,internal_id,owner_key,apn_raw,state,county,zip_code,acreage,owner_name,owner_type,marketing_status,total_contacts,last_contacted_at,first_acquired_at,created_at,property_owners(phone_numbers),property_phones(position,phone_numbers(phone_number,line_type))',
    )
    .eq('id', id)
    .maybeSingle();
  if (error) throw new Error(`Could not load the property: ${error.message}`);
  if (!data) return null;
  const row = data as unknown as PropertyRow;
  const { data: owner, error: ownerError } = row.owner_key
    ? await supabase.from("owners").select("verification").eq("owner_key", row.owner_key).maybeSingle()
    : { data: null, error: null };
  if (ownerError) throw new Error(`Could not load the owner status: ${ownerError.message}`);
  const verification = owner?.verification === "unverified" ? undefined : (owner?.verification as LandRecord["ownerVerification"] | undefined);
  return toLandRecord(row, verification);
}

// The county's market id and name, built in the database from the county's properties (migration 040).
export async function getCountyMarket(state: string, county: string): Promise<{ id: string; name: string } | null> {
  if (!supabase) return null;
  const { data, error } = await supabase.rpc('property_county_summary', { p_state: state, p_county: county });
  if (error) throw new Error(`Could not load the county: ${error.message}`);
  const summary = data as { total: number; min_acres: number | null; max_acres: number | null; first_acquired: string | null } | null;
  if (!summary || !summary.total || summary.min_acres === null || summary.max_acres === null || !summary.first_acquired) return null;
  return marketLabel(state, county, Math.floor(summary.min_acres), Math.ceil(summary.max_acres), summary.first_acquired, Number(summary.total));
}

let recordsCache: Promise<LandRecord[]> | null = null;

// The records loaded so far, while the full load is still running. Pages that only display data may show these right
// away; anything that exports, checks duplicates or changes records waits for the complete list (getRecords).
export interface RecordProgress {
  records: LandRecord[];
  complete: boolean;
  fetchedAt: string;
}

let recordProgress: RecordProgress = { records: [], complete: false, fetchedAt: new Date(0).toISOString() };
const recordProgressListeners = new Set<() => void>();

function setRecordProgress(next: Omit<RecordProgress, 'fetchedAt'>): void {
  recordProgress = { ...next, fetchedAt: new Date().toISOString() };
  for (const listener of recordProgressListeners) listener();
}

export function subscribeRecordProgress(listener: () => void): () => void {
  recordProgressListeners.add(listener);
  return () => {
    recordProgressListeners.delete(listener);
  };
}

export function getRecordProgress(): RecordProgress {
  return recordProgress;
}

// Called when the signed-in user changes, so rows loaded for one user are not shown to another.
export function clearRecordsCache(): void {
  recordsCache = null;
  setRecordProgress({ records: [], complete: false });
}

// Owner statuses (verified / likely) for the owners that have one. Unverified owners are not stored in the list, so the
// list stays small. Read in pages, in case many owners are verified later.
async function fetchOwnerVerifications(): Promise<Map<string, LandRecord["ownerVerification"]>> {
  const out = new Map<string, LandRecord["ownerVerification"]>();
  if (!supabase) return out;
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("owners")
      .select("owner_key,verification")
      .neq("verification", "unverified")
      .order("owner_key")
      .range(from, from + 999);
    if (error) throw new Error(`Could not load owner verification: ${error.message}`);
    for (const row of data ?? []) out.set(row.owner_key as string, row.verification as LandRecord["ownerVerification"]);
    if ((data ?? []).length < 1000) return out;
  }
}

async function loadRecords(): Promise<LandRecord[]> {
  if (!recordsCache) {
    const mapped: LandRecord[] = [];
    setRecordProgress({ records: [], complete: false });
    recordsCache = (async () => {
      // Owner statuses first, so every record carries the verified status the export uses.
      const verifications = await fetchOwnerVerifications();
      await fetchAllProperties((chunk) => {
        mapped.push(...chunk.map((row) => toLandRecord(row, verifications.get(row.owner_key ?? ""))));
        setRecordProgress({ records: [...mapped], complete: false });
      });
      setRecordProgress({ records: mapped, complete: true });
      return mapped;
    })();
    // Do not keep a failed load: the next request should try again.
    recordsCache.catch(() => {
      recordsCache = null;
    });
  }
  return recordsCache;
}

// The follow-up rules set on the Settings page (migration 036). Loaded before the records, so the statuses use them.
export async function loadFollowUpRules(): Promise<FollowUpRules> {
  if (!supabase) return getFollowUpRules();
  try {
    const { data, error } = await supabase.from('sc_follow_up_rules').select('quiet_days,max_contacts,rehit_days').eq('id', 1).maybeSingle();
    if (error || !data) return getFollowUpRules();
    const rules: FollowUpRules = { quietDays: data.quiet_days as number, maxContacts: data.max_contacts as number, rehitDays: data.rehit_days as number };
    setFollowUpRules(rules);
    return rules;
  } catch {
    return getFollowUpRules();
  }
}

/** Saves new follow-up rules. Only an admin's change is saved (the database checks the role); anyone else gets a message. */
export async function saveFollowUpRules(rules: FollowUpRules): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!supabase) return { ok: false, message: 'NextCrest is not connected to its database.' };
  const { data, error } = await supabase
    .from('sc_follow_up_rules')
    .update({ quiet_days: rules.quietDays, max_contacts: rules.maxContacts, rehit_days: rules.rehitDays, updated_at: new Date().toISOString() })
    .eq('id', 1)
    .select('id');
  if (error) return { ok: false, message: `The rules could not be saved: ${error.message}` };
  if (!data || data.length === 0) return { ok: false, message: 'Only an admin can change the follow-up rules.' };
  setFollowUpRules(rules);
  return { ok: true };
}

export { DEFAULT_FOLLOW_UP_RULES };

export async function getRecords(): Promise<DataResult<LandRecord[]>> {
  await loadFollowUpRules();
  const records = await loadRecords();
  return wrap(records, supabase ? 'supabase' : 'none');
}

/**
 * Sets the labels of one conversation in NextCrest only (set_conversation_labels_local, migration 057).
 * SmarterContact is not changed. The sync keeps these labels instead of SmarterContact's.
 */
export async function setConversationLabelsLocal(contactId: string, labels: string[]): Promise<string[]> {
  if (!supabase) throw new Error('NextCrest is not connected to its database.');
  const { data, error } = await supabase.rpc('set_conversation_labels_local', { p_contact_id: contactId, p_labels: labels });
  if (error) throw new Error(`Labels were not saved: ${error.message}`);
  return (data ?? []) as string[];
}

function chunked<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * The SmarterContact labels of each property: the labels of every conversation linked to it (sc_conversation_properties).
 * Properties with no labelled conversation are left out of the result.
 */
export async function getPropertyLabels(propertyIds: string[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  if (!supabase || propertyIds.length === 0) return out;
  const client = supabase;

  const links: { property_id: string; contact_id: string }[] = [];
  for (const part of chunked(propertyIds, 100)) {
    const { data, error } = await client.from('sc_conversation_properties').select('property_id,contact_id').in('property_id', part);
    if (error) throw new Error(`Could not load property labels: ${error.message}`);
    links.push(...((data ?? []) as { property_id: string; contact_id: string }[]));
  }

  const labelsByContact = new Map<string, string[]>();
  const contactIds = [...new Set(links.map((l) => l.contact_id))];
  for (const part of chunked(contactIds, 100)) {
    const { data, error } = await client.from('smartercontact_conversations').select('contact_id,labels').in('contact_id', part);
    if (error) throw new Error(`Could not load property labels: ${error.message}`);
    for (const row of (data ?? []) as { contact_id: string; labels: string[] | null }[]) {
      labelsByContact.set(row.contact_id, row.labels ?? []);
    }
  }

  for (const link of links) {
    const labels = labelsByContact.get(link.contact_id) ?? [];
    if (labels.length === 0) continue;
    out[link.property_id] = [...new Set([...(out[link.property_id] ?? []), ...labels])].sort();
  }
  return out;
}

// SmarterContact account ids of the given properties: the account stored on the property (migration 093), plus any
// account whose conversations are linked to it.
export async function getPropertyAccounts(propertyIds: string[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  if (!supabase || propertyIds.length === 0) return out;
  const client = supabase;

  for (const part of chunked(propertyIds, 100)) {
    const { data, error } = await client.from('properties').select('id,account_id').in('id', part);
    if (error) throw new Error(`Could not load property accounts: ${error.message}`);
    for (const row of (data ?? []) as { id: string; account_id: string | null }[]) {
      if (row.account_id) out[row.id] = [row.account_id];
    }
  }

  const links: { property_id: string; contact_id: string }[] = [];
  for (const part of chunked(propertyIds, 100)) {
    const { data, error } = await client.from('sc_conversation_properties').select('property_id,contact_id').in('property_id', part);
    if (error) throw new Error(`Could not load property accounts: ${error.message}`);
    links.push(...((data ?? []) as { property_id: string; contact_id: string }[]));
  }

  const accountByContact = new Map<string, string>();
  const contactIds = [...new Set(links.map((l) => l.contact_id))];
  for (const part of chunked(contactIds, 100)) {
    const { data, error } = await client.from('smartercontact_conversations').select('contact_id,account_id').in('contact_id', part);
    if (error) throw new Error(`Could not load property accounts: ${error.message}`);
    for (const row of (data ?? []) as { contact_id: string; account_id: string | null }[]) {
      if (row.account_id) accountByContact.set(row.contact_id, row.account_id);
    }
  }

  for (const link of links) {
    const account = accountByContact.get(link.contact_id);
    if (!account) continue;
    out[link.property_id] = [...new Set([...(out[link.property_id] ?? []), account])].sort();
  }
  for (const id of Object.keys(out)) out[id] = [...new Set(out[id])].sort();
  return out;
}

const EXPORT_PAGE_SIZE = 1000;

/**
 * Every property matching the query (filters, search and account), up to cap.
 * Read with export_properties_page (migration 085) in id order, "after the last id seen", so each page costs the same.
 * The old offset paging through search_properties timed out on deep pages and returned HTTP 500.
 * The result is in id order; the caller sorts if it needs another order.
 */
export async function exportProperties(
  query: Omit<PropertyQuery, 'page' | 'pageSize' | 'sort' | 'dir'>,
  cap = 100000,
  onProgress?: (loaded: number) => void,
): Promise<ExportedProperty[]> {
  if (!supabase) throw new Error('NextCrest is not connected to its database.');
  const client = supabase;
  const rows: ExportedProperty[] = [];
  let after: string | null = null;
  while (rows.length < cap) {
    const { data, error } = await withRetry(
      () =>
        client.rpc('export_properties_page', {
          p_search: query.search.trim() || null,
          p_status: query.status || null,
          p_state: query.state || null,
          p_county: query.county || null,
          p_zips: query.zips && query.zips.length > 0 ? query.zips : null,
          p_account_id: query.accountId || null,
          p_after: after,
          p_limit: EXPORT_PAGE_SIZE,
        }),
      3,
      1000,
    );
    if (error) {
      if (error.code === 'PGRST202') throw new Error('The export needs a database update (migration 085) that has not been applied yet.');
      if (error.code === '57014') throw new Error('The database took too long on this export. Narrow it with a state or county filter and try again.');
      throw new Error(`The export could not be completed: ${error.message}`);
    }
    const page = ((data ?? []) as PropertyExportRow[]).map(toExportedProperty);
    rows.push(...page);
    onProgress?.(rows.length);
    if (page.length < EXPORT_PAGE_SIZE) break;
    after = page[page.length - 1].id;
  }
  return rows.slice(0, cap);
}

// The property ids of one SmarterContact account (account_property_ids, migration 052), read in pages of 1000.
export async function getAccountPropertyIds(accountId: string): Promise<Set<string>> {
  const ids = new Set<string>();
  if (!supabase) return ids;
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase.rpc('account_property_ids', { p_account_id: accountId }).range(from, from + pageSize - 1);
    if (error) throw new Error(`Could not load this account's properties: ${error.message}`);
    const rows = (data ?? []) as string[];
    for (const id of rows) ids.add(id);
    if (rows.length < pageSize) break;
  }
  return ids;
}

// One row per county from get_market_summary() (migration 095). The figures are the same as buildMarkets() in
// src/lib/metrics.ts; the database does the counting, so the page does not download every property.
interface MarketSummaryRow {
  state: string;
  county: string;
  record_count: number;
  acres_min: number;
  acres_max: number;
  purchased_at: string;
  total_contacts: number | string;
  contacted_count: number;
  responded_count: number;
  since_contact_count: number;
  max_days_in_window: number | null;
}

export async function getMarkets(): Promise<DataResult<Market[]>> {
  if (!supabase) return wrap([], 'none');
  const { data, error } = await supabase.rpc('get_market_summary');
  if (error) throw new Error(`Could not load markets: ${error.message}`);
  const now = Date.now();
  const markets = ((data ?? []) as MarketSummaryRow[]).map((row): Market => {
    const count = row.record_count;
    const label = marketLabel(row.state, row.county, row.acres_min, row.acres_max, row.purchased_at, count);
    // Same 90-day rule as buildMarkets(): no contact yet = 90; nothing inside the window = due now; else the gap.
    const nextRehitDays =
      row.since_contact_count === 0 ? 90 : row.max_days_in_window === null ? 0 : 90 - row.max_days_in_window;
    return {
      id: label.id,
      name: label.name,
      state: row.state,
      county: row.county,
      acreRange: `${row.acres_min}-${row.acres_max}ac`,
      ownership: '10yr',
      purchasedAt: row.purchased_at,
      recordCount: count,
      avgContacts: Math.round((Number(row.total_contacts) / count) * 10) / 10,
      responseRate: row.contacted_count ? Math.round((row.responded_count / row.contacted_count) * 100) : 0,
      contactedShare: Math.round((row.contacted_count / count) * 100),
      nextRehitAt: new Date(now + nextRehitDays * 24 * 60 * 60 * 1000).toISOString(),
    };
  });
  return wrap(markets, 'supabase');
}

export type PropertySort = 'apn' | 'owner' | 'county' | 'acres' | 'status' | 'times' | 'last';

export interface PropertyQuery {
  search: string;
  status: string;
  state: string;
  county: string;
  zips?: string[]; // 5-digit ZIP codes; missing or empty means no ZIP filter
  sort: PropertySort;
  dir: 'asc' | 'desc';
  page: number; // 1-based
  pageSize: number;
  accountId?: string | null; // SmarterContact account; only its linked properties. Missing means all properties.
}

export interface PropertyPage {
  rows: LandRecord[];
  total: number;
}

// One page of properties. Search, filters, sorting and paging all run in the database
// (search_properties in supabase/migrations/007_properties_search.sql).
export async function searchProperties(query: PropertyQuery): Promise<PropertyPage> {
  if (!supabase) return { rows: [], total: 0 };
  const { data, error } = await supabase.rpc('search_properties', {
    p_search: query.search.trim() || null,
    p_status: query.status || null,
    p_state: query.state || null,
    p_county: query.county || null,
    p_zips: query.zips && query.zips.length > 0 ? query.zips : null,
    p_sort: query.sort,
    p_dir: query.dir,
    p_limit: query.pageSize,
    p_offset: (query.page - 1) * query.pageSize,
    // Sent only when an account is chosen, so the list keeps working before migration 050 is applied.
    ...(query.accountId ? { p_account_id: query.accountId } : {}),
  });
  if (error) throw new Error(`Could not load properties: ${error.message}`);
  const rows = (data ?? []) as PropertySearchRow[];
  return {
    rows: rows.map(toLandRecordFromSearch),
    total: rows.length > 0 ? Number(rows[0].total_count) : 0,
  };
}

export interface PropertyFilterOptions {
  total: number;
  places: { state: string; county: string }[];
  zips: { state: string; county: string; zip: string }[];
}

// Counts, state/county pairs and state/county/ZIP triples for the filter dropdowns (property_filter_options, migrations 007 and 019).
export async function getPropertyFilterOptions(): Promise<PropertyFilterOptions> {
  if (!supabase) return { total: 0, places: [], zips: [] };
  const { data, error } = await supabase.rpc('property_filter_options');
  if (error) throw new Error(`Could not load property filters: ${error.message}`);
  const value = (data ?? {}) as {
    total?: number;
    places?: { state: string; county: string }[];
    zips?: { state: string; county: string; zip: string }[];
  };
  return { total: Number(value.total ?? 0), places: value.places ?? [], zips: value.zips ?? [] };
}

// ---------- Inbox (SmarterContact Messenger folders, migration 021) ----------

export type InboxFolderKey = 'all' | 'unread' | 'missed_calls' | 'unreplied' | 'awaiting_reply' | 'opted_out' | 'deleted';

export const INBOX_FOLDER_OPTIONS: { key: InboxFolderKey; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'unread', label: 'Unread' },
  { key: 'missed_calls', label: 'Missed calls' },
  { key: 'unreplied', label: 'Unreplied' },
  { key: 'awaiting_reply', label: 'Awaiting reply' },
  { key: 'opted_out', label: 'Opted out' },
  { key: 'deleted', label: 'Deleted' },
];

export interface InboxRecord {
  contactId: string;
  /** The SmarterContact account the conversation belongs to ('primary', or the id of another account such as Z). */
  accountId: string;
  /** The matched property's own address (never the owner's mailing address). Empty when unknown or not matched. */
  propertyAddress: string;
  propertyCity: string;
  propertyState: string;
  propertyZip: string;
  name: string;
  email: string;
  phone: string;
  folders: InboxFolderKey[];
  propertyId: string | null;
  lastMessage: string | null;
  lastMessageAt: string | null;
  lastDirection: string | null;
  labels: string[];
  /** How many properties the conversation is linked to (the owner's properties on the same phone or owner key). */
  propertyCount: number;
  /** The owner name of the linked property, used when the conversation has no name. */
  ownerName: string;
}

export type InboxSortKey = 'name' | 'last_message' | 'last_message_at';

export interface InboxQuery {
  folder: InboxFolderKey;
  search: string;
  filters: InboxFilters;
  sortKey: InboxSortKey;
  sortDir: 'asc' | 'desc';
  page: number; // 1-based
  pageSize: number;
  /** The SmarterContact account to show. Missing or null means all accounts. */
  accountId?: string | null;
}

// The matched property's own (situs) address comes along with each conversation, never the owner's mailing address.
const INBOX_COLUMNS = 'contact_id,account_id,name,email,phone,folders,property_id,property_count,last_message,last_message_at,last_direction,labels';
const INBOX_SELECT = `${INBOX_COLUMNS},property:properties(address,city,state,zip_code,owner_name)`;
// With a state filter the property must exist and be in one of the states, so the join becomes an inner join.
const INBOX_SELECT_BY_STATE = `${INBOX_COLUMNS},property:properties!inner(address,city,state,zip_code,owner_name)`;

// A Postgres text[] literal, with each value quoted and escaped.
function pgTextArray(values: string[]): string {
  return `{${values.map((v) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`;
}

// Local midnight at the start of a calendar day (YYYY-MM-DD), as an instant.
function localDayStart(day: string, addDays = 0): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d + addDays).toISOString();
}

// The folder, search, Filter contacts choices and sort, applied to one query on smartercontact_conversations.
function inboxRequest(query: Omit<InboxQuery, 'page' | 'pageSize'>) {
  if (!supabase) return null;
  const f = query.filters;
  const byState = (f.states ?? []).length > 0;
  let request = supabase
    .from('smartercontact_conversations')
    .select(byState ? INBOX_SELECT_BY_STATE : INBOX_SELECT, { count: 'exact' })
    .contains('folders', [query.folder]);
  // The account chosen in the header limits everything; the Account filter narrows further within it.
  if (query.accountId) request = request.eq('account_id', query.accountId);
  if ((f.accountIds ?? []).length > 0) request = request.in('account_id', f.accountIds);
  if (byState) request = request.in('property.state', f.states.map((s) => s.toUpperCase()));

  const term = query.search.trim().replace(/[%,()*]/g, ' ').trim();
  if (term) request = request.or(`name.ilike.%${term}%,phone.ilike.%${term}%`);

  if (f.includeLabels.length > 0) {
    request = f.includeMode === 'all' ? request.contains('labels', f.includeLabels) : request.overlaps('labels', f.includeLabels);
  }
  if (f.excludeLabels.length > 0) {
    // Exclude contacts with any of the labels, or (mode all) only those that have every one of them.
    request =
      f.excludeMode === 'all'
        ? request.not('labels', 'cs', pgTextArray(f.excludeLabels))
        : request.not('labels', 'ov', pgTextArray(f.excludeLabels));
  }
  if (f.responseFrom) request = request.gte('last_message_at', localDayStart(f.responseFrom));
  if (f.responseTo) request = request.lt('last_message_at', localDayStart(f.responseTo, 1));
  if (f.areaCodes.length > 0) request = request.or(f.areaCodes.map((code) => `phone.like.${code}*`).join(','));
  if (f.propertyMatch === 'matched') request = request.not('property_id', 'is', null);
  if (f.propertyMatch === 'unmatched') request = request.is('property_id', null);
  if (f.minProperties > 0) request = request.gte('property_count', f.minProperties);

  const column = query.sortKey;
  return request.order(column, { ascending: query.sortDir === 'asc', nullsFirst: false }).order('name', { ascending: true });
}

function toInboxRecord(row: Record<string, unknown>): InboxRecord {
  const property = (row.property ?? null) as {
    address: string | null;
    city: string | null;
    state: string | null;
    zip_code: string | null;
    owner_name: string | null;
  } | null;
  return {
    contactId: row.contact_id as string,
    accountId: (row.account_id as string | null) ?? 'primary',
    propertyAddress: property?.address ?? '',
    propertyCity: property?.city ?? '',
    propertyState: property?.state ?? '',
    propertyZip: property?.zip_code ?? '',
    name: (row.name as string) ?? '',
    email: (row.email as string | null) ?? '',
    phone: (row.phone as string | null) ?? '',
    folders: (row.folders as InboxFolderKey[]) ?? [],
    propertyId: (row.property_id as string | null) ?? null,
    lastMessage: (row.last_message as string | null) ?? null,
    lastMessageAt: (row.last_message_at as string | null) ?? null,
    lastDirection: (row.last_direction as string | null) ?? null,
    labels: (row.labels as string[] | null) ?? [],
    propertyCount: Number(row.property_count ?? 0),
    ownerName: property?.owner_name ?? '',
  };
}

export interface ThreadMessage {
  id: string;
  direction: 'incoming' | 'outgoing';
  type: string;
  content: string;
  status: string | null;
  source: string | null;
  fromNumber: string | null;
  toNumber: string | null;
  attachmentCount: number;
  attachments: { index: number; contentType: string; url: string }[];
  createdAt: string;
}

// The stored messages of one conversation, oldest first (migration 026, filled by --inbox-messages).
export async function getConversationMessages(contactId: string): Promise<ThreadMessage[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from('smartercontact_messages')
    .select('message_id,direction,type,content,status,source,from_number,to_number,attachment_count,attachments,created_at')
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true })
    .limit(500);
  if (error) throw new Error(`Could not load messages: ${error.message}`);
  return ((data ?? []) as Record<string, unknown>[]).map((row) => ({
    id: row.message_id as string,
    direction: row.direction as 'incoming' | 'outgoing',
    type: (row.type as string) ?? 'sms',
    content: (row.content as string) ?? '',
    status: (row.status as string | null) ?? null,
    source: (row.source as string | null) ?? null,
    fromNumber: (row.from_number as string | null) ?? null,
    toNumber: (row.to_number as string | null) ?? null,
    attachmentCount: (row.attachment_count as number) ?? 0,
    attachments: ((row.attachments as { index?: number; content_type?: string; url?: string }[] | null) ?? [])
      .filter((a) => !!a.url)
      .map((a, position) => ({ index: a.index ?? position, contentType: a.content_type ?? 'application/octet-stream', url: a.url as string })),
    createdAt: row.created_at as string,
  }));
}

export interface PropertySummary {
  id: string;
  apn: string;
  owner: string;
  county: string;
  state: string;
  acres: number | null;
  marketingStatus: string | null;
  totalContacts: number;
  lastContactedAt: string | null;
}

// The property record details for a set of property IDs (keyed by ID), used by the follow-up list.
export async function getPropertySummaries(ids: string[]): Promise<Record<string, PropertySummary>> {
  const out: Record<string, PropertySummary> = {};
  if (!supabase || ids.length === 0) return out;
  const { data, error } = await supabase
    .from('properties')
    .select('id,apn_raw,internal_id,owner_name,county,state,acreage,marketing_status,total_contacts,last_contacted_at')
    .in('id', ids);
  if (error) throw new Error(`Could not load property records: ${error.message}`);
  for (const row of (data ?? []) as Record<string, unknown>[]) {
    const id = row.id as string;
    out[id] = {
      id,
      apn: (row.apn_raw as string | null) ?? (row.internal_id as string) ?? '',
      owner: (row.owner_name as string | null) ?? '',
      county: (row.county as string | null) ?? '',
      state: (row.state as string | null) ?? '',
      acres: row.acreage === null || row.acreage === undefined ? null : Number(row.acreage),
      marketingStatus: (row.marketing_status as string | null) ?? null,
      totalContacts: Number(row.total_contacts ?? 0),
      lastContactedAt: (row.last_contacted_at as string | null) ?? null,
    };
  }
  return out;
}

// ---------------------------------------------------------------- Campaign performance (migration 089)

export interface CampaignPerformance {
  campaignId: string;
  name: string;
  fileName: string | null;
  platform: string | null;
  accountId: string | null;
  states: string[];
  counties: string[];
  startedAt: string | null;
  lastSentAt: string | null;
  lastReplyAt: string | null;
  lastSyncedAt: string | null;
  leadsTargeted: number;
  textsSent: number;
  replies: number;
  wrongNumbers: number;
  optOuts: number;
}

/** Reply rate as defined with the client: replies received ÷ messages sent × 100. Null when nothing was sent. */
export function replyRate(replies: number, sent: number): number | null {
  if (sent <= 0) return null;
  return Math.round((replies / sent) * 1000) / 10;
}

export async function getCampaignPerformance(accountId: string | null, since: string | null): Promise<CampaignPerformance[]> {
  if (!supabase) throw new Error('NextCrest is not connected to its database.');
  const client = supabase;
  const { data, error } = await withRetry(() => client.rpc('campaign_performance', { p_account_id: accountId, p_since: since }), 2, 1000);
  if (error) {
    if (error.code === 'PGRST202') throw new Error('Campaign performance needs a database update (migration 089) that has not been applied yet.');
    if (error.code === '57014') throw new Error('The database took too long. Choose a shorter period or one account.');
    throw new Error(`Campaign performance could not be loaded: ${error.message}`);
  }
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    campaignId: r.campaign_id as string,
    name: (r.campaign_name as string) ?? '',
    fileName: (r.file_name as string | null) ?? null,
    platform: (r.platform as string | null) ?? null,
    accountId: (r.account_id as string | null) ?? null,
    states: (r.states as string[] | null) ?? [],
    counties: (r.counties as string[] | null) ?? [],
    startedAt: (r.started_at as string | null) ?? null,
    lastSentAt: (r.last_sent_at as string | null) ?? null,
    lastReplyAt: (r.last_reply_at as string | null) ?? null,
    lastSyncedAt: (r.last_synced_at as string | null) ?? null,
    leadsTargeted: Number(r.leads_targeted ?? 0),
    textsSent: Number(r.texts_sent ?? 0),
    replies: Number(r.replies ?? 0),
    wrongNumbers: Number(r.wrong_numbers ?? 0),
    optOuts: Number(r.opt_outs ?? 0),
  }));
}

// ---------------------------------------------------------------- Data refresh and re-skip (migration 088)

export type RefreshNeed = 'any' | 'data' | 'skip' | 'never_skipped' | 'wrong_number';

export interface RefreshSummary {
  days: number;
  total: number;
  dataStale: number;
  skipStale: number;
  neverSkipped: number;
  wrongNumber: number;
}

export interface RefreshRecord {
  id: string;
  apn: string;
  ownerName: string;
  ownerKey: string | null;
  state: string;
  county: string;
  propertyAddress: string;
  propertyCity: string;
  zip: string;
  mailingAddress: string;
  mailingCity: string;
  mailingState: string;
  mailingZip: string;
  dataSource: string;
  lastDataUpdate: string | null;
  lastSkipTracedAt: string | null;
  lastSkipTraceProvider: string | null;
  phoneCount: number;
  wrongNumberCount: number;
  marketingStatus: string | null;
  needs: Exclude<RefreshNeed, 'any'>[];
}

const MIGRATION_088_MISSING = 'This page needs a database update (migration 088) that has not been applied yet.';

export async function getRefreshSummary(days?: number): Promise<RefreshSummary> {
  if (!supabase) throw new Error('NextCrest is not connected to its database.');
  const { data, error } = await supabase.rpc('refresh_summary', { p_days: days ?? null });
  if (error) throw new Error(error.code === 'PGRST202' ? MIGRATION_088_MISSING : `Could not count records to refresh: ${error.message}`);
  const s = data as Record<string, number>;
  return {
    days: Number(s.days),
    total: Number(s.total),
    dataStale: Number(s.data_stale),
    skipStale: Number(s.skip_stale),
    neverSkipped: Number(s.never_skipped),
    wrongNumber: Number(s.wrong_number),
  };
}

function toRefreshRecord(r: Record<string, unknown>): RefreshRecord {
  const s = (v: unknown) => ((v as string | null) ?? '').trim();
  return {
    id: r.id as string,
    apn: s(r.apn),
    ownerName: s(r.owner_name),
    ownerKey: (r.owner_key as string | null) ?? null,
    state: s(r.state),
    county: s(r.county),
    propertyAddress: s(r.property_address),
    propertyCity: s(r.property_city),
    zip: s(r.zip_code),
    mailingAddress: s(r.mailing_address),
    mailingCity: s(r.mailing_city),
    mailingState: s(r.mailing_state),
    mailingZip: s(r.mailing_zip),
    dataSource: s(r.data_source),
    lastDataUpdate: (r.last_data_update as string | null) ?? null,
    lastSkipTracedAt: (r.last_skip_traced_at as string | null) ?? null,
    lastSkipTraceProvider: (r.last_skip_trace_provider as string | null) ?? null,
    phoneCount: Number(r.phone_count ?? 0),
    wrongNumberCount: Number(r.wrong_number_count ?? 0),
    marketingStatus: (r.marketing_status as string | null) ?? null,
    needs: ((r.needs as string[] | null) ?? []) as RefreshRecord['needs'],
  };
}

export interface RefreshQuery {
  need: RefreshNeed;
  state: string;
  county: string;
  days?: number;
}

/** One page of records that need a refresh, after the record id `after` (keyset paging). */
export async function getRefreshCandidates(query: RefreshQuery, after: string | null, limit = 100): Promise<RefreshRecord[]> {
  if (!supabase) throw new Error('NextCrest is not connected to its database.');
  const client = supabase;
  const { data, error } = await withRetry(
    () =>
      client.rpc('refresh_candidates', {
        p_need: query.need,
        p_state: query.state || null,
        p_county: query.county || null,
        p_days: query.days ?? null,
        p_after: after,
        p_limit: limit,
      }),
    2,
    1000,
  );
  if (error) {
    if (error.code === 'PGRST202') throw new Error(MIGRATION_088_MISSING);
    if (error.code === '57014') throw new Error('The database took too long. Choose a state or county to narrow the list.');
    throw new Error(`Could not load records to refresh: ${error.message}`);
  }
  return ((data ?? []) as Record<string, unknown>[]).map(toRefreshRecord);
}

/** Every record matching the refresh query, up to cap, read page by page. */
export async function exportRefreshCandidates(query: RefreshQuery, cap = 50000): Promise<RefreshRecord[]> {
  const out: RefreshRecord[] = [];
  let after: string | null = null;
  while (out.length < cap) {
    const page = await getRefreshCandidates(query, after, 1000);
    out.push(...page);
    if (page.length < 1000) break;
    after = page[page.length - 1].id;
  }
  return out.slice(0, cap);
}

export interface PropertyPhone {
  phone: string;
  position: number;
  /** 'import' (purchase file), 'skip_trace', or '' for numbers linked before sources were recorded. */
  source: string;
  skipTraceJobId: string | null;
  addedAt: string;
  lineType: string | null;
  wrongNumber: boolean;
  optedOut: boolean;
  dnc: boolean;
}

/** Every phone number linked to a property, in order, with where it came from and whether it may be used. */
export async function getPropertyPhones(propertyId: string): Promise<PropertyPhone[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from('property_phones')
    .select('*,phone_numbers(phone_number,line_type,dnc,phone_suppressions(suppression_type))')
    .eq('property_id', propertyId)
    .order('position', { ascending: true });
  if (error) throw new Error(`Could not load the phone numbers: ${error.message}`);
  return ((data ?? []) as Record<string, unknown>[]).flatMap((row) => {
    const pn = row.phone_numbers as { phone_number: string; line_type: string | null; dnc: boolean; phone_suppressions: { suppression_type: string }[] | null } | null;
    if (!pn) return [];
    const types = new Set((pn.phone_suppressions ?? []).map((s) => s.suppression_type));
    return [{
      phone: pn.phone_number,
      position: Number(row.position ?? 0),
      source: (row.source as string | null) ?? '',
      skipTraceJobId: (row.skip_trace_job_id as string | null) ?? null,
      addedAt: row.created_at as string,
      lineType: pn.line_type,
      wrongNumber: types.has('wrong_number'),
      optedOut: types.has('opt_out'),
      dnc: pn.dnc || types.has('dnc'),
    }];
  });
}

/** Marks a phone number as a wrong number. With a property, the property is flagged when it has no usable number left. */
export async function markPhoneWrongNumber(phone: string, propertyId?: string): Promise<{ usableNumbersLeft: number | null }> {
  if (!supabase) throw new Error('NextCrest is not connected to its database.');
  const { data, error } = await supabase.rpc('mark_phone_wrong_number', { p_phone: phone, p_property_id: propertyId ?? null });
  if (error) throw new Error(error.code === 'PGRST202' ? MIGRATION_088_MISSING : error.message);
  const result = data as { usable_numbers_left: number | null };
  return { usableNumbersLeft: result.usable_numbers_left };
}

/** Saves the refresh period (days). Only an admin's change is saved. */
export async function saveRefreshDays(days: number): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!supabase) return { ok: false, message: 'NextCrest is not connected to its database.' };
  if (!Number.isInteger(days) || days < 7 || days > 730) return { ok: false, message: 'Use a whole number of days between 7 and 730.' };
  const { data, error } = await supabase.from('sc_follow_up_rules').update({ refresh_days: days, updated_at: new Date().toISOString() }).eq('id', 1).select('id');
  if (error) return { ok: false, message: error.code === 'PGRST204' ? MIGRATION_088_MISSING : `The period could not be saved: ${error.message}` };
  if (!data || data.length === 0) return { ok: false, message: 'Only an admin can change the refresh period.' };
  return { ok: true };
}

/**
 * The SmarterContact accounts the signed-in user may see, id and name only (my_sc_accounts, migration 087).
 * Returns null when the database does not have that function yet, so the caller can fall back.
 */
export async function getMyScAccounts(): Promise<{ id: string; label: string }[] | null> {
  if (!supabase) return [];
  const { data, error } = await supabase.rpc('my_sc_accounts');
  if (error) {
    if (error.code === 'PGRST202') return null;
    throw new Error(`Could not load SmarterContact accounts: ${error.message}`);
  }
  return (data ?? []) as { id: string; label: string }[];
}

// Label names and area codes that exist in the inbox, for the filter pickers (migration 023).
export async function getInboxFilterOptions(): Promise<{ labels: string[]; areaCodes: string[] }> {
  if (!supabase) return { labels: [], areaCodes: [] };
  const [labels, areas] = await Promise.all([supabase.rpc('inbox_label_names'), supabase.rpc('inbox_area_codes')]);
  if (labels.error) throw new Error(`Could not load inbox labels: ${labels.error.message}`);
  if (areas.error) throw new Error(`Could not load inbox area codes: ${areas.error.message}`);
  return { labels: (labels.data ?? []) as string[], areaCodes: (areas.data ?? []) as string[] };
}

// Every conversation that matches the current folder, search, filters and sort, for CSV export (capped).
export async function exportInbox(query: Omit<InboxQuery, 'page' | 'pageSize'>, cap = 20000): Promise<InboxRecord[]> {
  const rows: InboxRecord[] = [];
  for (let from = 0; from < cap; from += 1000) {
    const request = inboxRequest(query);
    if (!request) return rows;
    const { data, error } = await request.range(from, from + 999);
    if (error) throw new Error(`Could not export the inbox: ${error.message}`);
    rows.push(...((data ?? []) as Record<string, unknown>[]).map(toInboxRecord));
    if ((data ?? []).length < 1000) break;
  }
  return rows;
}

// Phone numbers that must not be texted, as 10 digits: the SmarterContact Opted Out folder (synced conversations)
// and the suppression list: opt-outs, wrong numbers and Do Not Call numbers from imports. Read in pages of 1,000 rows.
export async function getSuppressedPhones(): Promise<Set<string>> {
  const phones = new Set<string>();
  if (!supabase) return phones;
  // The two tables are independent, so read them at the same time.
  const [folderPhones, suppressionPhones] = await Promise.all([readOptedOutFolderPhones(), readSuppressionListPhones()]);
  for (const p of folderPhones) phones.add(p);
  for (const p of suppressionPhones) phones.add(p);
  phones.delete('');
  return phones;
}

async function readOptedOutFolderPhones(): Promise<Set<string>> {
  const client = supabase!;
  const rows = await fetchAllPages<{ contact_id: string; phone: string | null }>(
    ([from, to], withCount) =>
      client
        .from('smartercontact_conversations')
        .select('contact_id,phone', { count: withCount ? 'exact' : undefined })
        .contains('folders', ['opted_out'])
        .order('contact_id', { ascending: true })
        .range(from, to),
    'Opted-out contacts could not be loaded',
  );
  const phones = new Set<string>();
  for (const row of rows) if (row.phone) phones.add(normalizePhone(row.phone));
  return phones;
}

async function readSuppressionListPhones(): Promise<Set<string>> {
  const client = supabase!;
  const rows = await fetchAllPages<{ phone_numbers: { phone_number: string } | null }>(
    ([from, to], withCount) =>
      client
        .from('phone_suppressions')
        .select('id,phone_numbers(phone_number)', { count: withCount ? 'exact' : undefined })
        .in('suppression_type', ['opt_out', 'wrong_number', 'dnc'])
        .order('id', { ascending: true })
        .range(from, to),
    'The suppression list could not be loaded',
  );
  const phones = new Set<string>();
  for (const row of rows) {
    const number = row.phone_numbers?.phone_number;
    if (number) phones.add(normalizePhone(number));
  }
  return phones;
}

// How many conversations are in each folder. A conversation can be in several folders.
export async function getInboxCounts(accountId: string | null = null): Promise<Record<InboxFolderKey, number>> {
  const counts = Object.fromEntries(INBOX_FOLDER_OPTIONS.map((f) => [f.key, 0])) as Record<InboxFolderKey, number>;
  if (!supabase) return counts;
  // All folder counts at once (one request each), instead of one after another.
  const client = supabase;
  const results = await Promise.all(
    INBOX_FOLDER_OPTIONS.map((folder) => {
      let request = client.from('smartercontact_conversations').select('contact_id', { count: 'exact', head: true }).contains('folders', [folder.key]);
      if (accountId) request = request.eq('account_id', accountId);
      return request;
    }),
  );
  INBOX_FOLDER_OPTIONS.forEach((folder, index) => {
    const { count, error } = results[index];
    if (error) throw new Error(`Could not load inbox counts: ${error.message}`);
    counts[folder.key] = count ?? 0;
  });
  return counts;
}

// One page of a folder, filtered by name or phone, with the total and the time of the last sync.
export async function listInbox(query: InboxQuery): Promise<{ rows: InboxRecord[]; total: number; lastSynced: string | null }> {
  if (!supabase) return { rows: [], total: 0, lastSynced: null };
  const request = inboxRequest(query);
  if (!request) return { rows: [], total: 0, lastSynced: null };
  const from = (query.page - 1) * query.pageSize;
  // The page and the "last synced" time are asked for at the same time. The time is only re-read every 2 minutes, not on
  // every page change, filter or search (the sync runs every 5 minutes).
  const [{ data, error, count }, lastSynced] = await Promise.all([request.range(from, from + query.pageSize - 1), inboxLastSynced()]);
  if (error) throw new Error(`Could not load the inbox: ${error.message}`);

  // The property count and owner name come with the page itself (property_count is kept on the conversation by the
  // matching, migration 059; the owner name comes from the embedded property). No second request per page.
  const rows = ((data ?? []) as Record<string, unknown>[]).map(toInboxRecord);
  return { rows, total: count ?? 0, lastSynced };
}

let lastSyncedCache: { value: string | null; at: number } | null = null;
const LAST_SYNCED_TTL_MS = 2 * 60_000;

// When the inbox was last written by the sync (newest updated_at), re-read at most every 2 minutes.
async function inboxLastSynced(): Promise<string | null> {
  if (!supabase) return null;
  if (lastSyncedCache && Date.now() - lastSyncedCache.at < LAST_SYNCED_TTL_MS) return lastSyncedCache.value;
  const { data } = await supabase.from('smartercontact_conversations').select('updated_at').order('updated_at', { ascending: false }).limit(1);
  const value = (data?.[0]?.updated_at as string | undefined) ?? null;
  lastSyncedCache = { value, at: Date.now() };
  return value;
}

// Every owned parcel in one state and county, reading only the APN columns (for the exclusion file).
export async function getOwnedParcels(state: string, county: string): Promise<{ apn: string; state: string; county: string }[]> {
  if (!supabase) return [];
  const parcels: { apn: string; state: string; county: string }[] = [];
  // owned_parcels_after matches state and county without regard to case ("ST. JOHNS" and "St. Johns" both match). It reads
  // each page after the last id of the previous page, so later pages take as long as the first one.
  let after: string | null = null;
  for (;;) {
    const { data, error } = await supabase.rpc('owned_parcels_after', {
      p_state: state.trim(),
      p_county: county.trim(),
      p_after: after,
      p_limit: PAGE_SIZE,
    });
    if (error) throw new Error(`Could not load parcels: ${error.message}`);
    const page = (data ?? []) as { id: string; apn_raw: string | null; state: string; county: string | null }[];
    for (const row of page) {
      // A property without an APN cannot be matched by APN (the internal id is not an APN); it is still caught by the
      // database check on the Land Portal property id.
      if (row.apn_raw) parcels.push({ apn: row.apn_raw, state: row.state, county: row.county ?? '' });
    }
    if (page.length < PAGE_SIZE) break;
    after = page[page.length - 1].id;
  }
  return parcels;
}

export interface ExclusionExportRecord {
  id: string;
  created_at: string;
  state: string;
  counties: string[];
  parcel_count: number;
  filename: string;
  file_format: string;
  matching_rule_version: string;
}

// Saves one row per exclusion file generated (supabase/migrations/008_exclusion_exports.sql).
// created_by is filled in by the database from the signed-in user.
export async function recordExclusionExport(input: {
  state: string;
  counties: string[];
  parcelCount: number;
  filename: string;
}): Promise<void> {
  if (!supabase) throw new Error('The database is not connected, so the export was not recorded.');
  const { error } = await supabase.from('exclusion_exports').insert({
    state: input.state,
    counties: input.counties,
    parcel_count: input.parcelCount,
    filename: input.filename,
  });
  if (error) throw new Error(`The export was downloaded but could not be recorded: ${error.message}`);
}

// Most recent exclusion files first.
export async function listExclusionExports(limit = 100): Promise<ExclusionExportRecord[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from('exclusion_exports')
    .select('id,created_at,state,counties,parcel_count,filename,file_format,matching_rule_version')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Could not load export history: ${error.message}`);
  return (data ?? []) as ExclusionExportRecord[];
}

export interface ImportBatchRecord {
  id: string;
  created_at: string;
  filename: string;
  tags: string[];
  purchase_date: string;
  total_rows: number;
  new_rows: number;
  existing_rows: number;
  duplicate_rows: number;
  invalid_rows: number;
  missing_apn_rows: number;
  committed_rows: number;
  failed_rows: number;
  status: 'processing' | 'completed' | 'completed_with_errors' | 'failed';
  error_summary: string | null;
  has_source_file: boolean;
}

export interface ImportCounts {
  total: number;
  newRows: number;
  existing: number;
  duplicate: number;
  invalid: number;
  missingApn: number;
}

export interface CommitResult {
  batchId: string;
  committed: number;
  failed: number;
  /** Rows the review expected to be new that the database already had; skipped and left unchanged. */
  alreadyInDatabase?: number;
  firstError: string | null;
  phonesLinked: number;
  dncNumbers: number;
  phoneError: string | null;
  /** True when the original files were also saved to the project folder "land portal data" (development server only). */
  filesInFolder?: boolean;
}

const COMMIT_CHUNK_SIZE = 500;
const PROGRESS_SAVE_MS = 3000; // how often the saved-row count is written to the batch while rows are inserted
const PROPERTY_INSERT_SIZE = 100; // properties written per insert call in the import queue; a failed call is split in halves
const SOURCE_FILES_MAX_CHARS = 4_000_000; // raw CSV text kept with a batch, above this it is not stored
const COMMIT_CONCURRENCY = 2; // 500-row inserts in flight at once; 4 at once timed out on large imports
const COMMIT_RETRIES = 5; // retries of a batch that hits a timeout or a dropped connection, with a longer wait each time
const COMMIT_RETRY_DELAY_MS = 1500; // first wait; doubles each retry (1.5 s, 3 s, 6 s, 12 s, 24 s) so a slow database can recover
const DISCARD_PART_SIZE = 100; // properties removed per call when an import is discarded
const MATCH_PART_SIZE = 1000; // conversations matched per call, so no single call runs past the statement timeout

const retry = <T extends { error: { code?: string; message?: string } | null }>(attempt: () => PromiseLike<T>): Promise<T> =>
  withRetry(attempt, COMMIT_RETRIES, COMMIT_RETRY_DELAY_MS);

// Matches the conversations to the properties a part at a time (migration 082), each part retried on a timeout.
// One statement over every conversation ran past the API's statement timeout on a large database.
async function matchConversationsInParts(client: SupabaseClient): Promise<string | null> {
  let after: string | null = null;
  for (;;) {
    const { data, error } = await retry(() => client.rpc('sc_match_conversations_part', { p_after: after, p_limit: MATCH_PART_SIZE }));
    if (error) return error.message;
    if (!data) return null;
    after = data as string;
  }
}

interface PieceResult {
  saved: { id: string; internal_id: string }[];
  /** Rows the database already had from another import or source: skipped, left unchanged. */
  existing: number;
  failed: number;
  error: string | null;
}

// Set once the database says import_properties_piece (migration 086) is missing, so later pieces go straight to the
// plain insert instead of asking again.
let conflictSafeInsertMissing = false;

// Inserts one piece of properties with import_properties_piece (migration 086): the database skips any row that is
// already there (ON CONFLICT DO NOTHING) and says which rows were saved, so a parcel imported by someone else meanwhile,
// or a retry after a lost response, no longer fails the whole piece. A piece that still fails after its retries is split
// in half and each half is tried again; only the rows that keep failing are counted as failed.
async function insertPiece(client: SupabaseClient, piece: PropertyInsert[]): Promise<PieceResult> {
  if (!conflictSafeInsertMissing) {
    const { data, error } = await retry(() => client.rpc('import_properties_piece', { p_rows: piece }));
    if (!error) {
      const saved: PieceResult['saved'] = [];
      let existing = 0;
      for (const row of (data ?? []) as { internal_id: string; property_id: string | null; outcome: string }[]) {
        if ((row.outcome === 'inserted' || row.outcome === 'saved_earlier') && row.property_id) saved.push({ id: row.property_id, internal_id: row.internal_id });
        else existing += 1;
      }
      return { saved, existing, failed: 0, error: null };
    }
    if (error.code === 'PGRST202') conflictSafeInsertMissing = true;
    else return splitPiece(client, piece, error);
  }
  // Fallback while migration 086 is not applied: the old plain insert.
  const { data, error } = await retry(() => client.from('properties').insert(piece).select('id,internal_id'));
  if (!error) return { saved: (data ?? []) as PieceResult['saved'], existing: 0, failed: 0, error: null };
  return splitPiece(client, piece, error);
}

async function splitPiece(client: SupabaseClient, piece: PropertyInsert[], error: { code?: string; message: string }): Promise<PieceResult> {
  // A unique violation only reaches here on the fallback path; splitting isolates the conflicting rows.
  const splittable = isTransientError(error) || error.code === '23505';
  if (piece.length <= 1 || (!splittable) || (piece.length <= 50 && error.code !== '23505')) {
    if (error.code === '23505') return { saved: [], existing: piece.length, failed: 0, error: null };
    return { saved: [], existing: 0, failed: piece.length, error: error.message };
  }
  const half = Math.ceil(piece.length / 2);
  const a = await insertPiece(client, piece.slice(0, half));
  const b = await insertPiece(client, piece.slice(half));
  return { saved: [...a.saved, ...b.saved], existing: a.existing + b.existing, failed: a.failed + b.failed, error: a.error ?? b.error };
}

// Links each property to its phone numbers. A number is stored once. A DNC flag turns on, and never off.
// DNC numbers get a 'dnc' suppression, so exports can leave them out.
async function savePhones(
  client: SupabaseClient,
  phones: Map<string, PhoneLink[]>,
  propertyIds: Map<string, string>,
  batchId: string,
): Promise<{ linked: number; dnc: number }> {
  const numbers = new Map<string, { lineType: string | null; dnc: boolean; dncFederal: boolean }>();
  for (const list of phones.values()) {
    for (const p of list) {
      const current = numbers.get(p.phone) ?? { lineType: p.lineType, dnc: false, dncFederal: false };
      current.lineType = current.lineType ?? p.lineType;
      current.dnc = current.dnc || p.dnc;
      current.dncFederal = current.dncFederal || p.dncFederal;
      numbers.set(p.phone, current);
    }
  }
  const phoneList = [...numbers.keys()];

  for (const part of chunk(phoneList, COMMIT_CHUNK_SIZE)) {
    const { error } = await retry(() =>
      client
        .from('phone_numbers')
        .upsert(part.map((ph) => ({ phone_number: ph, line_type: numbers.get(ph)?.lineType ?? null })), {
          onConflict: 'phone_number',
          ignoreDuplicates: true,
        }),
    );
    if (error) throw new Error(`Phone numbers could not be saved: ${error.message}`);
  }

  const dncNow = phoneList.filter((ph) => numbers.get(ph)?.dnc);
  for (const part of chunk(dncNow, COMMIT_CHUNK_SIZE)) {
    const { error } = await retry(() => client.from('phone_numbers').update({ dnc: true }).in('phone_number', part));
    if (error) throw new Error(`Do Not Call flags could not be saved: ${error.message}`);
  }
  const federal = phoneList.filter((ph) => numbers.get(ph)?.dncFederal);
  for (const part of chunk(federal, COMMIT_CHUNK_SIZE)) {
    const { error } = await retry(() => client.from('phone_numbers').update({ dnc_federal: true }).in('phone_number', part));
    if (error) throw new Error(`Federal Do Not Call flags could not be saved: ${error.message}`);
  }

  const idByPhone = new Map<string, string>();
  for (const part of chunk(phoneList, COMMIT_CHUNK_SIZE)) {
    const { data, error } = await retry(() => client.from('phone_numbers').select('id,phone_number').in('phone_number', part));
    if (error) throw new Error(`Phone numbers could not be read back: ${error.message}`);
    for (const row of data ?? []) idByPhone.set(row.phone_number as string, row.id as string);
  }

  const links: { property_id: string; phone_number_id: string; position: number; import_batch_id: string }[] = [];
  for (const [internalId, list] of phones) {
    const propertyId = propertyIds.get(internalId);
    if (!propertyId) continue;
    for (const p of list) {
      const phoneId = idByPhone.get(p.phone);
      if (phoneId) links.push({ property_id: propertyId, phone_number_id: phoneId, position: p.position, import_batch_id: batchId });
    }
  }
  for (const part of chunk(links, COMMIT_CHUNK_SIZE)) {
    const { error } = await retry(() => client.from('property_phones').upsert(part, { onConflict: 'property_id,phone_number_id', ignoreDuplicates: true }));
    if (error) throw new Error(`Phone links could not be saved: ${error.message}`);
  }

  const suppressions = dncNow
    .map((ph) => idByPhone.get(ph))
    .filter((id): id is string => !!id)
    .map((id) => ({ phone_number_id: id, suppression_type: 'dnc', source: 'import' }));
  for (const part of chunk(suppressions, COMMIT_CHUNK_SIZE)) {
    const { error } = await retry(() => client.from('phone_suppressions').upsert(part, { onConflict: 'phone_number_id,suppression_type', ignoreDuplicates: true }));
    if (error) throw new Error(`Do Not Call suppressions could not be saved: ${error.message}`);
  }

  return { linked: links.length, dnc: dncNow.length };
}

// Saves the new rows of one import, then their phone numbers. The batch row is created first, so every saved
// property can point to it. Property rows are written in chunks; a failed chunk is counted and reported.
// A phone error is reported separately and does not undo the properties already saved.
// Brings the Skip Trace owner list up to date after an import or discard (migration 096). A failure here does not fail the
// import: the rows are already saved, and the list catches up on the next refresh.
async function refreshSkipOwnerList(client: SupabaseClient): Promise<void> {
  const { error } = await client.rpc('refresh_skip_owner_base');
  if (error) console.warn(`Skip Trace owner list was not refreshed: ${error.message}`);
}

export async function commitImport(args: {
  filename: string;
  purchaseDate: string;
  counts: ImportCounts;
  buildRows: (batchId: string) => PropertyInsert[];
  phones?: Map<string, PhoneLink[]>;
  // Labels for this upload, such as "Lafayette 2026" or "direct mail wave 3". Kept on the batch (migration 066).
  tags?: string[];
  // `mapping` says which column of the file is which. It is kept with the files so an interrupted import can be finished.
  sourceFiles?: { name: string; csv: string; mapping?: Mapping }[];
  onProgress?: (done: number, total: number) => void;
  // Called once the batch record exists, so the screen knows which batch this tab is working on.
  onBatch?: (batchId: string) => void;
  // Called with the name of each step after the property inserts, so the screen can say what is happening.
  onStage?: (stage: string) => void;
}): Promise<CommitResult> {
  if (!supabase) throw new Error('The database is not connected, so the import cannot be saved.');
  const client = supabase;

  // Stage timings go to the console as "[import timing] ..." so a slow save can be traced to its stage.
  const commitStart = performance.now();
  const stageLog = (stage: string, since: number, extra = '') =>
    console.info(`[import timing] ${stage}: ${Math.round(performance.now() - since)} ms${extra ? ` (${extra})` : ''}`);

  const sourceChars = (args.sourceFiles ?? []).reduce((sum, f) => sum + f.csv.length, 0);
  const keepSourceFiles = sourceChars > 0 && sourceChars <= SOURCE_FILES_MAX_CHARS;

  const created = await client
    .from('import_batches')
    .insert({
      filename: args.filename,
      source: 'land_portal',
      purchase_date: args.purchaseDate,
      total_rows: args.counts.total,
      new_rows: args.counts.newRows,
      existing_rows: args.counts.existing,
      duplicate_rows: args.counts.duplicate,
      invalid_rows: args.counts.invalid,
      missing_apn_rows: args.counts.missingApn,
      status: 'processing',
      tags: args.tags ?? [],
      // The raw CSV text is kept only for modest batches. Large ones would make this one insert time out.
      has_source_file: keepSourceFiles,
      source_files: keepSourceFiles ? args.sourceFiles : null,
    })
    .select('id')
    .single();
  if (created.error || !created.data) {
    throw new Error(`The import could not be started: ${created.error?.message ?? 'no batch id returned'}`);
  }
  const batchId = created.data.id as string;
  args.onBatch?.(batchId);

  // The original files are also kept in the project folder "land portal data" (development server only), whatever their
  // size, so an interrupted import can be finished from them. It runs while the rows are saved and never stops the import.
  const given = args.sourceFiles ?? [];
  const withMapping = given.filter((f): f is { name: string; csv: string; mapping: Mapping } => f.mapping !== undefined);
  const folderSave: Promise<boolean> =
    given.length > 0 && withMapping.length === given.length
      ? saveImportFiles(batchId, { filename: args.filename, purchaseDate: args.purchaseDate, tags: args.tags ?? [] }, withMapping)
      : Promise.resolve(false);

  stageLog('start batch record', commitStart);
  const buildStart = performance.now();
  const rows = args.buildRows(batchId);
  stageLog('build insert rows', buildStart, `${rows.length} rows`);
  let committed = 0;
  let failed = 0;
  let firstError: string | null = null;
  const propertyIds = new Map<string, string>();
  // Queue of 100-row inserts, COMMIT_CONCURRENCY in flight at once. A piece that fails on a timeout or a dropped
  // connection is retried; a piece that still fails is counted as failed and the rest carry on.
  const pieces = chunk(rows, PROPERTY_INSERT_SIZE);
  const insertStart = performance.now();
  // The saved-row count is written to the batch every few seconds, so the import history shows real numbers while the
  // import runs, and still does if the page is reloaded. A failed write here never stops the import.
  let lastProgressSave = 0;
  const saveProgress = async (force = false) => {
    const now = performance.now();
    if (!force && now - lastProgressSave < PROGRESS_SAVE_MS) return;
    lastProgressSave = now;
    await client.from('import_batches').update({ committed_rows: committed, failed_rows: failed }).eq('id', batchId);
  };
  let alreadyInDatabase = 0;
  await runQueue(pieces, COMMIT_CONCURRENCY, async (piece) => {
    const result = await insertPiece(client, piece);
    failed += result.failed;
    alreadyInDatabase += result.existing;
    // Counted from what the database says it saved, not estimated from the piece size.
    committed += result.saved.length;
    firstError ??= result.error;
    for (const row of result.saved) propertyIds.set(row.internal_id, row.id);
    args.onProgress?.(Math.min(committed + failed + alreadyInDatabase, rows.length), rows.length);
    await saveProgress();
  });
  await saveProgress(true);

  stageLog('insert properties', insertStart, `${pieces.length} insert calls of up to ${PROPERTY_INSERT_SIZE} rows, ${committed} saved, ${failed} failed, ${ratePerSecond(committed + failed, performance.now() - insertStart)}`);

  let phonesLinked = 0;
  let dncNumbers = 0;
  let phoneError: string | null = null;
  if (args.phones && args.phones.size > 0 && propertyIds.size > 0) {
    args.onStage?.(IMPORT_STAGES.phones);
    const phoneStart = performance.now();
    try {
      const result = await savePhones(client, args.phones, propertyIds, batchId);
      phonesLinked = result.linked;
      dncNumbers = result.dnc;
    } catch (error) {
      phoneError = error instanceof Error ? error.message : 'Phone numbers could not be saved.';
    }
    // A file with phones is a skip-traced export (Land Portal *_traced_data.csv): record that each owner was traced, so
    // the Skip Tracing page shows them as traced and they are not ordered and paid for again (migration 091).
    if (!phoneError) {
      const recorded = await retry(() => client.rpc('record_import_skip_traces', { p_batch: batchId, p_provider: 'landportal' }));
      if (recorded.error && recorded.error.code !== 'PGRST202') {
        phoneError = `Phones were saved, but the skip trace was not recorded: ${recorded.error.message}`;
      }
    }
    stageLog('save phone numbers', phoneStart, `${phonesLinked} links, ${dncNumbers} DNC`);
  }

  // Line the new properties up with the conversations already in the system: link conversations by phone and owner,
  // then mark the responders. A failure here does not undo the import; the next sync cycle repeats both steps.
  let alignError: string | null = null;
  const alignStart = performance.now();
  if (committed > 0) {
    args.onStage?.(IMPORT_STAGES.matching);
    alignError = await matchConversationsInParts(client);
    if (!alignError) {
      args.onStage?.(IMPORT_STAGES.responders);
      const marked = await retry(() => client.rpc('sc_mark_responders'));
      if (marked.error) alignError = marked.error.message;
    }
    stageLog('match conversations', alignStart);
  }

  args.onStage?.(IMPORT_STAGES.finishing);
  const filesInFolder = await folderSave;
  if (!filesInFolder && given.length > 0) console.info('[import] the original files were not saved to the "land portal data" folder (it needs the development server)');
  const status: ImportBatchRecord['status'] =
    failed === 0 ? 'completed' : committed === 0 ? 'failed' : 'completed_with_errors';

  const finished = await client
    .from('import_batches')
    .update({
      committed_rows: committed,
      failed_rows: failed,
      // Rows the review expected to be new but the database already had (saved meanwhile by another import, or a
      // differently spelled county): moved from "new" to "already owned" so the history adds up.
      new_rows: Math.max(0, args.counts.newRows - alreadyInDatabase),
      existing_rows: args.counts.existing + alreadyInDatabase,
      status,
      error_summary: firstError ?? phoneError ?? alignError,
    })
    .eq('id', batchId);
  if (finished.error) {
    throw new Error(`Rows were saved, but the batch status could not be updated: ${finished.error.message}`);
  }

  await refreshSkipOwnerList(client);
  stageLog('import total', commitStart, `${committed} saved, ${alreadyInDatabase} already in the database, ${failed} failed, ${ratePerSecond(committed + failed, performance.now() - commitStart)}`);
  return { batchId, committed, failed, alreadyInDatabase, firstError, phonesLinked, dncNumbers, phoneError, filesInFolder };
}

// The original files of an import, read back so an interrupted import can be finished. Each file comes from the project
// folder "land portal data" when it is there, and from the copy kept on the batch itself otherwise. The column mapping
// saved with the files is used; for an older copy that has none, it is guessed again from the file's own columns.
async function loadImportFiles(
  batchId: string,
  stored: { name: string; csv: string; mapping?: Mapping }[],
): Promise<{ files: BatchFile[]; fromFolder: boolean }> {
  const manifest = await readImportManifest(batchId);
  const entries = manifest
    ? manifest.files.map((f) => ({ name: f.name, stored: f.stored as string | null, mapping: f.mapping as Mapping | undefined }))
    : stored.map((f) => ({ name: f.name, stored: null as string | null, mapping: f.mapping }));
  if (entries.length === 0) {
    throw new Error('The original files of this import were not saved, so it cannot be finished. Import the file again to add any rows that are missing.');
  }
  const files: BatchFile[] = [];
  for (const entry of entries) {
    let csv = entry.stored ? await readImportFile(batchId, entry.stored) : null;
    csv ??= stored.find((f) => f.name === entry.name)?.csv ?? null;
    if (csv === null) throw new Error(`The saved copy of "${entry.name}" could not be read, so this import cannot be finished.`);
    const table = parseCsv(csv);
    files.push({ name: entry.name, table, mapping: entry.mapping ?? autoMap(table[0] ?? [], table.slice(1)).mapping });
  }
  return { files, fromFolder: manifest !== null };
}

// Finishes an import that was interrupted (the page was reloaded or the tab closed while it ran). The properties it had
// already saved stay exactly as they are. This reads the original files back, saves their phone numbers, matches the
// conversations, marks the responders, and closes the batch with what is really in the database. Every step is safe to
// repeat (numbers and links are saved only when missing), so finishing an import twice does no harm.
// Rows that were never saved are not inserted here: importing the file again adds them, and the rows already saved are
// skipped as owned.
export async function resumeImportBatch(args: {
  batchId: string;
  onProgress?: (done: number, total: number) => void;
  onStage?: (stage: string) => void;
}): Promise<CommitResult> {
  if (!supabase) throw new Error('The database is not connected, so the import cannot be finished.');
  const client = supabase;
  const batchId = args.batchId;
  args.onStage?.(IMPORT_STAGES.reading);

  const found = await client
    .from('import_batches')
    .select('id,status,new_rows,created_by,source_files')
    .eq('id', batchId)
    .single();
  if (found.error || !found.data) throw new Error(`The import could not be found: ${found.error?.message ?? 'no record'}`);
  const batch = found.data as { id: string; status: string; new_rows: number; created_by: string; source_files: { name: string; csv: string; mapping?: Mapping }[] | null };
  if (batch.status !== 'processing') throw new Error('This import has already finished.');
  const user = await client.auth.getUser();
  if (user.data.user?.id !== batch.created_by) throw new Error('Only the person who started this import can finish it.');

  const { files, fromFolder } = await loadImportFiles(batchId, batch.source_files ?? []);

  // The properties this import saved, by internal ID. Paged by id, 1,000 at a time, through the batch's index.
  const propertyIds = new Map<string, string>();
  let after: string | null = null;
  for (;;) {
    const cursor: string | null = after;
    const { data, error } = await retry(() => {
      const query = client.from('properties').select('id,internal_id').eq('import_batch_id', batchId).order('id').limit(1000);
      return cursor ? query.gt('id', cursor) : query;
    });
    if (error) throw new Error(`The saved properties could not be read: ${error.message}`);
    const page = (data ?? []) as { id: string; internal_id: string }[];
    for (const row of page) propertyIds.set(row.internal_id, row.id);
    if (page.length < 1000) break;
    after = page[page.length - 1].id;
  }
  const committed = propertyIds.size;
  args.onProgress?.(committed, Math.max(batch.new_rows, committed));

  const { phones, rowsChecked, rowsMatched } = buildResumePhones(files, new Set(propertyIds.keys()));
  if (committed > 0 && rowsChecked > 0 && rowsMatched === 0) {
    throw new Error(`The saved files do not match the ${committed} properties of this import (0 of ${rowsChecked} rows matched). Nothing was changed.`);
  }

  let phonesLinked = 0;
  let dncNumbers = 0;
  let phoneError: string | null = null;
  if (phones.size > 0) {
    args.onStage?.(IMPORT_STAGES.phones);
    try {
      const result = await savePhones(client, phones, propertyIds, batchId);
      phonesLinked = result.linked;
      dncNumbers = result.dnc;
    } catch (error) {
      phoneError = error instanceof Error ? error.message : 'Phone numbers could not be saved.';
    }
  }

  let alignError: string | null = null;
  if (committed > 0) {
    args.onStage?.(IMPORT_STAGES.matching);
    alignError = await matchConversationsInParts(client);
    if (!alignError) {
      args.onStage?.(IMPORT_STAGES.responders);
      const marked = await retry(() => client.rpc('sc_mark_responders'));
      if (marked.error) alignError = marked.error.message;
    }
  }

  args.onStage?.(IMPORT_STAGES.finishing);
  const missing = Math.max(0, batch.new_rows - committed);
  const note =
    missing > 0
      ? `${missing} of ${batch.new_rows} rows were never saved because the import was interrupted. Import the file again to add them; the rows already saved are skipped.`
      : null;
  const summary = [note, phoneError, alignError].filter((part): part is string => part !== null).join(' ') || null;
  const finished = await client
    .from('import_batches')
    .update({ committed_rows: committed, failed_rows: missing, status: finishedStatus(batch.new_rows, committed), error_summary: summary })
    .eq('id', batchId)
    .select('id');
  if (finished.error || (finished.data ?? []).length === 0) {
    throw new Error(`The import was finished, but its record could not be updated: ${finished.error?.message ?? 'no permission'}`);
  }

  await refreshSkipOwnerList(client);
  return { batchId, committed, failed: missing, firstError: note, phonesLinked, dncNumbers, phoneError, filesInFolder: fromFolder };
}

export async function listImportBatches(limit = 50): Promise<ImportBatchRecord[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from('import_batches')
    .select(
      'id,created_at,filename,tags,purchase_date,total_rows,new_rows,existing_rows,duplicate_rows,invalid_rows,missing_apn_rows,committed_rows,failed_rows,status,error_summary,has_source_file',
    )
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Could not load import history: ${error.message}`);
  return (data ?? []) as ImportBatchRecord[];
}

export interface MergeResult {
  history_id: string;
  kept_property_id: string;
  removed_property_id: string;
  owners_moved: number;
  identifiers_moved: number;
  phones_moved: number;
  dataset_records_moved: number;
  marketing_rows_moved: number;
}

// Merges a duplicate into the property being kept (merge_properties in supabase/migrations/015_merge_properties.sql).
// The whole merge runs in one transaction; the removed property's full record is saved in property_merge_history first.
export async function mergeProperties(args: { keepId: string; removeId: string; notes: string }): Promise<MergeResult> {
  if (!supabase) throw new Error('The database is not connected, so the properties cannot be merged.');
  const { data, error } = await supabase.rpc('merge_properties', {
    p_source: args.removeId,
    p_target: args.keepId,
    p_notes: args.notes.trim() || null,
  });
  if (error) throw new Error(`The properties could not be merged: ${error.message}`);
  return data as MergeResult;
}

export type HistoryRowInput = import('@/lib/smartercontactHistory').HistoryRow;

export interface SmarterContactReviewRow {
  row: number;
  apn: string;
  owner: string;
  reason: string;
}

export interface SmarterContactHistoryResult {
  applied: boolean;
  run_id: string | null;
  rows_total: number;
  rows_matched: number;
  rows_review: number;
  contacts_linked: number;
  phones_linked: number;
  campaigns: number;
  review: SmarterContactReviewRow[];
}

// Matches a SmarterContact campaign export to properties. apply = false only previews; apply = true saves
// (smartercontact_import in supabase/migrations/016_smartercontact_history.sql).
export async function runSmarterContactHistory(args: {
  filename: string;
  rows: HistoryRowInput[];
  apply: boolean;
}): Promise<SmarterContactHistoryResult> {
  if (!supabase) throw new Error('The database is not connected, so the history cannot be checked.');
  const { data, error } = await supabase.rpc('smartercontact_import', {
    p_filename: args.filename,
    p_rows: args.rows,
    p_apply: args.apply,
  });
  if (error) throw new Error(`The SmarterContact history could not be ${args.apply ? 'saved' : 'checked'}: ${error.message}`);
  return data as SmarterContactHistoryResult;
}

export interface SmarterContactRun {
  id: string;
  created_at: string;
  filename: string;
  rows_total: number;
  rows_matched: number;
  rows_review: number;
  contacts_linked: number;
  phones_linked: number;
  campaigns_touched: number;
}

// Saved SmarterContact campaign-history runs, newest first (smartercontact_import_runs, migration 016).
export async function listSmarterContactRuns(limit = 50): Promise<SmarterContactRun[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from('smartercontact_import_runs')
    .select('id,created_at,filename,rows_total,rows_matched,rows_review,contacts_linked,phones_linked,campaigns_touched')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Could not load SmarterContact history runs: ${error.message}`);
  return (data ?? []) as SmarterContactRun[];
}

export interface MarketingImportResult {
  applied: boolean;
  run_id: string | null;
  rows_total: number;
  rows_matched: number;
  rows_review: number;
  events_added: number;
  contacts_linked: number;
  phones_linked: number;
  review: SmarterContactReviewRow[];
}

// Matches a marketing export from any platform to properties. apply = false only previews; apply = true saves
// (marketing_platform_import in supabase/migrations/067_owners_and_marketing_platforms.sql).
export async function runMarketingImport(args: {
  filename: string;
  platform: string;
  channel: string;
  campaign: string;
  tags: string[];
  rows: MarketingRow[];
  apply: boolean;
}): Promise<MarketingImportResult> {
  if (!supabase) throw new Error('The database is not connected, so the history cannot be checked.');
  const { data, error } = await supabase.rpc('marketing_platform_import', {
    p_filename: args.filename,
    p_platform: args.platform,
    p_channel: args.channel,
    p_campaign: args.campaign,
    p_tags: args.tags,
    p_rows: args.rows,
    p_apply: args.apply,
  });
  if (error) throw new Error(`The marketing history could not be ${args.apply ? 'saved' : 'checked'}: ${error.message}`);
  return data as MarketingImportResult;
}

export interface MarketingRun {
  id: string;
  created_at: string;
  filename: string;
  platform: string;
  channel: string;
  campaign_name: string | null;
  tags: string[];
  rows_total: number;
  rows_matched: number;
  rows_review: number;
  events_added: number;
}

// Saved marketing uploads from every platform, newest first (marketing_import_runs, migration 067).
export async function listMarketingRuns(limit = 50): Promise<MarketingRun[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from('marketing_import_runs')
    .select('id,created_at,filename,platform,channel,campaign_name,tags,rows_total,rows_matched,rows_review,events_added')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Could not load marketing uploads: ${error.message}`);
  return (data ?? []) as MarketingRun[];
}

export interface OwnerStack {
  ownerKey: string;
  ownerName: string;
  mailingCity: string;
  mailingState: string;
  properties: number;
  counties: number;
  states: number;
  acres: number;
  lastContactedAt: string | null;
  skipTraced: boolean;
}

// Owners with several properties, across counties and states (owner_stacks, migration 067). Most properties first.
export async function getOwnerStacks(minProperties = 2, limit = 200): Promise<OwnerStack[]> {
  if (!supabase) return [];
  const { data, error } = await supabase.rpc('owner_stacks', { p_min_properties: minProperties, p_limit: limit });
  if (error) throw new Error(`Could not load owner stacks: ${error.message}`);
  return ((data ?? []) as Record<string, unknown>[]).map((row) => ({
    ownerKey: row.owner_key as string,
    ownerName: (row.owner_name as string | null) ?? '',
    mailingCity: (row.mailing_city as string | null) ?? '',
    mailingState: (row.mailing_state as string | null) ?? '',
    properties: Number(row.property_count),
    counties: Number(row.county_count),
    states: Number(row.state_count),
    acres: Number(row.total_acres ?? 0),
    lastContactedAt: (row.last_contacted_at as string | null) ?? null,
    skipTraced: row.skip_traced === true,
  }));
}

// The uploaded files saved with an import batch, as they were read (name and CSV text).
export async function getImportBatchFiles(batchId: string): Promise<{ name: string; csv: string }[]> {
  if (!supabase) throw new Error('The database is not connected.');
  const { data, error } = await supabase.from('import_batches').select('source_files').eq('id', batchId).single();
  if (error) throw new Error(`The file could not be loaded: ${error.message}`);
  const files = (data?.source_files ?? []) as { name: string; csv: string }[];
  if (files.length === 0) throw new Error('No file was saved for this import.');
  return files;
}

// Removes an import: its properties (owners and phone links go with them), then the batch record.
// Phone numbers that were saved for these properties stay in the phone table.
// Runs discard_import_batch (supabase/migrations/017_discard_import_batch.sql). A direct delete does nothing
// for signed-in users because the tables have no delete policy, so the removal runs inside the database.
export async function discardImportBatch(batchId: string): Promise<{ properties: number }> {
  if (!supabase) throw new Error('The database is not connected.');
  const client = supabase;
  // A large import is removed a part at a time (migration 083), each part retried on a timeout, because one statement
  // over tens of thousands of properties runs past the API's statement timeout.
  let properties = 0;
  for (;;) {
    const { data, error } = await withRetry(
      () => client.rpc('discard_import_batch_part', { p_batch: batchId, p_limit: DISCARD_PART_SIZE }),
      COMMIT_RETRIES,
      COMMIT_RETRY_DELAY_MS,
    );
    if (error) throw new Error(`The import could not be discarded: ${error.message}`);
    const result = data as { properties_removed: number; batches_removed: number };
    properties += result.properties_removed;
    if (result.batches_removed === 1) {
      await refreshSkipOwnerList(client);
      return { properties };
    }
  }
}

export interface ExportClaim {
  claimed: boolean;
  id: string;
  status?: 'pending' | 'submitted' | 'failed';
  task_id?: string | null;
}

// Reserves a selection before it is bought. A second request for the same selection is told who has it.
export async function claimExportSubmission(key: string, count: number): Promise<ExportClaim> {
  if (!supabase) throw new Error('The database is not connected.');
  const { data, error } = await supabase.rpc('claim_export_submission', { p_key: key, p_count: count });
  if (error) throw new Error(`The export could not be reserved: ${error.message}`);
  return data as ExportClaim;
}

export async function finishExportSubmission(id: string, taskId: string | null, errorText?: string): Promise<void> {
  if (!supabase) return;
  await supabase.rpc('finish_export_submission', { p_id: id, p_task_id: taskId, p_error: errorText ?? null });
}

// Things the notification panel shows besides the dashboard counts. Each part fails quietly: a missing piece must
// never hide the others.
export async function getNotificationExtras(): Promise<Pick<NotificationInput, 'unreadConversations' | 'systemAlerts' | 'importProblems'>> {
  const empty = { unreadConversations: 0, systemAlerts: [], importProblems: [] };
  const client = supabase;
  if (!client) return empty;
  const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
  const [sync, alerts, imports] = await Promise.allSettled([
    client.from('sc_sync_state').select('value').eq('key', 'last_cycle').maybeSingle(),
    client.from('app_alerts').select('id,kind,message').is('resolved_at', null).order('created_at', { ascending: false }).limit(5),
    client
      .from('import_batches')
      .select('id,filename,status,failed_rows')
      .in('status', ['failed', 'completed_with_errors'])
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(5),
  ]);
  let unread = 0;
  if (sync.status === 'fulfilled') {
    const inbox = (sync.value.data?.value as { inbox?: Record<string, { unread?: number }> } | undefined)?.inbox ?? {};
    unread = Object.values(inbox).reduce((sum, account) => sum + (account.unread ?? 0), 0);
  }
  return {
    unreadConversations: unread,
    systemAlerts: alerts.status === 'fulfilled' ? ((alerts.value.data ?? []) as Array<{ id: string; kind: string; message: string }>) : [],
    importProblems:
      imports.status === 'fulfilled'
        ? ((imports.value.data ?? []) as Array<{ id: string; filename: string; status: string; failed_rows: number | null }>).map((b) => ({
            id: b.id,
            filename: b.filename,
            status: b.status,
            failedRows: b.failed_rows ?? 0,
          }))
        : [],
  };
}

export interface DashboardSummary {
  total: number;
  never_marketed: number;
  contacted: number;
  followup_due: number;
  rehit_due: number;
  wrong_number: number;
  opted_out: number;
  responded: number;
  reached_1: number;
  reached_2: number;
  reached_3: number;
  counties: { state: string; county: string; records: number; texted: number }[];
}

// Overview figures, counted in the database (dashboard_summary in supabase/migrations/010_dashboard_summary.sql).
// Never marketed vs previously marketed, from the full outbound message history (migration 037).
export async function getMarketingSplit(): Promise<{ never_marketed: number; previously_marketed: number; conversations_read_in_full: number; conversations_total: number }> {
  const empty = { never_marketed: 0, previously_marketed: 0, conversations_read_in_full: 0, conversations_total: 0 };
  if (!supabase) return empty;
  const { data, error } = await supabase.rpc('sc_marketing_split');
  if (error) throw new Error(`Could not load the marketing history: ${error.message}`);
  const row = (data ?? {}) as Record<string, number>;
  return {
    never_marketed: row.never_marketed ?? 0,
    previously_marketed: row.previously_marketed ?? 0,
    conversations_read_in_full: row.conversations_read_in_full ?? 0,
    conversations_total: row.conversations_total ?? 0,
  };
}

// Lead groups from the SmarterContact labels of linked conversations (migration 035). Each property is counted once.
export async function getLeadGroups(): Promise<{ nurture: number; scheduled_followup: number; excluded: number; linked_properties: number }> {
  if (!supabase) return { nurture: 0, scheduled_followup: 0, excluded: 0, linked_properties: 0 };
  const { data, error } = await supabase.rpc('sc_lead_groups');
  if (error) throw new Error(`Could not load the lead groups: ${error.message}`);
  const row = (data ?? {}) as Record<string, number>;
  return {
    nurture: row.nurture ?? 0,
    scheduled_followup: row.scheduled_followup ?? 0,
    excluded: row.excluded ?? 0,
    linked_properties: row.linked_properties ?? 0,
  };
}

export async function getDashboardSummary(): Promise<DashboardSummary> {
  if (!supabase) {
    return {
      total: 0, never_marketed: 0, contacted: 0, followup_due: 0, rehit_due: 0, wrong_number: 0, opted_out: 0,
      responded: 0, reached_1: 0, reached_2: 0, reached_3: 0, counties: [],
    };
  }
  // The function can run past the database's statement limit (code 57014) while the database is busy. A timeout is
  // retried once, after 3 s, before the dashboard shows an error: more retries only add load to a busy database.
  const client = supabase;
  const { data, error } = await withRetry(() => client.rpc('dashboard_summary'), 1, 3000);
  if (error) throw new Error(`Could not load the dashboard: ${error.message}`);
  const raw = (data ?? {}) as Record<string, unknown>;
  const num = (key: string) => Number(raw[key] ?? 0);
  const counties = (raw.counties ?? []) as { state: string; county: string; records: number | string; texted: number | string }[];
  return {
    total: num('total'),
    never_marketed: num('never_marketed'),
    contacted: num('contacted'),
    followup_due: num('followup_due'),
    rehit_due: num('rehit_due'),
    wrong_number: num('wrong_number'),
    opted_out: num('opted_out'),
    responded: num('responded'),
    reached_1: num('reached_1'),
    reached_2: num('reached_2'),
    reached_3: num('reached_3'),
    counties: counties.map((c) => ({ state: c.state, county: c.county, records: Number(c.records), texted: Number(c.texted) })),
  };
}

export interface SavedFilterRecord {
  id: string;
  name: string;
  criteria: Record<string, unknown>;
  created_by: string;
  created_at: string;
}

// Team filter sets, newest first (saved_filters in supabase/migrations/011_saved_filters.sql).
export async function listSavedFilters(): Promise<SavedFilterRecord[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from('saved_filters')
    .select('id,name,criteria,created_by,created_at')
    .order('created_at', { ascending: false });
  if (error) throw new Error(`Could not load saved filters: ${error.message}`);
  return (data ?? []) as SavedFilterRecord[];
}

// Saves a filter under a name. The database rejects a name that is already used, ignoring case.
export async function saveFilter(name: string, criteria: Record<string, unknown>): Promise<void> {
  if (!supabase) throw new Error('The database is not connected, so the filter was not saved.');
  const { error } = await supabase.from('saved_filters').insert({ name: name.trim(), criteria });
  if (error) {
    const duplicate = /duplicate key|saved_filters_name/i.test(error.message);
    throw new Error(duplicate ? 'A saved filter with this name already exists.' : `The filter could not be saved: ${error.message}`);
  }
}

export async function deleteSavedFilter(id: string): Promise<void> {
  if (!supabase) throw new Error('The database is not connected.');
  const { error } = await supabase.from('saved_filters').delete().eq('id', id);
  if (error) throw new Error(`The filter could not be deleted: ${error.message}`);
}

// Recent activity, built from the records each screen already writes: property imports, exclusion exports,
// SmarterContact history imports and campaigns. The newest five are shown.
export async function getActivity(): Promise<DataResult<ActivityEvent[]>> {
  const client = supabase;
  if (!client) return wrap([], 'none');
  const recent = (table: string, columns: string) =>
    client.from(table).select(columns).order('created_at', { ascending: false }).limit(5);
  const [imports, exports, history, campaigns, people] = await Promise.all([
    recent('import_batches', 'id,created_at,created_by,filename,new_rows'),
    recent('exclusion_exports', 'id,created_at,created_by,filename,parcel_count'),
    recent('smartercontact_import_runs', 'id,created_at,created_by,filename,contacts_linked'),
    recent('campaigns', 'id,created_at,created_by,name'),
    client.from('profiles').select('id,full_name,email'),
  ]);
  for (const result of [imports, exports, history, campaigns, people]) {
    if (result.error) throw new Error(`Could not load recent activity: ${result.error.message}`);
  }

  const who = new Map<string, string>(
    ((people.data ?? []) as { id: string; full_name: string | null; email: string }[]).map((p) => [p.id, p.full_name || p.email]),
  );
  const name = (id: unknown) => (typeof id === 'string' ? (who.get(id) ?? 'Someone') : 'Someone');
  // A multi-file import stores every file name in one comma-separated string. Show the first file and a count, so one
  // entry doesn't fill the whole activity panel.
  const files = (value: unknown): string => {
    const parts = String(value ?? '').split(/(?<=\.(?:csv|xlsx?|txt)),\s*/i).filter(Boolean);
    return parts.length > 1 ? `${parts[0]} and ${parts.length - 1} more files` : String(value ?? '');
  };

  const events: ActivityEvent[] = [
    ...((imports.data ?? []) as unknown as Record<string, unknown>[]).map((r) => ({
      id: `import:${r.id}`,
      user: name(r.created_by),
      action: `Imported ${files(r.filename)} (${Number(r.new_rows ?? 0).toLocaleString('en-US')} new properties)`,
      at: r.created_at as string,
    })),
    ...((exports.data ?? []) as unknown as Record<string, unknown>[]).map((r) => ({
      id: `export:${r.id}`,
      user: name(r.created_by),
      action: `Exported ${files(r.filename)} (${Number(r.parcel_count ?? 0).toLocaleString('en-US')} parcels)`,
      at: r.created_at as string,
    })),
    ...((history.data ?? []) as unknown as Record<string, unknown>[]).map((r) => ({
      id: `history:${r.id}`,
      user: name(r.created_by),
      action: `SmarterContact history ${files(r.filename)} (${Number(r.contacts_linked ?? 0).toLocaleString('en-US')} contacts linked)`,
      at: r.created_at as string,
    })),
    ...((campaigns.data ?? []) as unknown as Record<string, unknown>[]).map((r) => ({
      id: `campaign:${r.id}`,
      user: name(r.created_by),
      action: `Created campaign ${r.name}`,
      at: r.created_at as string,
    })),
  ];
  events.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { data: events.slice(0, 5), source: 'supabase', fetchedAt: new Date().toISOString() };
}

// ---------- conversation notes (migration 041) ----------

export interface ConversationNote {
  id: string;
  body: string;
  authorId: string | null;
  createdAt: string;
}

// The notes on one SmarterContact conversation, newest first.
export async function listConversationNotes(contactId: string): Promise<ConversationNote[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from('conversation_notes')
    .select('id,body,author_id,created_at')
    .eq('contact_id', contactId)
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) throw new Error(`Could not load the notes: ${error.message}`);
  return (data ?? []).map((row) => ({
    id: row.id as string,
    body: row.body as string,
    authorId: (row.author_id as string | null) ?? null,
    createdAt: row.created_at as string,
  }));
}

export async function addConversationNote(contactId: string, body: string): Promise<void> {
  if (!supabase) throw new Error('The database is not connected, so the note cannot be saved.');
  const text = body.trim();
  if (text.length === 0 || text.length > 4000) throw new Error('A note must be between 1 and 4000 characters.');
  const { error } = await supabase.from('conversation_notes').insert({ contact_id: contactId, body: text });
  if (error) throw new Error(`The note could not be saved: ${error.message}`);
}

// ---------- property facts shown beside a conversation ----------

export interface PropertyFacts {
  id: string;
  apn: string;
  county: string;
  state: string;
  acres: number;
  ownerName: string;
  ownerType: string | null;
  propertyAddress: string;
  propertyCity: string;
  propertyZip: string;
  mailingAddress: string;
  mailingCity: string;
  mailingState: string;
  mailingZip: string;
  latitude: number | null;
  longitude: number | null;
  landUse: string;
  zoning: string;
  assessedValue: number | null;
  marketValue: number | null;
  yearBuilt: number | null;
  marketingStatus: string;
  firstAcquiredAt: string | null;
}

export async function getPropertyFacts(id: string): Promise<PropertyFacts | null> {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('properties')
    .select(
      'id,apn_raw,county,state,acreage,owner_name,owner_type,address,city,zip_code,mailing_address,mailing_city,mailing_state,mailing_zip,latitude,longitude,land_use,zoning,assessed_value,market_value,year_built,marketing_status,first_acquired_at,created_at',
    )
    .eq('id', id)
    .maybeSingle();
  if (error) throw new Error(`Could not load the property: ${error.message}`);
  if (!data) return null;
  const row = data as Record<string, unknown>;
  const text = (key: string) => (row[key] as string | null) ?? '';
  const num = (key: string) => (row[key] === null || row[key] === undefined ? null : Number(row[key]));
  return {
    id: row.id as string,
    apn: text('apn_raw'),
    county: text('county'),
    state: text('state'),
    acres: Number(row.acreage ?? 0),
    ownerName: text('owner_name'),
    ownerType: (row.owner_type as string | null) ?? null,
    propertyAddress: text('address'),
    propertyCity: text('city'),
    propertyZip: text('zip_code'),
    mailingAddress: text('mailing_address'),
    mailingCity: text('mailing_city'),
    mailingState: text('mailing_state'),
    mailingZip: text('mailing_zip'),
    latitude: num('latitude'),
    longitude: num('longitude'),
    landUse: text('land_use'),
    zoning: text('zoning'),
    assessedValue: num('assessed_value'),
    marketValue: num('market_value'),
    yearBuilt: num('year_built'),
    marketingStatus: text('marketing_status'),
    firstAcquiredAt: (row.first_acquired_at as string | null) ?? (row.created_at as string | null),
  };
}

// The NextCrest-only contact fields of one conversation (migration 043), as saved values keyed by field key.
export async function getConversationFields(contactId: string): Promise<Record<string, string>> {
  if (!supabase) return {};
  const { data, error } = await supabase.from('conversation_fields').select('data').eq('contact_id', contactId).maybeSingle();
  if (error) throw new Error(`Could not load the contact fields: ${error.message}`);
  return (data?.data ?? {}) as Record<string, string>;
}

// Saves changed NextCrest-only fields, keeping the other saved values.
export async function saveConversationFields(contactId: string, changed: Record<string, string>): Promise<void> {
  if (!supabase) throw new Error('The database is not connected, so the fields cannot be saved.');
  const current = await getConversationFields(contactId);
  const merged = { ...current, ...changed };
  const { error } = await supabase
    .from('conversation_fields')
    .upsert({ contact_id: contactId, data: merged, updated_at: new Date().toISOString() }, { onConflict: 'contact_id' });
  if (error) throw new Error(`The fields could not be saved: ${error.message}`);
}

export interface OwnerProperty {
  id: string;
  apn: string;
  county: string;
  state: string;
  acres: number;
  marketingStatus: string;
  timesContacted: number;
  lastContactedAt: string | null;
}

// The other properties of the same owner: same name AND mailing address (owner_key, migration 048), not including this one.
// Name alone is not enough, because different owners share common names. Properties with no mailing address have no key.
export async function getOwnerProperties(propertyId: string): Promise<OwnerProperty[]> {
  if (!supabase) return [];
  const { data: self, error: selfError } = await supabase.from('properties').select('owner_key').eq('id', propertyId).maybeSingle();
  if (selfError) throw new Error(`Could not load the owner: ${selfError.message}`);
  const key = self?.owner_key as string | null | undefined;
  if (!key) return [];
  const { data, error } = await supabase
    .from('properties')
    .select('id,apn_raw,internal_id,county,state,acreage,marketing_status,total_contacts,last_contacted_at')
    .eq('owner_key', key)
    .neq('id', propertyId)
    .order('apn_raw')
    .limit(50);
  if (error) throw new Error(`Could not load the owner's properties: ${error.message}`);
  return (data ?? []).map((row) => ({
    id: row.id as string,
    apn: (row.apn_raw as string | null) ?? (row.internal_id as string),
    county: (row.county as string | null) ?? '',
    state: (row.state as string | null) ?? '',
    acres: Number(row.acreage ?? 0),
    marketingStatus: (row.marketing_status as string | null) ?? '',
    timesContacted: Number(row.total_contacts ?? 0),
    lastContactedAt: (row.last_contacted_at as string | null) ?? null,
  }));
}

export interface OwnerSkipTracePhone {
  phone: string;
  rank: number;
  lineType: string | null;
  dncFlags: string[];
}

export interface OwnerSkipTrace {
  // False when this owner has no skip trace on record, or when the signed-in role cannot read skip-trace data.
  traced: boolean;
  outcome: 'matched' | 'no_match' | null;
  skipTraceJobId: string | null;
  tracedAt: string | null;
  phones: OwnerSkipTracePhone[];
}

// The latest skip trace for this property's owner (owner_key), with its phones. Admins and data managers only (migration 066).
export async function getOwnerSkipTrace(propertyId: string): Promise<OwnerSkipTrace> {
  const none: OwnerSkipTrace = { traced: false, outcome: null, skipTraceJobId: null, tracedAt: null, phones: [] };
  if (!supabase) return none;
  const { data: self, error: selfError } = await supabase.from('properties').select('owner_key').eq('id', propertyId).maybeSingle();
  if (selfError) throw new Error(`Could not load the skip trace: ${selfError.message}`);
  const key = self?.owner_key as string | null | undefined;
  if (!key) return none;

  const { data: results, error: resultsError } = await supabase
    .from('skip_trace_results')
    .select('skip_trace_job_id,outcome,traced_at')
    .eq('owner_key', key)
    .order('traced_at', { ascending: false, nullsFirst: false })
    .limit(1);
  if (resultsError) throw new Error(`Could not load the skip trace: ${resultsError.message}`);
  const latest = (results ?? [])[0];
  if (!latest) return none;

  const jobId = latest.skip_trace_job_id as string;
  const { data: phoneRows, error: phoneError } = await supabase
    .from('skip_trace_phones')
    .select('phone_number,phone_rank,line_type,dnc_flags')
    .eq('owner_key', key)
    .eq('skip_trace_job_id', jobId)
    .order('phone_rank');
  if (phoneError) throw new Error(`Could not load the skip-trace phones: ${phoneError.message}`);

  return {
    traced: true,
    outcome: latest.outcome as 'matched' | 'no_match',
    skipTraceJobId: jobId,
    tracedAt: (latest.traced_at as string | null) ?? null,
    phones: (phoneRows ?? []).map((row) => ({
      phone: row.phone_number as string,
      rank: Number(row.phone_rank),
      lineType: (row.line_type as string | null) ?? null,
      dncFlags: (row.dnc_flags as string[] | null) ?? [],
    })),
  };
}

// Pre-order check: which of these owner keys already have a skip trace on record? Used before ordering a new one,
// so an owner is never paid for twice. Asks the database in chunks.
export async function alreadySkipTracedOwnerKeys(keys: string[]): Promise<Set<string>> {
  const traced = new Set<string>();
  if (!supabase || keys.length === 0) return traced;
  for (const part of chunk(keys, 200)) {
    const { data, error } = await supabase.rpc('skip_traced_owner_keys', { p_keys: part });
    if (error) throw new Error(`The skip-trace check could not run: ${error.message}`);
    for (const row of (data ?? []) as { owner_key: string }[]) traced.add(row.owner_key);
  }
  return traced;
}

// Usable-phone check before ordering: which of these owner keys already have a usable number? (owners_with_usable_phone,
// migration 120). An owner in this set is not ordered again. Asks the database in chunks.
export async function ownersWithUsablePhone(keys: string[]): Promise<Set<string>> {
  const usable = new Set<string>();
  if (!supabase || keys.length === 0) return usable;
  for (const part of chunk(keys, 200)) {
    const { data, error } = await supabase.rpc('owners_with_usable_phone', { p_owner_keys: part });
    if (error) throw new Error(`The usable-phone check could not run: ${error.message}`);
    for (const row of (data ?? []) as { owner_key: string }[]) usable.add(row.owner_key);
  }
  return usable;
}

export interface PropertyChange {
  changedAt: string;
  field: string;
  oldValue: string | null;
  newValue: string | null;
  changedBy: string | null;
}

// Status and owner changes for one property, newest first (migration 066). Nothing here is ever edited or deleted.
export async function getPropertyChanges(propertyId: string): Promise<PropertyChange[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from('property_change_history')
    .select('changed_at,field,old_value,new_value,changed_by')
    .eq('property_id', propertyId)
    .order('changed_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(200);
  if (error) throw new Error(`Could not load the change history: ${error.message}`);
  return (data ?? []).map((row) => ({
    changedAt: row.changed_at as string,
    field: row.field as string,
    oldValue: (row.old_value as string | null) ?? null,
    newValue: (row.new_value as string | null) ?? null,
    changedBy: (row.changed_by as string | null) ?? null,
  }));
}

// Adds a phone number to NextCrest's Do Not Call list. Exports leave it out. This does not change SmarterContact's own list,
// which its API does not allow.
export async function addPhoneToDoNotCall(phone: string): Promise<void> {
  if (!supabase) throw new Error('The database is not connected, so the number cannot be added.');
  const digits = phone.replace(/\D/g, '').slice(-10);
  if (digits.length !== 10) throw new Error('This conversation has no 10-digit phone number to add.');
  const { error: upsertError } = await supabase
    .from('phone_numbers')
    .upsert({ phone_number: digits, dnc: true }, { onConflict: 'phone_number' });
  if (upsertError) throw new Error(`The number could not be saved: ${upsertError.message}`);
  const { data, error: readError } = await supabase.from('phone_numbers').select('id').eq('phone_number', digits).single();
  if (readError || !data) throw new Error(`The number could not be read back: ${readError?.message ?? 'not found'}`);
  const { error } = await supabase
    .from('phone_suppressions')
    .upsert({ phone_number_id: data.id, suppression_type: 'dnc', source: 'inbox' }, { onConflict: 'phone_number_id,suppression_type', ignoreDuplicates: true });
  if (error) throw new Error(`The Do Not Call entry could not be saved: ${error.message}`);
}

// ---------- Skip-trace ordering (migration 070) ----------

export type SkipStatus = 'new' | 'traced' | 'pending';

export interface SkipCandidateRow {
  ownerKey: string;
  ownerName: string;
  mailingAddress: string;
  mailingCity: string;
  mailingState: string;
  mailingZip: string;
  propertyId: string;
  apn: string;
  propertyAddress: string;
  propertyCity: string;
  propertyState: string;
  propertyZip: string;
  county: string;
  acres: number;
  ownerProperties: number;
  skipStatus: SkipStatus;
  totalOwners: number;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : value == null ? '' : String(value));

// One row per owner with a full mailing address, and whether the owner is already traced, pending, or new
// (skip_trace_candidates). New owners come first. Admins, owners and data managers only.
export async function getSkipTraceCandidates(state: string | null, county: string | null, limit = 2000): Promise<SkipCandidateRow[]> {
  if (!supabase) return [];
  const { data, error } = await supabase.rpc('skip_trace_candidates', { p_state: state, p_county: county, p_limit: limit });
  if (error) throw new Error(`Could not load the owners: ${error.message}`);
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    ownerKey: text(r.owner_key),
    ownerName: text(r.owner_name),
    mailingAddress: text(r.mailing_address),
    mailingCity: text(r.mailing_city),
    mailingState: text(r.mailing_state),
    mailingZip: text(r.mailing_zip),
    propertyId: text(r.property_id),
    apn: text(r.apn),
    propertyAddress: text(r.property_address),
    propertyCity: text(r.property_city),
    propertyState: text(r.property_state),
    propertyZip: text(r.property_zip),
    county: text(r.county),
    acres: Number(r.acres ?? 0),
    ownerProperties: Number(r.owner_properties ?? 0),
    skipStatus: (r.skip_status as SkipStatus) ?? 'new',
    totalOwners: Number(r.total_owners ?? 0),
  }));
}

// Saves an order after Land Portal accepted it, with the owners in it (record_skip_trace_order).
export async function recordSkipTraceOrder(args: {
  jobId: string;
  testMode: boolean;
  tokensLeft: number | null;
  owners: { owner_key: string; property_id: string }[];
}): Promise<string> {
  if (!supabase) throw new Error('The database is not connected, so the order cannot be recorded.');
  const { data, error } = await supabase.rpc('record_skip_trace_order', {
    p_job_id: args.jobId,
    p_test_mode: args.testMode,
    p_tokens_left: args.tokensLeft,
    p_owners: args.owners,
  });
  if (error) throw new Error(`The order could not be recorded: ${error.message}`);
  return data as string;
}

export interface SkipTraceOrderRow {
  id: string;
  createdAt: string;
  jobId: string;
  testMode: boolean;
  ownerCount: number;
  tokensLeft: number | null;
  // From the Land Portal order history, once it has been synced.
  status: string | null;
  successRows: number | null;
  noMatchRows: number | null;
}

// Orders placed from the app, newest first, with their Land Portal status when the order history has been synced.
export async function listSkipTraceOrders(limit = 30): Promise<SkipTraceOrderRow[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from('skip_trace_orders')
    .select('id,created_at,landportal_job_id,test_mode,owner_count,tokens_left')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Could not load the skip-trace orders: ${error.message}`);
  const orders = (data ?? []) as Record<string, unknown>[];
  if (orders.length === 0) return [];
  const history = await supabase
    .from('landportal_order_history')
    .select('id,status,success_rows,no_match_rows')
    .in('id', orders.map((o) => `skip_trace:${text(o.landportal_job_id)}`));
  const byId = new Map(((history.data ?? []) as Record<string, unknown>[]).map((h) => [text(h.id), h]));
  return orders.map((o) => {
    const h = byId.get(`skip_trace:${text(o.landportal_job_id)}`);
    return {
      id: text(o.id),
      createdAt: text(o.created_at),
      jobId: text(o.landportal_job_id),
      testMode: o.test_mode === true,
      ownerCount: Number(o.owner_count ?? 0),
      tokensLeft: o.tokens_left == null ? null : Number(o.tokens_left),
      status: h ? text(h.status) : null,
      successRows: h && h.success_rows != null ? Number(h.success_rows) : null,
      noMatchRows: h && h.no_match_rows != null ? Number(h.no_match_rows) : null,
    };
  });
}

// ---------- Unified marketing timeline (migration 069) ----------

export interface MarketingTimelineRow {
  occurredAt: string | null;
  propertyId: string;
  apn: string;
  platform: string;
  channel: string;
  direction: string;
  campaign: string | null;
  phone: string | null;
  detail: string | null;
}

// Every outreach to a property across platforms, newest first. With includeOwner it also covers the same owner's other
// properties, so a person is not contacted twice through different parcels (property_marketing_timeline).
export async function getMarketingTimeline(propertyId: string, includeOwner = true): Promise<MarketingTimelineRow[]> {
  if (!supabase) return [];
  const { data, error } = await supabase.rpc('property_marketing_timeline', { p_property_id: propertyId, p_include_owner: includeOwner, p_limit: 300 });
  if (error) throw new Error(`Could not load the marketing history: ${error.message}`);
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    occurredAt: (r.occurred_at as string | null) ?? null,
    propertyId: text(r.property_id),
    apn: text(r.apn),
    platform: text(r.platform),
    channel: text(r.channel),
    direction: text(r.direction),
    campaign: (r.campaign as string | null) ?? null,
    phone: (r.phone as string | null) ?? null,
    detail: (r.detail as string | null) ?? null,
  }));
}

// ---------- Audit log (migration 069) ----------

export interface AuditLogRow {
  id: string;
  at: string;
  user: string;
  action: string;
  entityType: string | null;
  entityId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  source: string | null;
}

// The newest audit log rows. Only admins and owners can read the log; anyone else gets an empty list.
export async function listAuditLog(limit = 100): Promise<AuditLogRow[]> {
  if (!supabase) return [];
  const [log, people] = await Promise.all([
    supabase.from('activity_logs').select('id,created_at,user_id,action,entity_type,entity_id,before_values,after_values,source').order('created_at', { ascending: false }).limit(limit),
    supabase.from('profiles').select('id,full_name,email'),
  ]);
  if (log.error) throw new Error(`Could not load the audit log: ${log.error.message}`);
  const who = new Map(((people.data ?? []) as { id: string; full_name: string | null; email: string }[]).map((p) => [p.id, p.full_name || p.email]));
  return ((log.data ?? []) as Record<string, unknown>[]).map((r) => ({
    id: text(r.id),
    at: text(r.created_at),
    user: typeof r.user_id === 'string' ? (who.get(r.user_id) ?? 'Someone') : 'System',
    action: text(r.action),
    entityType: (r.entity_type as string | null) ?? null,
    entityId: (r.entity_id as string | null) ?? null,
    before: (r.before_values as Record<string, unknown> | null) ?? null,
    after: (r.after_values as Record<string, unknown> | null) ?? null,
    source: (r.source as string | null) ?? null,
  }));
}

// ---------- Skip-trace file import (migration 071) ----------

export interface SkipTraceImportResult {
  applied: boolean;
  already_imported: boolean;
  rows_total: number;
  via_column: number;
  via_parcel: number;
  via_name_address: number;
  unmatched: number;
  owners: number;
  owners_with_phone: number;
  owners_already_traced: number;
  phones: number;
  phones_added: number;
}

// Matches a skip-trace output file to owners and, with apply, saves its phones (skip_trace_import). Nothing is written
// without apply. Admins, owners and data managers only.
export async function runSkipTraceImport(args: {
  filename: string;
  provider: string;
  jobId: string;
  rows: import('@/lib/skipTraceFile').ImportRow[];
  apply: boolean;
}): Promise<SkipTraceImportResult> {
  if (!supabase) throw new Error('The database is not connected, so the file cannot be checked.');
  const { data, error } = await supabase.rpc('skip_trace_import', {
    p_filename: args.filename,
    p_provider: args.provider,
    p_job_id: args.jobId,
    p_rows: args.rows,
    p_apply: args.apply,
  });
  if (error) throw new Error(`The skip-trace file could not be ${args.apply ? 'saved' : 'checked'}: ${error.message}`);
  return data as SkipTraceImportResult;
}

export interface SkipTraceImportRow {
  id: string;
  createdAt: string;
  filename: string;
  provider: string;
  rowsTotal: number;
  rowsMatched: number;
  rowsUnmatched: number;
  owners: number;
  phonesAdded: number;
}

// Saved skip-trace files, newest first.
export async function listSkipTraceImports(limit = 20): Promise<SkipTraceImportRow[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from('skip_trace_imports')
    .select('id,created_at,filename,provider,rows_total,rows_matched,rows_unmatched,owners,phones_added')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Could not load the skip-trace files: ${error.message}`);
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    id: text(r.id),
    createdAt: text(r.created_at),
    filename: text(r.filename),
    provider: text(r.provider),
    rowsTotal: Number(r.rows_total ?? 0),
    rowsMatched: Number(r.rows_matched ?? 0),
    rowsUnmatched: Number(r.rows_unmatched ?? 0),
    owners: Number(r.owners ?? 0),
    phonesAdded: Number(r.phones_added ?? 0),
  }));
}

// ---------- Lead status history and combined upload log (migration 072) ----------

export interface LeadHistoryRow {
  changedAt: string;
  contactId: string;
  contactName: string;
  propertyId: string;
  apn: string;
  added: string[];
  removed: string[];
  labelsAfter: string[];
  source: 'sync' | 'app';
}

// Changes to the SmarterContact labels (lead status) of the conversations linked to a property, and with includeOwner to
// the same owner's other properties. Newest first (property_lead_history).
export async function getLeadHistory(propertyId: string, includeOwner = true): Promise<LeadHistoryRow[]> {
  if (!supabase) return [];
  const { data, error } = await supabase.rpc('property_lead_history', { p_property_id: propertyId, p_include_owner: includeOwner, p_limit: 300 });
  if (error) throw new Error(`Could not load the lead status history: ${error.message}`);
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    changedAt: text(r.changed_at),
    contactId: text(r.contact_id),
    contactName: text(r.contact_name),
    propertyId: text(r.property_id),
    apn: text(r.apn),
    added: (r.added as string[] | null) ?? [],
    removed: (r.removed as string[] | null) ?? [],
    labelsAfter: (r.labels_after as string[] | null) ?? [],
    source: r.source === 'app' ? 'app' : 'sync',
  }));
}

export type UploadKind = 'property_import' | 'smartercontact_history' | 'marketing_platform' | 'skip_trace_file';

export interface UploadHistoryRow {
  kind: UploadKind;
  refId: string;
  createdAt: string;
  user: string;
  filename: string;
  source: string;
  tags: string[];
  rowsTotal: number;
  rowsSaved: number;
  status: string;
}

// Every file ever saved, of every kind, newest first (the upload_history view). Each role sees the kinds it may read.
export async function listUploadHistory(limit = 100): Promise<UploadHistoryRow[]> {
  if (!supabase) return [];
  const [log, people] = await Promise.all([
    supabase.from('upload_history').select('kind,ref_id,created_at,created_by,filename,source,tags,rows_total,rows_saved,status').order('created_at', { ascending: false }).limit(limit),
    supabase.from('profiles').select('id,full_name,email'),
  ]);
  if (log.error) throw new Error(`Could not load the upload log: ${log.error.message}`);
  const who = new Map(((people.data ?? []) as { id: string; full_name: string | null; email: string }[]).map((p) => [p.id, p.full_name || p.email]));
  return ((log.data ?? []) as Record<string, unknown>[]).map((r) => ({
    kind: r.kind as UploadKind,
    refId: text(r.ref_id),
    createdAt: text(r.created_at),
    user: typeof r.created_by === 'string' ? (who.get(r.created_by) ?? 'Someone') : 'System',
    filename: text(r.filename),
    source: text(r.source),
    tags: (r.tags as string[] | null) ?? [],
    rowsTotal: Number(r.rows_total ?? 0),
    rowsSaved: Number(r.rows_saved ?? 0),
    status: text(r.status),
  }));
}

// ---------- Automatic skip-trace sync (migration 074) ----------

export interface SkipTraceSyncStatus {
  lastCheckedAt: string | null;
  loaded: number;
  skipped: number;
  failed: number;
  recent: { jobId: string; status: 'loaded' | 'skipped' | 'failed'; note: string | null; checkedAt: string }[];
}

// What the scheduled sync has handled so far (skip_trace_sync_log). Admins, owners and data managers only.
export async function getSkipTraceSyncStatus(): Promise<SkipTraceSyncStatus> {
  const empty: SkipTraceSyncStatus = { lastCheckedAt: null, loaded: 0, skipped: 0, failed: 0, recent: [] };
  if (!supabase) return empty;
  const { data, error } = await supabase.from('skip_trace_sync_log').select('job_id,status,note,checked_at').order('checked_at', { ascending: false }).limit(500);
  if (error) throw new Error(`Could not load the sync status: ${error.message}`);
  const rows = (data ?? []) as { job_id: string; status: 'loaded' | 'skipped' | 'failed'; note: string | null; checked_at: string }[];
  return {
    lastCheckedAt: rows[0]?.checked_at ?? null,
    loaded: rows.filter((r) => r.status === 'loaded').length,
    skipped: rows.filter((r) => r.status === 'skipped').length,
    failed: rows.filter((r) => r.status === 'failed').length,
    recent: rows.slice(0, 5).map((r) => ({ jobId: r.job_id, status: r.status, note: r.note, checkedAt: r.checked_at })),
  };
}

export interface SkipTraceSyncResult {
  ok: boolean;
  jobsOnAccount: number;
  waiting: number;
  loaded: { job: string; rows: number; owners: number; phones: number }[];
  skipped: { job: string; reason: string }[];
  failed: { job: string; reason: string }[];
}

// Runs the sync now, instead of waiting for the next scheduled run (the skiptrace-sync function).
export async function runSkipTraceSyncNow(): Promise<SkipTraceSyncResult> {
  if (!supabase) throw new Error('The database is not connected.');
  const { data, error } = await supabase.functions.invoke('skiptrace-sync', { body: {} });
  if (error) throw new Error(`The check could not run: ${error.message}`);
  const result = data as SkipTraceSyncResult & { error?: string };
  if (!result?.ok) throw new Error(result?.error ?? 'The check could not run.');
  return result;
}

// ---------- Land Portal skip-trace history next to our data (migration 075) ----------

export interface SkipTraceJobTotals {
  jobId: string;
  owners: number;
  ownersWithPhone: number;
  phones: number;
}

// What we hold for each Land Portal job: owners, owners with a phone, and phones (skip_trace_job_summary).
export async function getSkipTraceJobTotals(): Promise<Map<string, SkipTraceJobTotals>> {
  const out = new Map<string, SkipTraceJobTotals>();
  if (!supabase) return out;
  const { data, error } = await supabase.rpc('skip_trace_job_summary');
  if (error) throw new Error(`Could not load the skip-trace totals: ${error.message}`);
  for (const r of (data ?? []) as Record<string, unknown>[]) {
    out.set(text(r.job_id), { jobId: text(r.job_id), owners: Number(r.owners ?? 0), ownersWithPhone: Number(r.owners_with_phone ?? 0), phones: Number(r.phones ?? 0) });
  }
  return out;
}

// How the automatic sync handled each job (skip_trace_sync_log), by Land Portal job id.
export async function getSkipTraceSyncByJob(): Promise<Map<string, 'loaded' | 'skipped' | 'failed'>> {
  const out = new Map<string, 'loaded' | 'skipped' | 'failed'>();
  if (!supabase) return out;
  const { data, error } = await supabase.from('skip_trace_sync_log').select('job_id,status').limit(2000);
  if (error) throw new Error(`Could not load the sync log: ${error.message}`);
  for (const r of (data ?? []) as { job_id: string; status: 'loaded' | 'skipped' | 'failed' }[]) out.set(r.job_id, r.status);
  return out;
}

// The numbers marked wrong_number for each property (property id -> numbers), for the re-skip export. Read-only.
export async function getWrongPhonesByProperty(propertyIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!supabase || propertyIds.length === 0) return out;
  const client = supabase;

  const wrongPhoneIds = new Set<string>();
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await client
      .from('phone_suppressions')
      .select('id,phone_number_id')
      .eq('suppression_type', 'wrong_number')
      .order('id', { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`The wrong numbers could not be loaded: ${error.message}`);
    for (const row of (data ?? []) as { phone_number_id: string }[]) wrongPhoneIds.add(row.phone_number_id);
    if ((data ?? []).length < pageSize) break;
  }
  if (wrongPhoneIds.size === 0) return out;

  const chunk = 200;
  for (let i = 0; i < propertyIds.length; i += chunk) {
    const ids = propertyIds.slice(i, i + chunk);
    const { data, error } = await client
      .from('property_phones')
      .select('property_id,phone_number_id,phone_numbers(phone_number)')
      .in('property_id', ids);
    if (error) throw new Error(`The phone numbers for the export could not be loaded: ${error.message}`);
    for (const row of (data ?? []) as unknown as { property_id: string; phone_number_id: string; phone_numbers: { phone_number: string } | null }[]) {
      const number = row.phone_numbers?.phone_number;
      if (!number || !wrongPhoneIds.has(row.phone_number_id)) continue;
      const list = out.get(row.property_id) ?? [];
      if (!list.includes(number)) list.push(number);
      out.set(row.property_id, list);
    }
  }
  return out;
}

// The Land Portal fields of each property (properties.import_fields), for the texter file. Read in chunks, only for the
// lots being exported, so the whole list is never loaded with these large fields.
export async function getTexterFields(ids: string[]): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  if (!supabase) return out;
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase.from('properties').select('id,import_fields').in('id', ids.slice(i, i + 200));
    if (error) throw new Error(`Could not load the property fields for the file: ${error.message}`);
    for (const row of data ?? []) out.set(row.id as string, (row.import_fields as Record<string, unknown>) ?? {});
  }
  return out;
}

// The records of one county only, for the export screen. Reads by primary key within the county, so the export does
// not wait for the whole property list (which can take minutes on a large database).
export async function getCountyRecords(state: string, county: string): Promise<DataResult<LandRecord[]>> {
  if (!supabase) return wrap([], 'none');
  const client = supabase;
  const [verifications] = await Promise.all([fetchOwnerVerifications(), loadFollowUpRules()]);
  const out: LandRecord[] = [];
  let last: string | null = null;
  for (;;) {
    let query = client
      .from('properties')
      .select(PROPERTY_SELECT)
      .eq('state', state)
      .eq('county', county)
      .order('id')
      .limit(1000);
    if (last !== null) query = query.gt('id', last);
    const { data, error } = await query;
    if (error) throw new Error(`Could not load the county's properties: ${error.message}`);
    const page = (data ?? []) as unknown as PropertyRow[];
    for (const row of page) out.push(toLandRecord(row, verifications.get(row.owner_key ?? '')));
    if (page.length < 1000) break;
    last = page[page.length - 1].id;
  }
  return wrap(out, 'supabase');
}
