// Plans a SmarterContact labels import. The Labels export holds each contact's labels at export time, and it replaces the
// sync that used to keep smartercontact_conversations (the inbox) and its labels up to date. Pure functions: no database
// access here. The caller reads the existing contacts, applies the plan, and writes conversation_label_history rows for
// the labels that were added, so the existing verification trigger (migration 111) runs for them.

/** One row of a SmarterContact labels export, reduced to what the import needs. */
export interface LabelExportRow {
  phone10: string;
  name: string;
  email: string;
  labels: string[];
}

/** A contact already in smartercontact_conversations, keyed by its last 10 phone digits. */
export interface ExistingContact {
  contactId: string;
  labels: string[];
}

export interface LabelImportPlan {
  /** Existing contacts whose labels change. `added` are the labels that are new to the contact. */
  updates: { contactId: string; labels: string[]; added: string[] }[];
  /** Contacts not in the inbox yet. They get a csv- contact id so they never clash with SmarterContact's own ids. */
  inserts: { contactId: string; phone10: string; name: string; email: string; labels: string[] }[];
  /** One entry per contact with labels added. These rows drive the verification trigger. `labels` is the full set after the import. */
  history: { contactId: string; added: string[]; labels: string[] }[];
  /** Existing contacts whose labels already match the export. */
  unchanged: number;
  /** Rows with no usable 10-digit phone, which cannot be matched. */
  skippedNoPhone: number;
  /** Duplicate phone rows in the file. The last row for a phone wins. */
  duplicateRows: number;
}

/** Last 10 digits of a phone, or '' when fewer than 10 digits are present. */
export function phone10(value: string): string {
  const digits = (value || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

/** Splits a Labels cell on commas, semicolons or pipes; trims, drops blanks, and removes repeats (case-insensitive). */
export function splitLabels(value: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of (value || '').split(/[,;|]/)) {
    const label = raw.trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
  }
  return out;
}

const key = (label: string) => label.trim().toLowerCase();

/** The labels of a plan row, compared without case, order or spacing. */
function sameLabels(a: string[], b: string[]): boolean {
  const ka = new Set(a.map(key));
  const kb = new Set(b.map(key));
  if (ka.size !== kb.size) return false;
  for (const k of ka) if (!kb.has(k)) return false;
  return true;
}

/**
 * Plans the import. `existing` maps a 10-digit phone to the contact in the inbox. Each phone appears once in the plan:
 * when the file repeats a phone, the last row wins.
 */
export function planLabelImport(rows: LabelExportRow[], existing: ReadonlyMap<string, ExistingContact>): LabelImportPlan {
  const byPhone = new Map<string, LabelExportRow>();
  let skippedNoPhone = 0;
  let duplicateRows = 0;
  for (const row of rows) {
    if (row.phone10.length !== 10) {
      skippedNoPhone += 1;
      continue;
    }
    if (byPhone.has(row.phone10)) duplicateRows += 1;
    byPhone.set(row.phone10, row);
  }

  const plan: LabelImportPlan = { updates: [], inserts: [], history: [], unchanged: 0, skippedNoPhone, duplicateRows };

  for (const [phone, row] of byPhone) {
    const contact = existing.get(phone);
    if (contact) {
      if (sameLabels(contact.labels, row.labels)) {
        plan.unchanged += 1;
        continue;
      }
      const have = new Set(contact.labels.map(key));
      const added = row.labels.filter((l) => !have.has(key(l)));
      plan.updates.push({ contactId: contact.contactId, labels: row.labels, added });
      if (added.length > 0) plan.history.push({ contactId: contact.contactId, added, labels: row.labels });
      continue;
    }
    const contactId = `csv-${phone}`;
    plan.inserts.push({ contactId, phone10: phone, name: row.name, email: row.email, labels: row.labels });
    if (row.labels.length > 0) plan.history.push({ contactId, added: row.labels, labels: row.labels });
  }

  return plan;
}

/** Labels that make an owner verified or likely (migration 111 and 110). Used to count what the import will change. */
export const VERIFYING_LABELS = ['nurture', 'nuture', 'fu', 'fu-lt', 'fu-offer', 'lead-fu', 'ni', 'not interested'];

export function triggersVerification(added: string[]): boolean {
  return added.some((l) => VERIFYING_LABELS.includes(key(l)));
}
