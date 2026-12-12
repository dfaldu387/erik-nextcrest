// Reads a SmarterContact labels export, plans it against the inbox, and applies the plan through
// smartercontact_labels_apply (supabase/migrations/115_smartercontact_labels_import.sql).
import { supabase } from './supabase';
import {
  type ExistingContact,
  type LabelExportRow,
  type LabelImportPlan,
  phone10,
  planLabelImport,
  splitLabels,
} from './smartercontactLabels';

const REQUIRED = ['Phone', 'Labels'];
/**
 * Contacts per RPC call. The app aborts a database call after 30 s (DB_REQUEST_TIMEOUT_MS), and the server keeps
 * running the batch after that, so a batch must finish inside 30 s. Each verifying label change runs the owner
 * verification rule (about 0.4 s a row), so 25 rows, plus their pairs, take roughly 10–20 s.
 */
export const LABEL_BATCH_SIZE = 25;
const PAGE = 1000;

export interface ParsedLabelsExport {
  rows: LabelExportRow[];
  error?: string;
}

/** Turns a parsed CSV table (header row first) into label rows. Needs Phone and Labels columns. */
export function labelRowsFromTable(table: string[][]): ParsedLabelsExport {
  if (table.length < 2) return { rows: [], error: 'The file needs a header row and at least one contact row.' };
  const headers = table[0].map((h) => h.trim());
  const missing = REQUIRED.filter((name) => !headers.includes(name));
  if (missing.length > 0) {
    return { rows: [], error: `This is not a SmarterContact labels export. Missing column: ${missing.join(', ')}.` };
  }
  const col = (name: string) => headers.indexOf(name);
  const iPhone = col('Phone');
  const iLabels = col('Labels');
  const iFirst = headers.indexOf('First name');
  const iLast = headers.indexOf('Last name');
  const iEmail = headers.indexOf('Email');
  const iOwner = headers.indexOf('Owner Full Name');

  const rows: LabelExportRow[] = [];
  for (const cells of table.slice(1)) {
    const name = [iFirst, iLast]
      .map((i) => (i >= 0 ? (cells[i] ?? '').trim() : ''))
      .filter(Boolean)
      .join(' ') || (iOwner >= 0 ? (cells[iOwner] ?? '').trim() : '');
    rows.push({
      phone10: phone10(cells[iPhone] ?? ''),
      name,
      email: iEmail >= 0 ? (cells[iEmail] ?? '').trim() : '',
      labels: splitLabels(cells[iLabels] ?? ''),
    });
  }
  return { rows };
}

/** Splits a list into consecutive batches of at most `size` items. */
export function batches<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Reads every contact in the inbox (paged), keyed by its 10-digit phone. The first contact seen for a phone wins. */
export async function readExistingContacts(): Promise<Map<string, ExistingContact>> {
  if (!supabase) throw new Error('The database is not connected, so the labels cannot be checked.');
  const map = new Map<string, ExistingContact>();
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('smartercontact_conversations')
      .select('contact_id,phone,labels')
      .order('contact_id')
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`The inbox could not be read: ${error.message}`);
    const page = (data ?? []) as { contact_id: string; phone: string | null; labels: string[] | null }[];
    for (const c of page) {
      const p = phone10(c.phone ?? '');
      if (p.length === 10 && !map.has(p)) map.set(p, { contactId: c.contact_id, labels: c.labels ?? [] });
    }
    if (page.length < PAGE) break;
  }
  return map;
}

/** Loads the inbox and plans the import. Reads only; nothing is saved. */
export async function previewLabelsImport(rows: LabelExportRow[]): Promise<LabelImportPlan> {
  return planLabelImport(rows, await readExistingContacts());
}

export interface LabelsApplyResult {
  inserted: number;
  updated: number;
}

/**
 * Saves the plan in batches. Inserts and updates go first, then the history rows, so each history row finds its
 * contact and phone when the verification trigger runs.
 */
export async function applyLabelsImport(
  filename: string,
  plan: LabelImportPlan,
  account = 'primary',
  onProgress?: (done: number, total: number) => void,
): Promise<LabelsApplyResult> {
  if (!supabase) throw new Error('The database is not connected, so the labels cannot be saved.');
  const total = plan.inserts.length + plan.updates.length + plan.history.length;
  let done = 0;
  const result: LabelsApplyResult = { inserted: 0, updated: 0 };

  const send = async (part: Partial<Pick<LabelImportPlan, 'inserts' | 'updates' | 'history'>>) => {
    const { data, error } = await supabase!.rpc('smartercontact_labels_apply', {
      p_filename: filename,
      p_plan: { account, ...part },
    });
    if (error) throw new Error(`The labels could not be saved: ${error.message}`);
    const r = data as { inserted: number; updated: number };
    result.inserted += r.inserted;
    result.updated += r.updated;
  };

  // Phase 1: contacts. Pair each insert batch with the update batch at the same index.
  const insertBatches = batches(plan.inserts, LABEL_BATCH_SIZE);
  const updateBatches = batches(plan.updates, LABEL_BATCH_SIZE);
  const contactBatches = Math.max(insertBatches.length, updateBatches.length);
  for (let i = 0; i < contactBatches; i++) {
    const part = { inserts: insertBatches[i] ?? [], updates: updateBatches[i] ?? [] };
    done += part.inserts.length + part.updates.length;
    await send(part);
    onProgress?.(done, total);
  }

  // History is written by the database trigger on each label change (migration 116), so no history phase is needed.
  onProgress?.(total, total);
  return result;
}
