import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, PhoneCall, RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { SkipTraceFileImport } from '@/components/skiptrace/SkipTraceFileImport';
import { SkipTraceHistory } from '@/components/skiptrace/SkipTraceHistory';
import { SkipTraceSyncPanel } from '@/components/skiptrace/SkipTraceSyncPanel';
import { PageHeader } from '@/components/ui/PageHeader';
import { EmptyState, ErrorState } from '@/components/ui/States';
import { createSkipTrace, getSkipTrace, type SkipTraceCreated } from '@/lib/landportal';
import { confirmAction } from '@/lib/confirmDialog';
import { downloadCsv, toCsv } from '@/lib/csv';
import { formatCount, formatTime } from '@/lib/format';
import { buildSkipTraceOrder, MAX_ORDER_OWNERS, withoutUsablePhone } from '@/lib/skipTraceOrder';
import {
  getPropertyFilterOptions,
  getSkipTraceCandidates,
  listSkipTraceOrders,
  ownersWithUsablePhone,
  recordSkipTraceOrder,
  type SkipCandidateRow,
  type SkipStatus,
} from '@/services/nextcrestData';

const STATUS_LABEL: Record<SkipStatus, string> = { new: 'New', traced: 'Already traced', pending: 'Ordered, waiting' };
const STATUS_STYLE: Record<SkipStatus, string> = {
  new: 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200',
  traced: 'bg-slate-200 text-slate-800 dark:bg-slate-800 dark:text-slate-200',
  pending: 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200',
};
const ROWS_SHOWN = 200;

interface OrderOutcome {
  created: SkipTraceCreated;
  recorded: boolean;
  recordError: string | null;
}

