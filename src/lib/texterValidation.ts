// Pre-export validation for the texter file (spec: "Automate County Selection to Texter-Ready CSV", step 1).
// Reads the finished rows and never changes them. Problems are reported per record, never dropped silently.
//
// Severity:
//   block  - the file itself is wrong (headers, row shape). The file must not be downloaded.
//   review - the record needs a person to look at it. It is still listed, and the summary counts it.

import { TEXTER_HEADERS } from './texterFile';

export type IssueCode =
  | 'header_mismatch'
  | 'row_shape'
  | 'missing_owner_name'
  | 'missing_first_name'
  | 'missing_phone'
  | 'extra_phones'
  | 'phone_format'
  | 'duplicate_phone'
  | 'duplicate_apn'
  | 'missing_selling_zip'
  | 'scope_mismatch';

export interface ValidationIssue {
  code: IssueCode;
  severity: 'block' | 'review';
  message: string;
}

export interface TexterCandidate {
  id: string;
  apn: string;
  /** The finished row, in TEXTER_HEADERS order. */
  row: string[];
  /** How many usable phone numbers the lot had before the six-number limit. */
  usablePhones: number;
}

export interface ValidationRecord {
  id: string;
  apn: string;
  issues: ValidationIssue[];
}

export interface ValidationSummary {
  totalRows: number;
  validRows: number;
  reviewRows: number;
  blocked: boolean;
  missingOwnerName: number;
  missingFirstName: number;
  missingPhone: number;
  extraPhones: number;
  duplicateApns: number;
  missingSellingZip: number;
  records: ValidationRecord[];
}

const col = (name: string) => TEXTER_HEADERS.indexOf(name as (typeof TEXTER_HEADERS)[number]);
const PHONE_COLUMNS = ['Phone', 'Phone 2', 'Phone 3', 'Phone 4', 'Phone 5', 'Phone 6'].map(col);
const I = {
  first: col('First Name'),
  phone: col('Phone'),
  apn: col('APN'),
  ownerFull: col('Owner Full Name'),
  sellingZip: col('Selling Zip'),
};

/** Problems with the file itself: headers and row length. These block the download. */
export function validateStructure(headers: readonly string[], rows: readonly (readonly string[])[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const same = headers.length === TEXTER_HEADERS.length && headers.every((h, i) => h === TEXTER_HEADERS[i]);
  if (!same) issues.push({ code: 'header_mismatch', severity: 'block', message: 'The column headers do not match the approved template.' });
  rows.forEach((row, i) => {
    if (row.length !== TEXTER_HEADERS.length) {
      issues.push({ code: 'row_shape', severity: 'block', message: `Row ${i + 1} has ${row.length} columns, expected ${TEXTER_HEADERS.length}.` });
    }
  });
  return issues;
}

/**
 * Every row must belong to the county that was selected. A row from another county blocks the download.
 * Parcel County is column 10 and Parcel State is column 8 of the approved template.
 */
export function validateScope(rows: readonly (readonly string[])[], county: string, state: string): ValidationIssue[] {
  const wantCounty = county.trim().toLowerCase();
  const wantState = state.trim().toUpperCase();
  const bad = rows.filter((r) => (r[col('Parcel County')] ?? '').trim().toLowerCase() !== wantCounty || (r[col('Parcel State')] ?? '').trim().toUpperCase() !== wantState);
  if (bad.length === 0) return [];
  return [{ code: 'scope_mismatch', severity: 'block', message: `${bad.length} row(s) are outside the selected county ${county}, ${wantState}. The file was not created.` }];
}

/** Checks each lot. A phone is valid when it is 10 digits; anything else is reported, not changed. */
export function validateRecords(candidates: readonly TexterCandidate[]): ValidationSummary {
  const apnCounts = new Map<string, number>();
  for (const c of candidates) {
    const apn = c.apn.trim();
    if (apn) apnCounts.set(apn, (apnCounts.get(apn) ?? 0) + 1);
  }

  const records: ValidationRecord[] = candidates.map((c) => {
    const issues: ValidationIssue[] = [];
    const row = c.row;
    const cell = (i: number) => (row[i] ?? '').trim();

    if (!cell(I.ownerFull)) {
      issues.push({ code: 'missing_owner_name', severity: 'review', message: 'No owner name on this lot.' });
    }
    if (!cell(I.first) && !cell(I.ownerFull)) {
      issues.push({ code: 'missing_first_name', severity: 'review', message: 'No first name and no owner name, so the text would have no name.' });
    }
    if (!cell(I.phone)) {
      issues.push({ code: 'missing_phone', severity: 'review', message: 'No usable phone number on this lot.' });
    }
    if (c.usablePhones > 6) {
      issues.push({ code: 'extra_phones', severity: 'review', message: `${c.usablePhones} usable phone numbers; only the first six are in the file (${c.usablePhones - 6} not included).` });
    }

    const phones = PHONE_COLUMNS.map((i) => cell(i)).filter(Boolean);
    if (phones.some((p) => !/^\d{10}$/.test(p))) {
      issues.push({ code: 'phone_format', severity: 'review', message: 'A phone number is not 10 digits.' });
    }
    if (new Set(phones).size !== phones.length) {
      issues.push({ code: 'duplicate_phone', severity: 'review', message: 'The same phone number appears twice on this lot.' });
    }

    const apn = c.apn.trim();
    if (apn && (apnCounts.get(apn) ?? 0) > 1) {
      issues.push({ code: 'duplicate_apn', severity: 'review', message: `APN ${apn} appears on more than one row. Check whether these are separate lots.` });
    }

    const sz = cell(I.sellingZip);
    if (sz !== 'YES' && sz !== 'NO') {
      issues.push({ code: 'missing_selling_zip', severity: 'review', message: 'Selling Zip is not YES or NO for this lot.' });
    }

    return { id: c.id, apn: c.apn, issues };
  });

  const count = (code: IssueCode) => records.filter((r) => r.issues.some((i) => i.code === code)).length;
  const reviewRows = records.filter((r) => r.issues.length > 0).length;
  return {
    totalRows: records.length,
    validRows: records.length - reviewRows,
    reviewRows,
    blocked: false,
    missingOwnerName: count('missing_owner_name'),
    missingFirstName: count('missing_first_name'),
    missingPhone: count('missing_phone'),
    extraPhones: count('extra_phones'),
    duplicateApns: records.filter((r) => r.issues.some((i) => i.code === 'duplicate_apn')).length,
    missingSellingZip: count('missing_selling_zip'),
    records,
  };
}

/** Full check: structure first (any block stops the download), then each record. */
export function validateTexterExport(
  headers: readonly string[],
  candidates: readonly TexterCandidate[],
  scope?: { county: string; state: string },
): ValidationSummary & { structureIssues: ValidationIssue[] } {
  const structureIssues = [
    ...validateStructure(headers, candidates.map((c) => c.row)),
    ...(scope ? validateScope(candidates.map((c) => c.row), scope.county, scope.state) : []),
  ];
  const summary = validateRecords(candidates);
  return { ...summary, blocked: structureIssues.some((i) => i.severity === 'block'), structureIssues };
}
