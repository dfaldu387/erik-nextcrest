// Parses RFC 4180-style CSV (quoted fields, escaped quotes, CRLF or LF).
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const end = text.length;
  let i = 0;

  // Works in runs: inside quotes it jumps to the next quote, outside quotes to the next quote, comma or line break, and
  // copies the run with one slice. Adding one character at a time was the slowest part of reading a large file.
  while (i < end) {
    if (inQuotes) {
      const quote = text.indexOf('"', i);
      if (quote === -1) {
        field += text.slice(i);
        break;
      }
      field += text.slice(i, quote);
      if (text.charCodeAt(quote + 1) === 34) {
        field += '"';
        i = quote + 2;
      } else {
        inQuotes = false;
        i = quote + 1;
      }
      continue;
    }

    let stop = i;
    while (stop < end) {
      const code = text.charCodeAt(stop);
      if (code === 34 || code === 44 || code === 10 || code === 13) break;
      stop += 1;
    }
    if (stop > i) field += text.slice(i, stop);
    if (stop >= end) break;

    const code = text.charCodeAt(stop);
    i = stop + 1;
    if (code === 34) {
      inQuotes = true;
    } else if (code === 44) {
      row.push(field);
      field = '';
    } else {
      if (code === 13 && text.charCodeAt(i) === 10) i += 1;
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    }
  }

  row.push(field);
  if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  return rows;
}

// Prefixes spreadsheet formula triggers so exported cells never execute.
export function escapeCsvCell(value: string | number | null | undefined): string {
  let text = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function toCsv(headers: string[], rows: (string | number | null | undefined)[][]): string {
  const lines = [headers, ...rows].map((line) => line.map(escapeCsvCell).join(','));
  return `﻿${lines.join('\r\n')}`;
}

// Writes a table back to CSV exactly as it was read: cells are quoted only when needed, with no formula
// escaping. Used to keep the uploaded file, so a download matches what was imported.
export function toRawCsv(table: string[][]): string {
  const quote = (cell: string) => (/[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell);
  return table.map((line) => line.map(quote).join(',')).join('\r\n');
}

// The app listens for this event to record every file download in the audit log (see Layout and activityLog.ts).
export const DOWNLOAD_EVENT = 'nextcrest:download';

export function downloadCsv(filename: string, content: string): void {
  if (typeof window !== 'undefined') {
    const rows = Math.max(0, content.split('\n').length - 1);
    window.dispatchEvent(new CustomEvent(DOWNLOAD_EVENT, { detail: { filename, rows } }));
  }
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}


// The texter file: like toCsv, but plain numbers (including negative coordinates such as longitude) are written as they
// are. The formula guard still applies to text cells, so a name that starts with "=" is protected.
export function toTexterCsv(headers: string[], rows: (string | number | null | undefined)[][]): string {
  const cell = (value: string | number | null | undefined) => {
    const text = value == null ? '' : String(value);
    if (/^-?\d+(\.\d+)?$/.test(text)) return text;
    return escapeCsvCell(text);
  };
  const lines = [headers, ...rows].map((line) => line.map(cell).join(','));
  return `﻿${lines.join('\r\n')}`;
}