// Orders Land Portal skip traces for owners who have not been traced. Owners already traced, or ordered in the last
// 14 days, are left out so nobody is paid for twice. A test run uses simulated data and no tokens.
export function SkipTrace() {
  const queryClient = useQueryClient();
  const options = useQuery({ queryKey: ['property-filter-options'], queryFn: getPropertyFilterOptions, staleTime: 5 * 60_000 });
  const orders = useQuery({ queryKey: ['skip-trace-orders'], queryFn: () => listSkipTraceOrders() });

  const [state, setState] = useState('');
  const [county, setCounty] = useState('');
  const [searched, setSearched] = useState<{ state: string; county: string } | null>(null);
  const [testMode, setTestMode] = useState(true);
  const [outcome, setOutcome] = useState<OrderOutcome | null>(null);

  const states = useMemo(() => [...new Set((options.data?.places ?? []).map((p) => p.state))].sort(), [options.data]);
  const counties = useMemo(
    () => (options.data?.places ?? []).filter((p) => p.state === state).map((p) => p.county).sort(),
    [options.data, state],
  );

  const candidates = useQuery({
    queryKey: ['skip-trace-candidates', searched?.state, searched?.county],
    enabled: searched !== null,
    queryFn: () => getSkipTraceCandidates(searched?.state || null, searched?.county || null, MAX_ORDER_OWNERS),
  });
  const rows = useMemo(() => candidates.data ?? [], [candidates.data]);
  const fresh = useMemo(() => rows.filter((r) => r.skipStatus === 'new'), [rows]);
  const counts = {
    traced: rows.filter((r) => r.skipStatus === 'traced').length,
    pending: rows.filter((r) => r.skipStatus === 'pending').length,
  };
  const totalOwners = rows[0]?.totalOwners ?? 0;
  const truncated = totalOwners > rows.length;

  const order = useMutation<OrderOutcome, Error, void>({
    mutationFn: async () => {
      // Skip owners who already have a usable phone. Only the rest are ordered (owners_with_usable_phone, migration 120).
      const usable = await ownersWithUsablePhone(fresh.map((r) => r.ownerKey));
      const { toOrder, skippedUsable } = withoutUsablePhone(fresh, usable);
      if (toOrder.length === 0) {
        throw new Error(`All ${skippedUsable.toLocaleString('en-US')} owners already have a usable phone, so nothing was ordered.`);
      }
      const built = buildSkipTraceOrder(toOrder, testMode);
      const created = (await createSkipTrace(built.request)).data;
      try {
        await recordSkipTraceOrder({ jobId: created.skip_trace_id, testMode: created.test_mode, tokensLeft: created.tokens_left, owners: built.owners });
        return { created, recorded: true, recordError: null };
      } catch (error) {
        // Land Portal accepted the order, so it is not lost: say so and keep the job id.
        return { created, recorded: false, recordError: error instanceof Error ? error.message : 'It could not be recorded.' };
      }
    },
    onSuccess: (result) => {
      setOutcome(result);
      void queryClient.invalidateQueries({ queryKey: ['skip-trace-candidates'] });
      void queryClient.invalidateQueries({ queryKey: ['skip-trace-orders'] });
    },
  });

  const status = useMutation({ mutationFn: (jobId: string) => getSkipTrace(jobId) });

  // Exports the owners found (with their skip-trace status) so they can be sent to another skip-tracing provider.
  // The owner key is included so the provider's results can be imported back and matched to the same owner.
  const exportOwners = (only: 'all' | 'new') => {
    const list = only === 'new' ? fresh : rows;
    const csv = toCsv(
      ['nc_owner_key', 'Owner', 'Mailing address', 'Mailing city', 'Mailing state', 'Mailing zip', 'APN', 'Property state', 'County', 'Skip-trace status'],
      list.map((r) => [r.ownerKey, r.ownerName, r.mailingAddress, r.mailingCity, r.mailingState, r.mailingZip, r.apn, r.propertyState, r.county, STATUS_LABEL[r.skipStatus]]),
    );
    const place = [searched?.state, searched?.county].filter(Boolean).join('-').replace(/\s+/g, '_') || 'all';
    downloadCsv(`skip-trace-owners-${place}-${only}.csv`, csv);
  };

  const placeOrder = async () => {
    const tokens = testMode ? 'No tokens are used (test run, simulated results).' : `This uses ${formatCount(fresh.length)} skip-trace tokens. Rows with no match are refunded when the job finishes.`;
    const ok = await confirmAction({
      title: `${testMode ? 'Run a TEST skip trace' : 'Order a skip trace'} for ${formatCount(fresh.length)} owners?`,
      lines: [tokens],
      confirmText: testMode ? 'Run test' : 'Place order',
    });
    if (ok) {
      setOutcome(null);
      order.mutate();
    }
  };

  const header = (
    <PageHeader
      breadcrumbs={[{ label: 'Command Center', to: '/dashboard' }, { label: 'Skip Trace' }]}
      title="Skip Trace"
      description="Order skip traces for owners who have not been traced. Owners already traced, or ordered in the last 14 days, are left out."
    />
  );

  return (
    <div className="space-y-6">
      {header}

      <section aria-labelledby="skip-find-heading" className="card space-y-4 p-5">
        <h2 id="skip-find-heading" className="text-base font-semibold">
          Find owners
        </h2>
        <div className="grid gap-4 md:grid-cols-[1fr_1fr_auto] md:items-end">
          <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
            State
            <select
              className="field"
              value={state}
              onChange={(e) => {
                setState(e.target.value);
                setCounty('');
              }}
            >
              <option value="">All states</option>
              {states.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
            County
            <select className="field" value={county} onChange={(e) => setCounty(e.target.value)} disabled={!state}>
              <option value="">All counties</option>
              {counties.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="btn-primary h-10" onClick={() => setSearched({ state, county })}>
            Find owners
          </button>
        </div>
        <p className="text-xs text-muted-foreground">
          Only owners with a full mailing address (street, city, state and ZIP) can be ordered. Land Portal requires it.
        </p>
      </section>

      {candidates.isError && <ErrorState message={candidates.error instanceof Error ? candidates.error.message : 'The owners could not be loaded.'} onRetry={() => candidates.refetch()} />}
      {candidates.isFetching && <p className="text-sm text-muted-foreground">Checking owners…</p>}

      {searched && candidates.data && (
        <>
          <dl aria-label="Summary" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Owners found" value={formatCount(totalOwners)} />
            <Stat label="Already traced (left out)" value={formatCount(counts.traced)} />
            <Stat label="Ordered, waiting (left out)" value={formatCount(counts.pending)} />
            <Stat label="New (can be ordered)" value={formatCount(fresh.length)} />
          </dl>
          {truncated && (
            <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
              {formatCount(totalOwners)} owners match, and this screen handles {formatCount(rows.length)} at a time. Narrow the search by county to see the rest.
            </p>
          )}

          <section aria-labelledby="skip-order-heading" className="card space-y-4 p-5">
            <h2 id="skip-order-heading" className="text-base font-semibold">
              Order
            </h2>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={testMode} onChange={(e) => setTestMode(e.target.checked)} />
              <span>
                <span className="font-medium">Test run</span> — simulated results, no tokens used. Untick it to place a real order.
              </span>
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" className="btn-primary h-10 gap-2" disabled={fresh.length === 0 || order.isPending} onClick={placeOrder}>
                <PhoneCall className="h-4 w-4" aria-hidden="true" />
                {order.isPending ? 'Ordering…' : `${testMode ? 'Test' : 'Order'} ${formatCount(fresh.length)} new owners`}
              </button>
              {!testMode && fresh.length > 0 && (
                <span className="text-sm text-muted-foreground">Uses {formatCount(fresh.length)} skip-trace tokens.</span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-3 border-t border-border pt-3">
              <button type="button" className="btn-ghost h-9" disabled={rows.length === 0} onClick={() => exportOwners('all')}>
                Export all {formatCount(rows.length)} owners (CSV)
              </button>
              <button type="button" className="btn-ghost h-9" disabled={fresh.length === 0} onClick={() => exportOwners('new')}>
                Export new owners only (CSV)
              </button>
              <span className="text-xs text-muted-foreground">For another skip-tracing provider. Keep the nc_owner_key column so results import back to the same owner.</span>
            </div>
            {order.isError && (
              <p role="alert" className="text-sm text-red-700 dark:text-red-300">
                {order.error.message}
              </p>
            )}
            {outcome && (
              <div role="status" className="space-y-2 rounded-md border border-border p-3 text-sm">
                <p className="flex items-center gap-2 font-medium text-green-800 dark:text-green-300">
                  <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                  {outcome.created.test_mode ? 'Test order accepted' : 'Order accepted'} for {formatCount(outcome.created.total_rows)} owners.
                </p>
                <p className="font-mono text-xs text-muted-foreground">Land Portal job {outcome.created.skip_trace_id} · {outcome.created.status} · {formatCount(outcome.created.tokens_left)} tokens left</p>
                {!outcome.recorded && (
                  <p className="text-amber-800 dark:text-amber-300">
                    Land Portal accepted the order, but it could not be recorded here ({outcome.recordError}). Keep the job id above. These owners will not show as waiting until it is recorded.
                  </p>
                )}
                <p className="text-muted-foreground">
                  Results are loaded automatically, within about 10 minutes of Land Portal finishing the job. Until then these owners show as waiting.
                </p>
              </div>
            )}
          </section>

          <section aria-labelledby="skip-owners-heading" className="card overflow-hidden">
            <div className="border-b border-border px-4 py-3">
              <h2 id="skip-owners-heading" className="text-sm font-semibold">
                Owners
              </h2>
              <p className="text-xs text-muted-foreground">New owners first, then owners with the most properties. Showing {formatCount(Math.min(rows.length, ROWS_SHOWN))} of {formatCount(rows.length)}.</p>
            </div>
            {rows.length === 0 ? (
              <div className="p-4">
                <EmptyState title="No owners to show" description="No owner here has a full mailing address, or the area has no properties." />
              </div>
            ) : (
              <div className="max-h-96 overflow-auto">
                <table className="w-full min-w-[720px] text-left text-sm">
                  <caption className="sr-only">Owners and their skip-trace status</caption>
                  <thead className="sticky top-0 bg-card text-xs uppercase tracking-wide text-muted-foreground">
                    <tr>
                      <th scope="col" className="px-4 py-2 font-semibold">Owner</th>
                      <th scope="col" className="px-4 py-2 font-semibold">Mailing address</th>
                      <th scope="col" className="px-4 py-2 font-semibold">Example parcel</th>
                      <th scope="col" className="px-4 py-2 text-right font-semibold">Properties</th>
                      <th scope="col" className="px-4 py-2 font-semibold">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice(0, ROWS_SHOWN).map((r) => (
                      <OwnerRow key={r.ownerKey} row={r} />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      <SkipTraceHistory />

      <SkipTraceSyncPanel />

      <SkipTraceFileImport />

      <section aria-labelledby="skip-orders-heading" className="card space-y-3 p-5">
        <h2 id="skip-orders-heading" className="text-base font-semibold">
          Orders placed here
        </h2>
        {orders.isError ? (
          <ErrorState message="The orders could not be loaded." onRetry={() => orders.refetch()} />
        ) : (orders.data ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">No orders yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-sm">
              <caption className="sr-only">Skip-trace orders</caption>
              <thead>
                <tr className="border-b border-border text-xs uppercase tracking-wide text-muted-foreground">
                  <th scope="col" className="px-3 py-2 font-medium">Ordered</th>
                  <th scope="col" className="px-3 py-2 font-medium">Job</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Owners</th>
                  <th scope="col" className="px-3 py-2 font-medium">Type</th>
                  <th scope="col" className="px-3 py-2 font-medium">Status</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Matched</th>
                  <th scope="col" className="px-3 py-2 font-medium"><span className="sr-only">Refresh</span></th>
                </tr>
              </thead>
              <tbody>
                {(orders.data ?? []).map((o) => (
                  <tr key={o.id} className="border-b border-border last:border-0">
                    <td className="whitespace-nowrap px-3 py-2 text-xs">{formatTime(o.createdAt)}</td>
                    <td className="px-3 py-2 font-mono text-xs">{o.jobId.slice(0, 8)}…</td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatCount(o.ownerCount)}</td>
                    <td className="px-3 py-2">{o.testMode ? 'Test' : 'Real'}</td>
                    <td className="px-3 py-2">{status.data?.data.skip_trace_id === o.jobId ? status.data.data.status : (o.status ?? 'not synced yet')}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{o.successRows == null ? '—' : formatCount(o.successRows)}</td>
                    <td className="px-3 py-2">
                      <button type="button" className="btn-ghost h-8 w-8 p-0" aria-label="Check status at Land Portal" title="Check status at Land Portal" onClick={() => status.mutate(o.jobId)}>
                        <RefreshCw className="mx-auto h-4 w-4" aria-hidden="true" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {status.isError && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{status.error instanceof Error ? status.error.message : 'The status could not be checked.'}</p>}
      </section>
    </div>
  );
}

function OwnerRow({ row }: { row: SkipCandidateRow }) {
  return (
    <tr className="border-b border-border last:border-0">
      <td className="px-4 py-2">{row.ownerName || '—'}</td>
      <td className="px-4 py-2 text-muted-foreground">
        {row.mailingAddress}, {row.mailingCity}, {row.mailingState} {row.mailingZip}
      </td>
      <td className="px-4 py-2 text-muted-foreground">
        <span className="font-mono text-xs">{row.apn}</span> · {row.county}, {row.propertyState}
      </td>
      <td className="px-4 py-2 text-right tabular-nums">{formatCount(row.ownerProperties)}</td>
      <td className="px-4 py-2">
        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLE[row.skipStatus]}`}>{STATUS_LABEL[row.skipStatus]}</span>
      </td>
    </tr>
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
