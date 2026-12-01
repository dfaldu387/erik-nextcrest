import { useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { useMemo, useState } from 'react';
import { type Column, DataTable } from '@/components/ui/DataTable';
import { EmptyState, ErrorState } from '@/components/ui/States';
import { formatCount, formatTime } from '@/lib/format';
import { getSkipTraceLinks, listSkipTraceJobs, type SkipTraceJob } from '@/lib/landportal';
import { fileNameFromUrl, type JobLoadState, jobLoadState } from '@/lib/skipTraceHistory';
import { getSkipTraceJobTotals, getSkipTraceSyncByJob, type SkipTraceJobTotals } from '@/services/nextcrestData';

interface Row {
  job: SkipTraceJob;
  file: string;
  totals: SkipTraceJobTotals | undefined;
  state: JobLoadState;
}

const STATE_LABEL: Record<JobLoadState, string> = {
  loaded: 'In our database',
  handled: 'Read, no owners matched',
  waiting: 'Waiting for the next load',
  not_ready: 'Not finished at Land Portal',
};
const STATE_STYLE: Record<JobLoadState, string> = {
  loaded: 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200',
  handled: 'bg-slate-200 text-slate-800 dark:bg-slate-800 dark:text-slate-200',
  waiting: 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200',
  not_ready: 'bg-slate-200 text-slate-800 dark:bg-slate-800 dark:text-slate-200',
};

// Every skip trace on the Land Portal account, with its file name, size and results, and whether it is in our database.
// The download buttons fetch a fresh temporary link when clicked, because the links expire.
export function SkipTraceHistory() {
  const jobs = useQuery({ queryKey: ['landportal-skip-trace-jobs'], queryFn: listSkipTraceJobs, staleTime: 60_000 });
  const totals = useQuery({ queryKey: ['skip-trace-job-totals'], queryFn: getSkipTraceJobTotals, staleTime: 60_000 });
  const sync = useQuery({ queryKey: ['skip-trace-sync-by-job'], queryFn: getSkipTraceSyncByJob, staleTime: 60_000 });
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const rows = useMemo<Row[]>(
    () =>
      (jobs.data ?? []).map((job) => {
        const t = totals.data?.get(job.skip_trace_id);
        return {
          job,
          file: fileNameFromUrl(job.download_url) ?? '—',
          totals: t,
          state: jobLoadState(job.status, t?.owners ?? 0, sync.data?.get(job.skip_trace_id)),
        };
      }),
    [jobs.data, totals.data, sync.data],
  );
  const summary = useMemo(
    () => ({
      jobs: rows.length,
      rows: rows.reduce((n, r) => n + r.job.total_rows, 0),
      matched: rows.reduce((n, r) => n + r.job.success_rows, 0),
      inDatabase: rows.filter((r) => r.state === 'loaded').length,
    }),
    [rows],
  );

  async function download(id: string, kind: 'csv' | 'xlsx') {
    setBusy(`${id}:${kind}`);
    setMessage(null);
    try {
      const links = await getSkipTraceLinks(id);
      const url = links[kind];
      if (!url) setMessage('Land Portal has no file for this job yet.');
      else window.open(url, '_blank', 'noopener');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The download link could not be fetched.');
    } finally {
      setBusy(null);
    }
  }

  const columns: Column<Row>[] = [
    {
      key: 'ordered',
      header: 'Ordered',
      cell: (r) => <span className="whitespace-nowrap text-xs">{formatTime(r.job.created_at)}</span>,
      sortValue: (r) => r.job.created_at,
    },
    {
      key: 'file',
      header: 'File',
      cell: (r) => (
        <span>
          <span className="text-sm">{r.file}</span>
          {r.job.test_mode && <span className="ml-2 rounded-full bg-slate-200 px-2 py-0.5 text-xs dark:bg-slate-800">test</span>}
          <span className="block font-mono text-xs text-muted-foreground">{r.job.skip_trace_id.slice(0, 8)}…</span>
        </span>
      ),
      sortValue: (r) => r.file,
      searchValue: (r) => `${r.file} ${r.job.skip_trace_id}`,
    },
    {
      key: 'rows',
      header: 'Rows',
      cell: (r) => <span className="tabular-nums">{formatCount(r.job.total_rows)}</span>,
      sortValue: (r) => r.job.total_rows,
    },
    {
      key: 'matched',
      header: 'Matched',
      cell: (r) => <span className="tabular-nums">{formatCount(r.job.success_rows)}</span>,
      sortValue: (r) => r.job.success_rows,
      hideBelow: 'md',
    },
    {
      key: 'nomatch',
      header: 'No match',
      cell: (r) => <span className="tabular-nums text-muted-foreground">{formatCount(r.job.no_match_rows)}</span>,
      sortValue: (r) => r.job.no_match_rows,
      hideBelow: 'lg',
    },
    {
      key: 'ours',
      header: 'Owners in our database',
      cell: (r) => <span className="tabular-nums">{r.totals ? formatCount(r.totals.owners) : '—'}</span>,
      sortValue: (r) => r.totals?.owners ?? 0,
      hideBelow: 'md',
    },
    {
      key: 'state',
      header: 'Status',
      cell: (r) => <span className={`whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${STATE_STYLE[r.state]}`}>{STATE_LABEL[r.state]}</span>,
      sortValue: (r) => r.state,
      searchValue: (r) => STATE_LABEL[r.state],
    },
    {
      key: 'files',
      header: 'Download',
      cell: (r) =>
        r.job.status === 'completed' ? (
          <span className="flex gap-1">
            {(['csv', 'xlsx'] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                className="btn-ghost h-8 gap-1 px-2 text-xs"
                disabled={busy !== null}
                aria-label={`Download the ${kind === 'csv' ? 'CSV' : 'Excel'} file`}
                onClick={() => void download(r.job.skip_trace_id, kind)}
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                {busy === `${r.job.skip_trace_id}:${kind}` ? '…' : kind === 'csv' ? 'CSV' : 'Excel'}
              </button>
            ))}
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        ),
    },
  ];

  return (
    <section aria-labelledby="lp-history-heading" className="card space-y-4 p-5">
      <div>
        <h2 id="lp-history-heading" className="text-base font-semibold">
          Land Portal skip-trace history
        </h2>
        <p className="text-sm text-muted-foreground">
          Every skip trace on the Land Portal account, from Land Portal itself. The download buttons get a fresh link when you click, because Land Portal's links expire.
        </p>
      </div>

      {jobs.isError ? (
        <ErrorState message={jobs.error instanceof Error ? jobs.error.message : 'The skip-trace history could not be loaded.'} onRetry={() => jobs.refetch()} />
      ) : (
        <>
          {!jobs.isPending && (
            <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Stat label="Skip traces" value={formatCount(summary.jobs)} />
              <Stat label="Rows submitted" value={formatCount(summary.rows)} />
              <Stat label="Rows matched" value={formatCount(summary.matched)} />
              <Stat label="In our database" value={`${formatCount(summary.inDatabase)} of ${formatCount(summary.jobs)}`} />
            </dl>
          )}
          {message && (
            <p role="alert" className="text-sm text-red-700 dark:text-red-300">
              {message}
            </p>
          )}
          <DataTable<Row>
            caption="Land Portal skip-trace history"
            isLoading={jobs.isPending}
            rows={rows}
            rowKey={(r) => r.job.skip_trace_id}
            columns={columns}
            defaultSort={{ key: 'ordered', dir: 'desc' }}
            defaultPageSize={10}
            searchPlaceholder="Search file or job id"
            empty={<EmptyState title="No skip traces yet" description="Skip traces ordered on the Land Portal account appear here." />}
          />
        </>
      )}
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
