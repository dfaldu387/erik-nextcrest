import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Save, Trash2, Upload } from 'lucide-react';
import { useState } from 'react';
import { Dropzone } from '@/components/ui/Dropzone';
import { confirmAction } from '@/lib/confirmDialog';
import { formatCount } from '@/lib/format';
import { parseCsv } from '@/lib/csv';
import {
  applyLabelsImport,
  labelRowsFromTable,
  type LabelsApplyResult,
  previewLabelsImport,
} from '@/lib/smartercontactLabelsImport';
import type { LabelImportPlan } from '@/lib/smartercontactLabels';
import { triggersVerification } from '@/lib/smartercontactLabels';

const MAX_BYTES = 20 * 1024 * 1024;

interface Staged {
  filename: string;
  rowCount: number;
  rows: ReturnType<typeof labelRowsFromTable>['rows'];
}

export function SmarterContactLabelsImport() {
  const queryClient = useQueryClient();
  const [staged, setStaged] = useState<Staged | null>(null);
  const [plan, setPlan] = useState<LabelImportPlan | null>(null);
  const [saved, setSaved] = useState<LabelsApplyResult | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  const check = useMutation({
    mutationFn: (s: Staged) => previewLabelsImport(s.rows),
    onSuccess: (p) => {
      setPlan(p);
      setMessage(null);
    },
    onError: (e) => setMessage(e instanceof Error ? e.message : 'The labels could not be checked.'),
  });

  const save = useMutation({
    mutationFn: async (s: { filename: string; plan: LabelImportPlan }) =>
      applyLabelsImport(s.filename, s.plan, 'primary', (done, total) => setProgress({ done, total })),
    onSuccess: (result) => {
      setSaved(result);
      setStaged(null);
      setPlan(null);
      setMessage(null);
    },
    onError: (e) => setMessage(e instanceof Error ? e.message : 'The labels could not be saved.'),
    onSettled: () => {
      setProgress(null);
      void queryClient.invalidateQueries({ queryKey: ['dashboard-summary'] });
    },
  });

  async function onFiles(files: File[]) {
    const file = files[0];
    if (!file) return;
    const parsed = labelRowsFromTable(parseCsv(await file.text()));
    if (parsed.error) {
      setStaged(null);
      setPlan(null);
      setMessage(parsed.error);
      return;
    }
    const next: Staged = { filename: file.name, rowCount: parsed.rows.length, rows: parsed.rows };
    setStaged(next);
    setSaved(null);
    setPlan(null);
    check.mutate(next);
  }

  function clear() {
    setStaged(null);
    setPlan(null);
    setMessage(null);
  }

  async function confirmSave() {
    if (!staged || !plan) return;
    const ok = await confirmAction({
      title: `Save the labels from "${staged.filename}"?`,
      lines: [
        `${formatCount(plan.inserts.length)} new contacts will be added to the inbox.`,
        `${formatCount(plan.updates.length)} contacts will get new or changed labels.`,
        `${formatCount(plan.history.filter((h) => triggersVerification(h.added)).length)} owners may be marked verified by NI or other verifying labels.`,
      ],
      confirmText: 'Save labels',
    });
    if (ok) save.mutate({ filename: staged.filename, plan });
  }

  const canSave = Boolean(staged && plan && !save.isPending);

  return (
    <section aria-labelledby="sc-labels-heading" className="card space-y-5 p-5">
      <div>
        <h2 id="sc-labels-heading" className="text-base font-semibold">
          SmarterContact labels
        </h2>
        <p className="text-sm text-muted-foreground">
          Upload a SmarterContact labels export. It updates the inbox and its labels, matched by phone number. Nothing is saved until you confirm.
        </p>
      </div>

      {!staged && (
        <div className="space-y-3">
          <Dropzone accept=".csv,text/csv" maxBytes={MAX_BYTES} onFiles={onFiles} onError={setMessage} />
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            One SmarterContact labels export (CSV) at a time.
          </p>
        </div>
      )}

      {staged && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-3 py-2">
          <span className="truncate font-mono text-xs">{staged.filename}</span>
          <button type="button" className="btn-ghost h-8 w-8 p-0" aria-label="Discard this file" title="Discard this file" onClick={clear}>
            <Trash2 className="mx-auto h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {staged && check.isPending && <p className="text-sm text-muted-foreground">Checking the file against the inbox…</p>}

      {staged && plan && (
        <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <Count label="Rows in file" value={staged.rowCount} />
          <Count label="New contacts" value={plan.inserts.length} />
          <Count label="Labels changed" value={plan.updates.length} />
          <Count label="Already current" value={plan.unchanged} />
          <Count label="No usable phone" value={plan.skippedNoPhone} />
          <Count label="Duplicate phones" value={plan.duplicateRows} />
        </dl>
      )}

      {progress && (
        <p className="text-sm text-muted-foreground" role="status">
          Saving… {formatCount(progress.done)} of {formatCount(progress.total)}
        </p>
      )}

      {canSave && (
        <div className="flex justify-end">
          <button type="button" className="btn-primary" onClick={confirmSave} disabled={save.isPending}>
            <Save className="h-4 w-4" aria-hidden="true" />
            Save labels
          </button>
        </div>
      )}

      {saved && (
        <p className="flex items-center gap-2 text-sm text-foreground" role="status">
          <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
          Saved: {formatCount(saved.inserted)} contacts added, {formatCount(saved.updated)} updated.
        </p>
      )}

      {message && (
        <p className="text-sm text-destructive" role="alert">
          {message}
        </p>
      )}
    </section>
  );
}

function Count({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-md border border-border px-3 py-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-base font-semibold">{formatCount(value)}</dd>
    </div>
  );
}
