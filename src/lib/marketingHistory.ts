// Reads a marketing export from any platform (direct mail, cold calling, email, other SMS tools) into the rows that
// marketing_platform_import (migration 067) matches to properties. Platforms name their columns differently, so each
// field is found by a list of common header names, ignoring case, spacing and punctuation.

import { parseCsv } from './csv.ts';

export interface MarketingRow {
  apn: string;
  state: string;
  county: string;
  owner: string;
  phone: string;
  date: string | null; // ISO date, null when the file has none or it is unreadable
  campaign: string; // empty when the file has no campaign column; the upload's campaign name is used then
}

export interface ParsedMarketingFile {
  rows: MarketingRow[];
  error: string | null;
  // Which file column was used for each field, so the screen can show how the file was read.
  mapping: Record<keyof MarketingRow, string | null>;
}

const ALIASES: Record<keyof MarketingRow, string[]> = {
  apn: ['apn', 'parcel', 'parcel number', 'parcel id', 'parcel no', 'parcelnumb', 'parcel apn'],
  state: ['state', 'parcel state', 'property state', 'situs state', 'situsstate'],
  county: ['county', 'parcel county', 'property county', 'situs county', 'situscounty'],
  owner: ['owner', 'owner name', 'owner full name', 'full name', 'name', 'contact name', 'ownername1full'],
  phone: ['phone', 'phone number', 'mobile', 'mobile phone', 'cell', 'cell phone', 'phone 1'],
  date: ['date', 'date sent', 'sent date', 'sent', 'date added', 'mail date', 'mailed date', 'call date', 'send date', 'drop date'],
  campaign: ['campaign', 'campaign name', 'list', 'list name', 'drop', 'tag', 'mailing'],
};

const REQUIRED: (keyof MarketingRow)[] = ['apn', 'state', 'county'];

function normalize(header: string): string {
  return header.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// "7/29/2026", "07-29-2026" and "2026-07-29" (with or without a time) become "2026-07-29". Anything else is null.
export function toIsoDate(value: string): string | null {
  const text = value.trim();
  let year: string;
  let month: string;
  let day: string;
  let m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T].*)?$/);
  if (m) [, year, month, day] = m;
  else {
    m = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    if (!m) return null;
    [, month, day, year] = m;
  }
  const mo = Number(month);
  const d = Number(day);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${year}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function parseMarketingFile(text: string): ParsedMarketingFile {
  const empty = { apn: null, state: null, county: null, owner: null, phone: null, date: null, campaign: null };
  const table = parseCsv(text.replace(/^﻿/, ''));
  if (table.length < 2) return { rows: [], error: 'The file needs a header row and at least one row.', mapping: empty };

  const headers = table[0].map((h) => h.trim());
  const normalized = headers.map(normalize);
  const index: Record<string, number> = {};
  const mapping: ParsedMarketingFile['mapping'] = { ...empty };
  for (const field of Object.keys(ALIASES) as (keyof MarketingRow)[]) {
    // The first alias in the list that matches a column wins, so "parcel county" beats a bare "county" only if listed first.
    for (const alias of ALIASES[field]) {
      const at = normalized.indexOf(alias);
      if (at >= 0) {
        index[field] = at;
        mapping[field] = headers[at];
        break;
      }
    }
  }

  const missing = REQUIRED.filter((f) => index[f] === undefined);
  if (missing.length > 0) {
    return { rows: [], error: `Could not find a column for: ${missing.join(', ')}. The file needs APN, county and state columns.`, mapping };
  }

  const cell = (cells: string[], field: keyof MarketingRow) => (index[field] === undefined ? '' : (cells[index[field]] ?? '').trim());
  const rows: MarketingRow[] = table
    .slice(1)
    .filter((cells) => cells.some((c) => c.trim() !== ''))
    .map((cells) => ({
      apn: cell(cells, 'apn'),
      state: cell(cells, 'state'),
      county: cell(cells, 'county'),
      owner: cell(cells, 'owner'),
      phone: cell(cells, 'phone'),
      date: toIsoDate(cell(cells, 'date')),
      campaign: cell(cells, 'campaign'),
    }));

  return { rows, error: null, mapping };
}

// The channels marketing_platform_import accepts. Keep in step with the function in migration 067.
export const PLATFORM_CHANNELS = [
  { value: 'direct_mail', label: 'Direct mail' },
  { value: 'cold_call', label: 'Cold calling' },
  { value: 'email', label: 'Email' },
  { value: 'sms', label: 'SMS (other tool)' },
  { value: 'other', label: 'Other' },
] as const;

export type PlatformChannel = (typeof PLATFORM_CHANNELS)[number]['value'];
