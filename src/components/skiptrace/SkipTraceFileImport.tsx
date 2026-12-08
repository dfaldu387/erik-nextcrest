import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Save, Trash2, Upload } from 'lucide-react';
import { useState } from 'react';
import { Dropzone } from '@/components/ui/Dropzone';
import { ErrorState } from '@/components/ui/States';
import { confirmAction } from '@/lib/confirmDialog';
import { formatCount, formatTime } from '@/lib/format';
import { parseSkipTraceCsv } from '@/lib/skipTrace';
import { type ImportRow, jobIdForFile, looksLikeSkipTraceFile, MAX_IMPORT_ROWS, toImportRows } from '@/lib/skipTraceFile';
import { listSkipTraceImports, runSkipTraceImport, type SkipTraceImportResult } from '@/services/nextcrestData';

const MAX_BYTES = 25 * 1024 * 1024;

interface Staged {
  filename: string;
  jobId: string;
  rows: ImportRow[];
}

// Imports a skip-trace output file, for example one downloaded from the Land Portal web app or another provider, so its
// phones are in the database and the owners show as already traced. Previews first; nothing is saved until you confirm.
export function SkipTraceFileImport() {
  const queryClient = useQueryClient();
  const imports = useQuery({ queryKey: ['skip-trace-imports'], queryFn: () => listSkipTraceImports() });
  // Starts empty on purpose: the provider is recorded with every result, so it must be typed for each file (e.g. Direct Skip).
  const [provider, setProvider] = useState('');
  const [staged, setStaged] = useState<Staged | null>(null);
  const [preview, setPreview] = useState<SkipTraceImportResult | null>(null);
  const [saved, setSaved] = useState<SkipTraceImportResult | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const request = (s: Staged, apply: boolean) =>
    runSkipTraceImport({ filename: s.filename, provider: provider.trim(), jobId: s.jobId, rows: s.rows, apply });

  const check = useMutation({
    mutationFn: (s: Staged) => request(s, false),
    onMutate: () => {
      setMessage(null);
      setSaved(null);
    },
    onSuccess: (result) => setPreview(result),
    onError: (e) => setMessage(e instanceof Error ? e.message : 'The file could not be checked.'),
  });

  const save = useMutation({
    mutationFn: (s: Staged) => request(s, true),
    onMutate: () => setMessage(null),
    onSuccess: (result) => {
      setSaved(result);
      setPreview(null);
      setStaged(null);
    },
    onError: (e) => setMessage(e instanceof Error ? e.message : 'The file could not be saved.'),
    onSettled: () => {
      for (const key of ['skip-trace-imports', 'skip-trace-candidates', 'owner-skip-trace', 'audit-log']) {
        void queryClient.invalidateQueries({ queryKey: [key] });
      }
    },
  });

  async function onFiles(files: File[]) {
    const file = files[0];
    if (!file) return;
    // The check and the save both record the provider, so it must be typed before the file is read.
    if (!provider.trim()) {
      setStaged(null);
      setPreview(null);
      setMessage('Type the provider first (for example Direct Skip), then choose the file.');
      return;
    }
    const text = await file.text();
    if (!looksLikeSkipTraceFile(text)) {
      setStaged(null);
      setPreview(null);
      setMessage('This does not look like a skip-trace result. It needs a "Phone" column.');
      return;
    }
    const rows = toImportRows(parseSkipTraceCsv(text));
    if (rows.length === 0) {
      setMessage('The file has no rows.');
      return;
    }
    if (rows.length > MAX_IMPORT_ROWS) {
      setMessage(`The file has ${formatCount(rows.length)} rows. The limit is ${formatCount(MAX_IMPORT_ROWS)} per file. Split it and import the parts.`);
      return;
    }
    const next = { filename: file.name, jobId: await jobIdForFile(text), rows };
    setStaged(next);
    setSaved(null);
    check.mutate(next);
  }

  function clear() {
    setStaged(null);
    setPreview(null);
    setMessage(null);
  }

  async function confirmSave() {
    if (!staged || !preview) return;
    const ok = await confirmAction({
      title: `Save the skip-trace results from "${staged.filename}"?`,
      lines: [
        `${formatCount(preview.owners)} owners and ${formatCount(preview.phones)} phone numbers will be added.`,
        `${formatCount(preview.unmatched)} rows could not be matched to an owner and are left out.`,
      ],
      confirmText: 'Save results',
    });
    if (ok) save.mutate(staged);
  }

  const attributed = preview ? preview.via_column + preview.via_parcel + preview.via_name_address : 0;
  const canSave = Boolean(staged && preview && !preview.already_imported && preview.owners > 0 && provider.trim() && !save.isPending);

  return (
    <section aria-labelledby="skip-file-heading" className="card space-y-5 p-5">
      <div>
        <h2 id="skip-file-heading" className="text-base font-semibold">
          Import a skip-trace file
        </h2>
        <p className="text-sm text-muted-foreground">
          Upload a traced file you downloaded (from Land Portal or another provider). Each row is matched to an owner by its owner key, its parcel, or the owner name and mailing address. Matched owners show as already traced, so they are not ordered again. Nothing is saved until you confirm.
        </p>
      </div>

      <label className="flex max-w-sm flex-col gap-1.5 text-xs font-medium text-muted-foreground">
        Provider
        <input type="text" className="field" value={provider} onChange={(e) => setProvider(e.target.value)} placeholder="Type the provider, e.g. Direct Skip or Land Portal" />
      </label>

      {!staged && (
        <div className="space-y-3">
          <Dropzone accept=".csv,text/csv" maxBytes={MAX_BYTES} onFiles={onFiles} onError={setMessage} />
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            One CSV at a time, up to {formatCount(MAX_IMPORT_ROWS)} rows. The same file saved twice changes nothing.
          </p>
        </div>
      )}

      {staged && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-3 py-2">
          <span className="truncate font-mono text-xs">
            {staged.filename} · {formatCount(staged.rows.length)} rows
          </span>
          <button type="button" className="btn-ghost h-8 w-8 p-0" aria-label="Discard this file" title="Discard this file" onClick={clear}>
            <Trash2 className="mx-auto h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {check.isPending && <p className="text-sm text-muted-foreground">Matching rows to owners…</p>}

      {preview && (
        <>
          {preview.already_imported && (
            <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
              This exact file was already imported, so saving it again would change nothing.
            </p>
          )}
          <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Rows in file" value={formatCount(preview.rows_total)} />
            <Stat label="Matched to an owner" value={formatCount(attributed)} />
            <Stat label="Not matched (left out)" value={formatCount(preview.unmatched)} />
            <Stat label="Owners" value={formatCount(preview.owners)} />
            <Stat label="Owners with a phone" value={formatCount(preview.owners_with_phone)} />
            <Stat label="Phone numbers" value={formatCount(preview.phones)} />
            <Stat label="Matched by parcel" value={formatCount(preview.via_parcel)} />
            <Stat label="Matched by name + address" value={formatCount(preview.via_name_address + preview.via_column)} />
          </dl>
          {preview.owners_already_traced > 0 && (
            <p className="text-sm text-muted-foreground">
              {formatCount(preview.owners_already_traced)} of these owners already have results from an earlier skip trace. Their results are kept, and this file adds a new entry beside them.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className="btn-primary h-10 gap-2" disabled={!canSave} onClick={confirmSave}>
              <Save className="h-4 w-4" aria-hidden="true" />
              {save.isPending ? 'Saving…' : `Save ${formatCount(preview.owners)} owners`}
            </button>
            {!provider.trim() && <p className="text-sm text-amber-800 dark:text-amber-300">Enter the provider to save.</p>}
          </div>
        </>
      )}

      {saved && (
        <p role="status" className="flex items-center gap-2 text-sm text-green-800 dark:text-green-300">
          <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
          Saved {formatCount(saved.owners)} owners and {formatCount(saved.phones_added)} phone numbers. {formatCount(saved.unmatched)} rows could not be matched.
        </p>
      )}

      {message && (
        <p role="alert" className="text-sm text-red-700 dark:text-red-300">
          {message}
        </p>
      )}

      <div className="space-y-2 border-t border-border pt-5">
        <h3 className="text-sm font-semibold">Files imported</h3>
        {imports.isError ? (
          <ErrorState message="The imported files could not be loaded." onRetry={() => imports.refetch()} />
        ) : (imports.data ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">No files imported yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-left text-sm">
              <caption className="sr-only">Imported skip-trace files</caption>
              <thead>
                <tr className="border-b border-border text-xs uppercase tracking-wide text-muted-foreground">
                  <th scope="col" className="px-3 py-2 font-medium">Imported</th>
                  <th scope="col" className="px-3 py-2 font-medium">File</th>
                  <th scope="col" className="px-3 py-2 font-medium">Provider</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Rows</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Owners</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Phones added</th>
                </tr>
              </thead>
              <tbody>
                {(imports.data ?? []).map((r) => (
                  <tr key={r.id} className="border-b border-border last:border-0">
                    <td className="whitespace-nowrap px-3 py-2 text-xs">{formatTime(r.createdAt)}</td>
                    <td className="px-3 py-2 font-mono text-xs">{r.filename}</td>
                    <td className="px-3 py-2">{r.provider}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatCount(r.rowsTotal)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatCount(r.owners)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatCount(r.phonesAdded)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-border p-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-lg font-semibold tabular-nums">{value}</dd>
    </div>
  );
}
