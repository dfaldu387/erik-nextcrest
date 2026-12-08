import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Save, Trash2, Upload } from 'lucide-react';
import { useState } from 'react';
import { type Column, DataTable } from '@/components/ui/DataTable';
import { Dropzone } from '@/components/ui/Dropzone';
import { EmptyState, ErrorState } from '@/components/ui/States';
import { confirmAction } from '@/lib/confirmDialog';
import { formatCount, formatTime } from '@/lib/format';
import { parseTags } from '@/lib/importCommit';
import { PLATFORM_CHANNELS, type ParsedMarketingFile, parseMarketingFile } from '@/lib/marketingHistory';
import { listMarketingRuns, type MarketingImportResult, type MarketingRun, runMarketingImport } from '@/services/nextcrestData';

const RUN_COLUMNS: Column<MarketingRun>[] = [
  {
    key: 'imported',
    header: 'Imported',
    cell: (r) => <span className="whitespace-nowrap text-xs">{formatTime(r.created_at)}</span>,
    sortValue: (r) => r.created_at,
  },
  {
    key: 'platform',
    header: 'Platform',
    cell: (r) => <span>{r.platform}</span>,
    sortValue: (r) => r.platform,
    searchValue: (r) => r.platform,
  },
  {
    key: 'channel',
    header: 'Channel',
    cell: (r) => <span>{PLATFORM_CHANNELS.find((c) => c.value === r.channel)?.label ?? r.channel}</span>,
    sortValue: (r) => r.channel,
    hideBelow: 'md',
  },
  {
    key: 'file',
    header: 'File',
    cell: (r) => <span className="font-mono text-xs">{r.filename}</span>,
    sortValue: (r) => r.filename,
    searchValue: (r) => r.filename,
  },
  {
    key: 'campaign',
    header: 'Campaign',
    cell: (r) => <span>{r.campaign_name ?? '—'}</span>,
    sortValue: (r) => r.campaign_name ?? '',
    searchValue: (r) => r.campaign_name ?? '',
    hideBelow: 'md',
  },
  {
    key: 'tags',
    header: 'Tags',
    cell: (r) => <span className="text-xs text-muted-foreground">{r.tags.join(', ') || '—'}</span>,
    searchValue: (r) => r.tags.join(' '),
    hideBelow: 'lg',
  },
  {
    key: 'rows',
    header: 'Rows',
    cell: (r) => <span className="tabular-nums">{formatCount(r.rows_total)}</span>,
    sortValue: (r) => r.rows_total,
  },
  {
    key: 'events',
    header: 'Outreach logged',
    cell: (r) => <span className="tabular-nums">{formatCount(r.events_added)}</span>,
    sortValue: (r) => r.events_added,
  },
  {
    key: 'review',
    header: 'Need review',
    cell: (r) => <span className="tabular-nums text-muted-foreground">{formatCount(r.rows_review)}</span>,
    sortValue: (r) => r.rows_review,
    hideBelow: 'md',
  },
];

const MAX_BYTES = 10 * 1024 * 1024;
const REVIEW_SHOWN = 50;

interface Staged {
  filename: string;
  parsed: ParsedMarketingFile;
}

