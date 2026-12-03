// The browser side of the "land portal data" folder: keeps the original files of an import there, and reads them back
// when an interrupted import is finished. The development server does the writing (server/importFiles.ts), because a
// browser cannot write to a folder on disk. Where that server is not running (a production build), every call here
// reports "not available" and the import carries on without it.

import type { Mapping } from './importMapping';

const BASE = '/api/import-files';
const HEADERS = { 'X-NextCrest-Import': '1' };

/** What is saved next to the files: which column of each file is which, so the files can be read back the same way. */
export interface ImportManifest {
  version: 1;
  batchId: string;
  filename: string;
  purchaseDate: string;
  tags: string[];
  savedAt: string;
  files: { name: string; stored: string; mapping: Mapping }[];
}

/** A name the folder will accept: letters, digits and . _ space ( ) + , - only, ending in .csv. Unique among `used`. */
export function storedFileName(name: string, used: Set<string>): string {
  const base = name
    .replace(/\.csv$/i, '')
    .replace(/[^A-Za-z0-9._ ()+,-]+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 190);
  const root = base || 'file';
  let candidate = `${root}.csv`;
  for (let n = 2; used.has(candidate.toLowerCase()); n += 1) candidate = `${root} (${n}).csv`;
  used.add(candidate.toLowerCase());
  return candidate;
}

async function put(batchId: string, name: string, body: string, contentType: string): Promise<boolean> {
  try {
    const response = await fetch(`${BASE}/${batchId}/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { ...HEADERS, 'Content-Type': contentType },
      body,
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Saves the files of an import into land portal data/<batch id>/, then the manifest last, so a manifest in the folder
 * means every file before it was written. Returns false when the folder could not be written (no development server,
 * or a write failed). It never throws: an import must not fail because its copy could not be kept.
 */
export async function saveImportFiles(
  batchId: string,
  meta: { filename: string; purchaseDate: string; tags: string[] },
  files: { name: string; csv: string; mapping: Mapping }[],
): Promise<boolean> {
  const used = new Set<string>();
  const entries: ImportManifest['files'] = [];
  for (const file of files) {
    const stored = storedFileName(file.name, used);
    if (!(await put(batchId, stored, file.csv, 'text/csv'))) return false;
    entries.push({ name: file.name, stored, mapping: file.mapping });
  }
  const manifest: ImportManifest = { version: 1, batchId, ...meta, savedAt: new Date().toISOString(), files: entries };
  return put(batchId, 'manifest.json', JSON.stringify(manifest, null, 1), 'application/json');
}

/** The manifest of a batch saved in the folder, or null when there is none or the folder is not available. */
export async function readImportManifest(batchId: string): Promise<ImportManifest | null> {
  try {
    const response = await fetch(`${BASE}/${batchId}/manifest.json`, { headers: HEADERS });
    if (!response.ok || !(response.headers.get('content-type') ?? '').includes('json')) return null;
    const manifest = (await response.json()) as ImportManifest;
    return manifest && manifest.version === 1 && Array.isArray(manifest.files) ? manifest : null;
  } catch {
    return null;
  }
}

/** One saved file's text, or null when it cannot be read. */
export async function readImportFile(batchId: string, stored: string): Promise<string | null> {
  try {
    const response = await fetch(`${BASE}/${batchId}/${encodeURIComponent(stored)}`, { headers: HEADERS });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  }
}
