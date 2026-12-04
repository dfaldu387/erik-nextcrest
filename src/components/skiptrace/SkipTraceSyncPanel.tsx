import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { formatCount, formatTime } from '@/lib/format';
import { getSkipTraceSyncStatus, runSkipTraceSyncNow } from '@/services/nextcrestData';

const STATUS_LABEL = { loaded: 'Loaded', skipped: 'Skipped', failed: 'Failed, will retry' } as const;

// Skip-trace results are loaded from Land Portal automatically, every 10 minutes. This shows what was loaded last, and lets
// an admin check right now instead of waiting.
export function SkipTraceSyncPanel() {
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: ['skip-trace-sync-status'], queryFn: getSkipTraceSyncStatus, refetchInterval: 5 * 60_000 }); // the sync itself runs every 10 minutes at most
  const checkNow = useMutation({
    mutationFn: runSkipTraceSyncNow,
    onSettled: () => {
      for (const key of ['skip-trace-sync-status', 'skip-trace-candidates', 'skip-trace-orders', 'owner-skip-trace']) {
        void queryClient.invalidateQueries({ queryKey: [key] });
      }
    },
  });
  const result = checkNow.data;

  return (
    <section aria-labelledby="skip-sync-heading" className="card space-y-3 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="skip-sync-heading" className="text-base font-semibold">
            Loading results automatically
          </h2>
          <p className="text-sm text-muted-foreground">
            Finished skip traces are loaded from Land Portal every 10 minutes. Owners show as already traced once their results are in.
          </p>
        </div>
        <button type="button" className="btn-secondary h-9 gap-2" disabled={checkNow.isPending} onClick={() => checkNow.mutate()}>
          <RefreshCw className={`h-4 w-4 ${checkNow.isPending ? 'animate-spin' : ''}`} aria-hidden="true" />
          {checkNow.isPending ? 'Checking…' : 'Check now'}
        </button>
      </div>

      {checkNow.isError && (
        <p role="alert" className="text-sm text-red-700 dark:text-red-300">
          {checkNow.error instanceof Error ? checkNow.error.message : 'The check could not run.'}
        </p>
      )}
      {result && (
        <p role="status" className="text-sm text-muted-foreground">
          Checked {formatCount(result.jobsOnAccount)} jobs on the account: {formatCount(result.loaded.length)} loaded now
          {result.skipped.length > 0 ? `, ${formatCount(result.skipped.length)} skipped` : ''}
          {result.failed.length > 0 ? `, ${formatCount(result.failed.length)} failed` : ''}
          {result.waiting > 0 ? `, ${formatCount(result.waiting)} more waiting for the next run` : ''}.
        </p>
      )}

      {status.data && (
        <p className="text-xs text-muted-foreground">
          {status.data.lastCheckedAt ? `Last activity ${formatTime(status.data.lastCheckedAt)}. ` : 'Nothing loaded by the automatic check yet. '}
          {formatCount(status.data.loaded)} jobs loaded, {formatCount(status.data.skipped)} skipped, {formatCount(status.data.failed)} waiting to retry.
        </p>
      )}
      {status.data && status.data.recent.length > 0 && (
        <ul className="divide-y divide-border text-sm">
          {status.data.recent.map((r) => (
            <li key={r.jobId} className="flex flex-wrap items-start justify-between gap-2 py-2">
              <div className="min-w-0">
                <p>
                  <span className="font-mono text-xs">{r.jobId.slice(0, 8)}…</span> <span className="text-muted-foreground">· {STATUS_LABEL[r.status]}</span>
                </p>
                {r.note && <p className="truncate text-xs text-muted-foreground">{r.note}</p>}
              </div>
              <time className="shrink-0 text-xs text-muted-foreground">{formatTime(r.checkedAt)}</time>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