// Imports a marketing export from any platform other than SmarterContact (direct mail, cold calling, email, other
// SMS tools). Previews the matches first, then saves the outreach history when you confirm.
export function MarketingPlatformHistory() {
  const queryClient = useQueryClient();
  const runs = useQuery({ queryKey: ['marketing-runs'], queryFn: () => listMarketingRuns() });
  const [platform, setPlatform] = useState('');
  const [channel, setChannel] = useState<string>('direct_mail');
  const [campaign, setCampaign] = useState('');
  const [tagsText, setTagsText] = useState('');
  const [staged, setStaged] = useState<Staged | null>(null);
  const [preview, setPreview] = useState<MarketingImportResult | null>(null);
  const [saved, setSaved] = useState<MarketingImportResult | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const tags = parseTags(tagsText);
  const detailsReady = platform.trim() !== '';

  const request = (s: Staged, apply: boolean) =>
    runMarketingImport({
      filename: s.filename,
      platform: platform.trim(),
      channel,
      campaign: campaign.trim(),
      tags,
      rows: s.parsed.rows,
      apply,
    });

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
    onError: (e) => setMessage(e instanceof Error ? e.message : 'The history could not be saved.'),
    onSettled: () => {
      for (const key of ['properties', 'records', 'dashboard-summary', 'marketing-runs', 'property-changes']) {
        void queryClient.invalidateQueries({ queryKey: [key] });
      }
    },
  });

  async function onFiles(files: File[]) {
    const file = files[0];
    if (!file) return;
    const parsed = parseMarketingFile(await file.text());
    if (parsed.error) {
      setStaged(null);
      setPreview(null);
      setMessage(parsed.error);
      return;
    }
    const next = { filename: file.name, parsed };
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
      title: `Save the ${platform.trim()} history from "${staged.filename}"?`,
      lines: [
        `${formatCount(preview.rows_matched)} rows will be logged as outreach, and ${formatCount(preview.rows_review)} rows will be left for review.`,
        'Matched properties move out of "Never marketed."',
      ],
      confirmText: 'Save history',
    });
    if (ok) save.mutate(staged);
  }

  const canSave = Boolean(staged && preview && preview.rows_matched > 0 && detailsReady && !save.isPending);
  const mapped = staged ? Object.entries(staged.parsed.mapping).filter(([, column]) => column) : [];

  return (
    <section aria-labelledby="platform-history-heading" className="card space-y-5 p-5">
      <div>
        <h2 id="platform-history-heading" className="text-base font-semibold">
          Other marketing platforms
        </h2>
        <p className="text-sm text-muted-foreground">
          Upload past outreach from direct mail, cold calling, email or another SMS tool. Each row is matched to a property by APN, county and state. Nothing is saved until you confirm.
        </p>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          Platform (required)
          <input type="text" className="field" value={platform} onChange={(e) => setPlatform(e.target.value)} placeholder="Lob, Click2Mail, REISift, Mailchimp…" />
        </label>
        <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          Channel
          <select className="field" value={channel} onChange={(e) => setChannel(e.target.value)}>
            {PLATFORM_CHANNELS.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          Campaign name (used when the file has no campaign column)
          <input type="text" className="field" value={campaign} onChange={(e) => setCampaign(e.target.value)} placeholder="Fall postcard drop" />
        </label>
        <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          Tags (optional, comma separated)
          <input type="text" className="field" value={tagsText} onChange={(e) => setTagsText(e.target.value)} placeholder="Lafayette 2026, wave 3" />
        </label>
      </div>

      {!staged && (
        <div className="space-y-3">
          <Dropzone accept=".csv,text/csv" maxBytes={MAX_BYTES} onFiles={onFiles} onError={setMessage} />
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            One CSV at a time. It needs APN, county and state columns. Phone, owner, date and campaign columns are used when present.
          </p>
        </div>
      )}

      {staged && (
        <div className="space-y-2 rounded-md bg-muted/40 px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="truncate font-mono text-xs">{staged.filename}</span>
            <button type="button" className="btn-ghost h-8 w-8 p-0" aria-label="Discard this file" title="Discard this file" onClick={clear}>
              <Trash2 className="mx-auto h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <p className="text-xs text-muted-foreground">Columns used: {mapped.map(([field, column]) => `${field} ← ${column}`).join(', ')}</p>
        </div>
      )}

      {!detailsReady && staged && <p className="text-sm text-amber-800 dark:text-amber-300">Enter the platform name to save this file.</p>}
      {check.isPending && <p className="text-sm text-muted-foreground">Checking matches…</p>}

      {preview && (
        <>
          <dl className="grid gap-3 sm:grid-cols-3">
            <Stat label="Rows in file" value={formatCount(preview.rows_total)} />
            <Stat label="Will be logged" value={formatCount(preview.rows_matched)} />
            <Stat label="Need review" value={formatCount(preview.rows_review)} />
          </dl>

          {preview.review.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-sm font-medium">Not saved (review first)</h3>
              <div className="overflow-x-auto rounded-md border border-border">
                <table className="w-full min-w-[480px] text-left text-sm">
                  <caption className="sr-only">Rows that were not matched</caption>
                  <thead>
                    <tr className="border-b border-border text-xs uppercase tracking-wide text-muted-foreground">
                      <th scope="col" className="px-3 py-2 font-medium">Row</th>
                      <th scope="col" className="px-3 py-2 font-medium">APN</th>
                      <th scope="col" className="px-3 py-2 font-medium">Owner</th>
                      <th scope="col" className="px-3 py-2 font-medium">Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.review.slice(0, REVIEW_SHOWN).map((r) => (
                      <tr key={r.row} className="border-b border-border last:border-0">
                        <td className="px-3 py-2 tabular-nums">{r.row}</td>
                        <td className="px-3 py-2 font-mono text-xs">{r.apn || '—'}</td>
                        <td className="px-3 py-2">{r.owner || '—'}</td>
                        <td className="px-3 py-2 text-amber-800 dark:text-amber-300">{r.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {preview.rows_review > REVIEW_SHOWN && (
                <p className="text-xs text-muted-foreground">
                  Showing the first {REVIEW_SHOWN} of {formatCount(preview.rows_review)} rows that need review.
                </p>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className="btn-primary h-10 gap-2" disabled={!canSave} onClick={confirmSave}>
              <Save className="h-4 w-4" aria-hidden="true" />
              {save.isPending ? 'Saving…' : `Save ${formatCount(preview.rows_matched)} matched rows`}
            </button>
            {preview.rows_matched === 0 && (
              <p className="text-sm text-muted-foreground">No row matched a property in the database, so there is nothing to save.</p>
            )}
          </div>
        </>
      )}

      {saved && (
        <p role="status" className="flex items-center gap-2 text-sm text-green-800 dark:text-green-300">
          <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
          Logged {formatCount(saved.events_added)} outreach events and {formatCount(saved.contacts_linked)} new campaign contacts, with {formatCount(saved.phones_linked)} new phone numbers. {formatCount(saved.rows_review)} rows still need review.
        </p>
      )}

      {message && (
        <p role="alert" className="text-sm text-red-700 dark:text-red-300">
          {message}
        </p>
      )}

      <div className="space-y-2 border-t border-border pt-5">
        <div>
          <h3 className="text-sm font-semibold">Marketing uploads</h3>
          <p className="text-xs text-muted-foreground">Every file saved from another platform, newest first.</p>
        </div>
        {runs.isError ? (
          <ErrorState message="Marketing uploads could not be loaded." onRetry={() => runs.refetch()} />
        ) : (
          <DataTable<MarketingRun>
            caption="Marketing uploads from other platforms"
            isLoading={runs.isPending}
            rows={runs.data ?? []}
            rowKey={(r) => r.id}
            columns={RUN_COLUMNS}
            defaultSort={{ key: 'imported', dir: 'desc' }}
            defaultPageSize={10}
            searchPlaceholder="Search platform, file or campaign"
            empty={<EmptyState title="No uploads yet" description="Each file you save from another platform appears here." />}
          />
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
