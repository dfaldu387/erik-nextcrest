// Prepares a skip-trace output file (downloaded from Land Portal or another provider) for skip_trace_import (migration 071).
// Pure functions: the matching to owners happens in the database, which holds the properties.

import { parseCsv } from './csv.ts';
import type { SkipTracePhone, SkipTraceRow } from './skipTrace.ts';

// One row of the file, with only what the database needs to match it to an owner and store its phones.
export interface ImportRow {
  owner_key: string;
  apn: string;
  state: string;
  county: string;
  name: string;
  mail_address: string;
  mail_state: string;
  mail_zip: string;
  property_id: string;
  phones: SkipTracePhone[];
}

// Most rows in one file. Bigger files should be split. (The database accepts up to 50,000.)
export const MAX_IMPORT_ROWS = 20000;

export function toImportRows(rows: SkipTraceRow[]): ImportRow[] {
  return rows.map((r) => ({
    owner_key: r.ownerKey ?? '',
    apn: r.identity.apn,
    state: r.identity.propertyState,
    county: r.identity.county,
    name: r.identity.name,
    mail_address: r.identity.mailAddress,
    mail_state: r.identity.mailState,
    mail_zip: r.identity.mailZip,
    property_id: r.identity.propertyId,
    phones: r.phones,
  }));
}

// A skip-trace output has a "Phone" column. Anything else (a property export, a contact list) is not one.
export function looksLikeSkipTraceFile(text: string): boolean {
  const [header = []] = parseCsv(text.replace(/^﻿/, ''));
  return header.some((h) => h.trim().toLowerCase() === 'phone');
}

// The id of a file: "import:" and the first 32 hex digits of the SHA-256 of its content. The same file always gets the
// same id, so saving it twice changes nothing.
export async function jobIdForFile(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `import:${hex.slice(0, 32)}`;
}
