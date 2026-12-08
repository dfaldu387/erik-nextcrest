import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Clock, PhoneOff, UserSearch } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { type Column, DataTable } from '@/components/ui/DataTable';
import { KPICard } from '@/components/ui/KPICard';
import { PageHeader } from '@/components/ui/PageHeader';
import { SearchableSelect } from '@/components/ui/SearchableSelect';
import { EmptyState, ErrorState } from '@/components/ui/States';
import { usePropertyFilterOptionsQuery } from '@/hooks/useNextCrestData';
import { downloadCsv, toCsv } from '@/lib/csv';
import { formatCount, formatDate } from '@/lib/format';
import { fullPropertyAddress } from '@/lib/inboxFilters';
import { usePermissions } from '@/lib/permissions';
import { buildReskipFile } from '@/lib/reskipExport';
import {
  exportRefreshCandidates,
  getRefreshCandidates,
  getWrongPhonesByProperty,
  getRefreshSummary,
  saveRefreshDays,
  type RefreshNeed,
  type RefreshRecord,
} from '@/services/nextcrestData';

const PAGE = 100;

const NEED_LABEL: Record<Exclude<RefreshNeed, 'any'>, string> = {
  data: 'Data outdated',
  skip: 'Skip trace outdated',
  never_skipped: 'Never skip traced',
  wrong_number: 'Wrong number',
};

const NEED_TABS: { key: RefreshNeed; label: string }[] = [
  { key: 'any', label: 'All that need action' },
  { key: 'wrong_number', label: 'Wrong numbers' },
  { key: 'skip', label: 'Skip trace outdated' },
  { key: 'never_skipped', label: 'Never skip traced' },
  { key: 'data', label: 'Property data outdated' },
];

const NEED_TONE: Record<string, string> = {
  wrong_number: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200',
  skip: 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200',
  never_skipped: 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-200',
  data: 'bg-blue-100 text-blue-900 dark:bg-blue-950 dark:text-blue-200',
};

function sourceName(source: string): string {
  if (source === 'land_portal' || source === 'landportal') return 'Land Portal';
  return source ? source.replace(/_/g, ' ') : '—';
}

