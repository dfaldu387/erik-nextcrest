// Reads a Land Portal skip-trace output file into the rows skip_trace_ingest() matches to owners.
//
// This follows the same rules as src/lib/skipTrace.ts (parseSkipTraceCsv) and src/lib/skipTraceFile.ts (toImportRows). It is a
// separate copy because an Edge Function bundles only its own folder. server/sync/skiptraceSyncParse.test.ts runs both
// readers on the same files and fails if they ever differ, so change them together.
//
// No imports, so it runs unchanged in Deno and in Node.

export interface PhoneOut {
  phone: string; // 10 digits
  rank: number; // 1 = Phone, 2..6 = Alt Phone 1..5
  lineType: string | null;
  dncFlags: string[];
}

export interface IngestRow {
  owner_key: string;
  apn: string;
  state: string;
  county: string;
  name: string;
  mail_address: string;
  mail_state: string;
  mail_zip: string;
  property_id: string;
  phones: PhoneOut[];
}

// Parses RFC 4180-style CSV (quoted fields, escaped quotes, CRLF or LF). Blank lines are skipped.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  row.push(field);
  if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  return rows;
}

function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) return digits.slice(1);
  if (digits.length === 10) return digits;
  return null;
}

const OWNER_KEY_LABEL = 'nc_owner_key';
const DNC_FLAG_COLUMNS = ['DNC', 'DNC Litigator', 'DNC Complainers', 'DNC Federal'];
const PHONE_SLOTS = [
  { label: 'Phone', rank: 1, hasDetails: true },
  { label: 'Alt Phone 1', rank: 2, hasDetails: true },
  { label: 'Alt Phone 2', rank: 3, hasDetails: false },
  { label: 'Alt Phone 3', rank: 4, hasDetails: false },
  { label: 'Alt Phone 4', rank: 5, hasDetails: false },
  { label: 'Alt Phone 5', rank: 6, hasDetails: false },
];
const IDENTITY_HEADERS = {
  apn: ['apn', 'parcel apn', 'parcel number'],
  propertyState: ['parcel state', 'property state', 'state'],
  county: ['parcel county', 'property county', 'county'],
  fullName: ['owner 1 full name', 'owner name(s)', 'owner name', 'owner full name', 'full name'],
  firstName: ['first name', 'owner 1 first name'],
  lastName: ['last name', 'owner 1 last name'],
  mailAddress: ['mail full address', 'mailing address', 'mail address'],
  mailState: ['mail state', 'mailing state'],
  mailZip: ['mail zip', 'mailing zip'],
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Headers = Map<string, number>;

function cell(headers: Headers, cells: string[], label: string): string {
  const index = headers.get(label.toLowerCase());
  return index === undefined ? '' : (cells[index] ?? '').trim();
}

function firstCell(headers: Headers, cells: string[], labels: readonly string[]): string {
  for (const label of labels) {
    const value = cell(headers, cells, label);
    if (value) return value;
  }
  return '';
}

// The owner key, when the order sent one. Land Portal copies custom_field_1 into "Input custom_field_1" (a real output file)
// or "custom_field_1". An owner key always contains "|", which keeps a plain row number from being mistaken for one.
function ownerKeyOf(headers: Headers, cells: string[]): string {
  const direct = cell(headers, cells, OWNER_KEY_LABEL);
  if (direct) return direct;
  const custom = firstCell(headers, cells, ['custom_field_1', 'input custom_field_1']);
  return custom.includes('|') ? custom : '';
}

export function parseSkipTraceOutput(text: string): IngestRow[] {
  const [headerRow = [], ...dataRows] = parseCsv(text.replace(/^﻿/, ''));
  const headers: Headers = new Map();
  headerRow.forEach((h, i) => {
    const key = h.trim().toLowerCase().replace(/\s+/g, ' ');
    if (key && !headers.has(key)) headers.set(key, i);
  });

  return dataRows.map((cells) => {
    const phones: PhoneOut[] = [];
    for (const slot of PHONE_SLOTS) {
      const phone = normalizePhone(cell(headers, cells, slot.label));
      if (!phone) continue;
      const dncFlags = slot.hasDetails
        ? DNC_FLAG_COLUMNS.flatMap((flag) => {
            const value = cell(headers, cells, `${slot.label} (${flag})`);
            return value ? [value] : [];
          })
        : [];
      phones.push({
        phone,
        rank: slot.rank,
        lineType: slot.hasDetails ? cell(headers, cells, `${slot.label} (Line Type)`) || null : null,
        dncFlags,
      });
    }

    const first = firstCell(headers, cells, IDENTITY_HEADERS.firstName);
    const last = firstCell(headers, cells, IDENTITY_HEADERS.lastName);
    // Land Portal writes a full name as "LAST FIRST", so a first and last name column are joined the same way.
    const name = firstCell(headers, cells, IDENTITY_HEADERS.fullName) || [last, first].filter(Boolean).join(' ');
    const custom2 = firstCell(headers, cells, ['custom_field_2', 'input custom_field_2']);
    return {
      owner_key: ownerKeyOf(headers, cells),
      apn: firstCell(headers, cells, IDENTITY_HEADERS.apn),
      state: firstCell(headers, cells, IDENTITY_HEADERS.propertyState),
      county: firstCell(headers, cells, IDENTITY_HEADERS.county),
      name,
      mail_address: firstCell(headers, cells, IDENTITY_HEADERS.mailAddress),
      mail_state: firstCell(headers, cells, IDENTITY_HEADERS.mailState),
      mail_zip: firstCell(headers, cells, IDENTITY_HEADERS.mailZip),
      property_id: UUID.test(custom2) ? custom2 : '',
      phones,
    };
  }).filter((_, i) => dataRows[i].some((c) => c.trim() !== ''));
}