// Records whose property data or skip trace is older than the refresh period, never skip traced, or with wrong numbers.
// Nothing here buys data or runs a paid skip trace: the page exports a file for the provider, and the provider's result is
// imported on the Skip Trace page, which adds the new numbers and keeps the old ones.
export function DataRefresh() {
  const [need, setNeed] = useState<RefreshNeed>('any');
  const [state, setState] = useState('');
  const [county, setCounty] = useState('');
  const [cursors, setCursors] = useState<(string | null)[]>([null]); // start id of each page seen so far
  const [selected, setSelected] = useState<Map<string, RefreshRecord>>(new Map());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [daysDraft, setDaysDraft] = useState<string>('');
  const perms = usePermissions();
  const queryClient = useQueryClient();

  const options = usePropertyFilterOptionsQuery();
  const places = options.data?.places ?? [];
  const states = [...new Set(places.map((p) => p.state))].sort();
  const counties = [...new Set(places.filter((p) => !state || p.state === state).map((p) => p.county))].sort();

  const summary = useQuery({ queryKey: ['refresh-summary'], queryFn: () => getRefreshSummary(), staleTime: 60_000 });
  const days = summary.data?.days;
  const query = { need, state, county, days };
  const after = cursors[cursors.length - 1];
  const list = useQuery({
    queryKey: ['refresh-candidates', need, state, county, days, after],
    queryFn: () => getRefreshCandidates(query, after, PAGE),
    enabled: summary.isSuccess,
  });
  const rows = useMemo(() => list.data ?? [], [list.data]);

  const resetPaging = () => {
    setCursors([null]);
    setSelected(new Map());
  };

  const exportFile = async (records: RefreshRecord[]) => {
    const wrongPhones = await getWrongPhonesByProperty(records.map((r) => r.id));
    const file = buildReskipFile(records, wrongPhones);
    const stamp = new Date().toISOString().slice(0, 10);
    downloadCsv(`Reskip_${need}_${stamp}.csv`, toCsv(file.headers, file.rows));
    setMessage({
      tone: 'ok',
      text: `Exported ${formatCount(file.owners)} owners (${formatCount(file.parcels)} properties). Send the file to your skip-trace provider, then import their result on the Skip Trace page — new numbers are added and old ones are kept.`,
    });
  };

  const exportSelected = async () => {
    setMessage(null);
    await exportFile([...selected.values()]);
  };

  const exportAll = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const records = await exportRefreshCandidates(query);
      if (records.length === 0) setMessage({ tone: 'error', text: 'No records match these filters.' });
      else await exportFile(records);
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : 'The export failed.' });
    } finally {
      setBusy(false);
    }
  };

  const saveDays = async () => {
    const value = Number(daysDraft);
    const result = await saveRefreshDays(value);
    if (!result.ok) {
      setMessage({ tone: 'error', text: result.message });
      return;
    }
    setDaysDraft('');
    setMessage({ tone: 'ok', text: `Records are now due for a refresh after ${value} days.` });
    resetPaging();
    void queryClient.invalidateQueries({ queryKey: ['refresh-summary'] });
  };

  const columns: Column<RefreshRecord>[] = [
    {
      key: 'property',
      header: 'Property',
      cell: (r) => (
        <div className="min-w-[12rem]">
          <Link to={`/properties/${r.id}`} className="font-medium text-primary hover:underline" onClick={(e) => e.stopPropagation()}>
            {r.apn}
          </Link>
          <div className="text-xs text-muted-foreground">
            {fullPropertyAddress({ street: r.propertyAddress, city: r.propertyCity, state: r.state, zip: r.zip }) || `${r.county}, ${r.state}`}
          </div>
        </div>
      ),
    },
    { key: 'owner', header: 'Owner', cell: (r) => r.ownerName || '—' },
    {
      key: 'data',
      header: 'Property data',
      cell: (r) => (
        <div className="text-xs">
          <div>{r.lastDataUpdate ? formatDate(r.lastDataUpdate) : '—'}</div>
          <div className="text-muted-foreground">{sourceName(r.dataSource)}</div>
        </div>
      ),
    },
    {
      key: 'skip',
      header: 'Last skip trace',
      cell: (r) => (
        <div className="text-xs">
          <div>{r.lastSkipTracedAt ? formatDate(r.lastSkipTracedAt) : 'Never'}</div>
          <div className="text-muted-foreground">{r.lastSkipTraceProvider ? sourceName(r.lastSkipTraceProvider) : ''}</div>
        </div>
      ),
    },
    {
      key: 'phones',
      header: 'Numbers',
      cell: (r) => (
        <span className="text-xs tabular-nums">
          {r.phoneCount}
          {r.wrongNumberCount > 0 && <span className="text-red-700 dark:text-red-300"> ({r.wrongNumberCount} wrong)</span>}
        </span>
      ),
    },
    {
      key: 'needs',
      header: 'Needs',
      cell: (r) => (
        <div className="flex flex-wrap gap-1">
          {r.needs.map((n) => (
            <span key={n} className={`whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${NEED_TONE[n] ?? ''}`}>
              {NEED_LABEL[n] ?? n}
            </span>
          ))}
        </div>
      ),
    },
  ];

  const s = summary.data;

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumbs={[{ label: 'Command Center', to: '/dashboard' }, { label: 'Data Refresh' }]}
        title="Data Refresh"
        description={`Records not refreshed in ${days ?? 90} days, never skip traced, or with wrong numbers. Nothing is bought or skip traced from this page.`}
      />

      {summary.isError ? (
        <ErrorState message={(summary.error as Error).message} onRetry={() => summary.refetch()} />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <KPICard label="Wrong numbers" value={s ? formatCount(s.wrongNumber) : '…'} help="Properties with at least one number marked wrong." icon={PhoneOff} tone="red" />
          <KPICard label="Skip trace outdated" value={s ? formatCount(s.skipStale) : '…'} help={`Last skip trace more than ${days ?? 90} days ago.`} icon={Clock} tone="amber" />
          <KPICard label="Never skip traced" value={s ? formatCount(s.neverSkipped) : '…'} help="No skip-trace result recorded for the owner." icon={UserSearch} tone="slate" />
          <KPICard label="Property data outdated" value={s ? formatCount(s.dataStale) : '…'} help={`Property data last updated more than ${days ?? 90} days ago.`} icon={AlertTriangle} tone="blue" />
        </div>
      )}

      <section className="card space-y-4 p-4">
        <div role="tablist" aria-label="What needs action" className="flex flex-wrap gap-2">
          {NEED_TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={need === t.key}
              onClick={() => {
                setNeed(t.key);
                resetPaging();
              }}
              className={`h-8 rounded-full border px-3 text-sm ${need === t.key ? 'border-primary bg-primary text-primary-foreground' : 'border-border hover:bg-accent'}`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <label className="flex w-40 flex-col gap-1.5 text-xs font-medium text-muted-foreground">
            State
            <SearchableSelect
              ariaLabel="State"
              options={states}
              value={state}
              placeholder="All states"
              onChange={(v) => {
                setState(v);
                setCounty('');
                resetPaging();
              }}
            />
          </label>
          <label className="flex w-48 flex-col gap-1.5 text-xs font-medium text-muted-foreground">
            County
            <SearchableSelect
              ariaLabel="County"
              options={counties}
              value={county}
              placeholder="All counties"
              onChange={(v) => {
                setCounty(v);
                resetPaging();
              }}
            />
          </label>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <button type="button" className="btn-secondary h-9 px-3" disabled={selected.size === 0 || busy} onClick={exportSelected}>
              Export {formatCount(selected.size)} selected for re-skip
            </button>
            <button type="button" className="btn-primary h-9 px-3" disabled={busy || rows.length === 0} onClick={exportAll}>
              {busy ? 'Preparing file…' : 'Export all matching for re-skip'}
            </button>
          </div>
        </div>

        {message && (
          <p role={message.tone === 'error' ? 'alert' : 'status'} className={`text-sm ${message.tone === 'error' ? 'text-red-700 dark:text-red-300' : 'text-green-800 dark:text-green-200'}`}>
            {message.text}{' '}
            {message.tone === 'ok' && <Link to="/skip-trace" className="text-primary hover:underline">Go to Skip Trace</Link>}
          </p>
        )}

        {list.isError ? (
          <ErrorState message={(list.error as Error).message} onRetry={() => list.refetch()} />
        ) : !list.isPending && rows.length === 0 && cursors.length === 1 ? (
          <EmptyState title="Nothing needs action here" description="No records match this filter. Try another tab or clear the state and county." />
        ) : (
          <>
            <DataTable<RefreshRecord>
              caption="Records that need a refresh"
              columns={columns}
              rows={rows}
              rowKey={(r) => r.id}
              isLoading={list.isPending}
              empty={null}
              defaultPageSize={PAGE}
              selection={{
                selected: new Set(selected.keys()),
                onToggle: (r) =>
                  setSelected((prev) => {
                    const next = new Map(prev);
                    if (next.has(r.id)) next.delete(r.id);
                    else next.set(r.id, r);
                    return next;
                  }),
                onTogglePage: (pageRows, all) =>
                  setSelected((prev) => {
                    const next = new Map(prev);
                    for (const r of pageRows) {
                      if (all) next.delete(r.id);
                      else next.set(r.id, r);
                    }
                    return next;
                  }),
                label: (r) => `Select ${r.apn}`,
                onClear: () => setSelected(new Map()),
              }}
            />
            <div className="flex items-center justify-between text-sm">
              <button type="button" className="btn-secondary h-8 px-3" disabled={cursors.length === 1} onClick={() => setCursors((c) => c.slice(0, -1))}>
                Previous
              </button>
              <span className="text-xs text-muted-foreground">Page {cursors.length}</span>
              <button
                type="button"
                className="btn-secondary h-8 px-3"
                disabled={rows.length < PAGE}
                onClick={() => setCursors((c) => [...c, rows[rows.length - 1].id])}
              >
                Next
              </button>
            </div>
          </>
        )}
      </section>

      {perms.isAdmin && (
        <section className="card flex flex-wrap items-end gap-3 p-4 text-sm">
          <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
            Refresh period (days)
            <input
              type="number"
              min={7}
              max={730}
              className="field w-28"
              placeholder={String(days ?? 90)}
              value={daysDraft}
              onChange={(e) => setDaysDraft(e.target.value)}
            />
          </label>
          <button type="button" className="btn-secondary h-9 px-3" disabled={!daysDraft} onClick={saveDays}>
            Save period
          </button>
          <span className="text-xs text-muted-foreground">A record is due when its data or skip trace is older than this. The meeting agreed on about 90 days.</span>
        </section>
      )}
    </div>
  );
}
