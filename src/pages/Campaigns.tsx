import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AccountBadge } from '@/components/inbox/AccountBadge';
import { DataTable } from '@/components/ui/DataTable';
import { PageHeader } from '@/components/ui/PageHeader';
import { CardSkeleton, EmptyState, ErrorState } from '@/components/ui/States';
import { useAccountScope } from '@/lib/accountScope';
import { formatCount, formatDate } from '@/lib/format';
import { accountName } from '@/lib/inboxFilters';
import { getCampaignPerformance, replyRate, type CampaignPerformance } from '@/services/nextcrestData';

type Period = 'all' | '30' | '90' | '365';
const PERIODS: { key: Period; label: string }[] = [
  { key: 'all', label: 'All time' },
  { key: '30', label: 'Last 30 days' },
  { key: '90', label: 'Last 90 days' },
  { key: '365', label: 'Last 12 months' },
];

const UNAVAILABLE = 'Not available';

function sinceFor(period: Period): string | null {
  if (period === 'all') return null;
  const d = new Date();
  d.setDate(d.getDate() - Number(period));
  return d.toISOString();
}

const rateText = (replies: number, sent: number) => {
  const rate = replyRate(replies, sent);
  return rate === null ? '—' : `${rate}%`;
};

const latest = (...dates: (string | null)[]) => dates.filter((d): d is string => !!d).sort().at(-1) ?? null;

// Campaigns are created and sent in SmarterContact. This page mirrors them from the campaign history uploaded from
// SmarterContact and the synced inbox of each account, and shows how each one performed.
export function Campaigns() {
  const { accountId, accounts } = useAccountScope();
  const [period, setPeriod] = useState<Period>('all');
  const since = useMemo(() => sinceFor(period), [period]);
  const query = useQuery({
    queryKey: ['campaign-performance', accountId, period],
    queryFn: () => getCampaignPerformance(accountId, since),
    staleTime: 60_000,
  });
  const rows = useMemo(() => query.data ?? [], [query.data]);

  const totals = rows.reduce(
    (acc, c) => ({
      leads: acc.leads + c.leadsTargeted,
      sent: acc.sent + c.textsSent,
      replies: acc.replies + c.replies,
      wrong: acc.wrong + c.wrongNumbers,
      optOuts: acc.optOuts + c.optOuts,
    }),
    { leads: 0, sent: 0, replies: 0, wrong: 0, optOuts: 0 },
  );
  const lastSync = rows.reduce<string | null>((acc, c) => latest(acc, c.lastSyncedAt), null);

  const header = (
    <PageHeader
      breadcrumbs={[{ label: 'Command Center', to: '/dashboard' }, { label: 'Campaign Performance' }]}
      title="Campaign Performance"
      description={`SmarterContact campaigns and how they performed, per account. Campaigns are created and sent in SmarterContact.${lastSync ? ` Last update ${formatDate(lastSync)}.` : ''}`}
      actions={
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          Period
          <select className="field h-9 w-40" value={period} onChange={(e) => setPeriod(e.target.value as Period)} aria-label="Period">
            {PERIODS.map((p) => (
              <option key={p.key} value={p.key}>{p.label}</option>
            ))}
          </select>
        </label>
      }
    />
  );

  if (query.isPending) {
    return (
      <div className="space-y-6">
        {header}
        <CardSkeleton rows={4} />
      </div>
    );
  }
  if (query.isError) {
    return (
      <div className="space-y-6">
        {header}
        <ErrorState message={(query.error as Error).message} onRetry={() => query.refetch()} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {header}

      <section aria-label="Campaign totals" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-6">
        <Tile label="Leads targeted" value={formatCount(totals.leads)} />
        <Tile label="Texts sent" value={formatCount(totals.sent)} />
        <Tile label="Replies" value={formatCount(totals.replies)} />
        <Tile label="Reply rate" value={rateText(totals.replies, totals.sent)} />
        <Tile label="Wrong numbers" value={formatCount(totals.wrong)} />
        <Tile label="Opt-outs" value={formatCount(totals.optOuts)} />
      </section>

      <details className="card p-4 text-xs text-muted-foreground">
        <summary className="cursor-pointer text-sm font-medium text-foreground">How these numbers are counted</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          <li><strong>Texts sent</strong>: send records in the campaign history uploaded from SmarterContact (one per contact texted).</li>
          <li><strong>Replies</strong>: texted numbers that answered in the same account on or after the campaign's first send. Opt-outs (STOP) are not counted as replies.</li>
          <li><strong>Reply rate</strong> = replies received ÷ texts sent × 100.</li>
          <li><strong>Wrong numbers / opt-outs</strong>: texted numbers marked as such in NextCrest or SmarterContact; each number is counted once.</li>
          <li><strong>Follow-ups</strong>: SmarterContact does not provide follow-ups per campaign, so they are shown as "{UNAVAILABLE}" rather than 0. See <Link className="text-primary hover:underline" to="/followups">Follow-ups</Link> for the follow-up queue.</li>
          <li>A campaign appears here once its history file is uploaded on the Data Import page (SmarterContact history). Its replies update with every inbox sync.</li>
        </ul>
      </details>

      <div className="card overflow-hidden">
        <DataTable<CampaignPerformance>
          caption="Campaign performance"
          rows={rows}
          rowKey={(c) => `${c.campaignId}|${c.accountId ?? ''}`}
          searchPlaceholder="Search campaign, file, county"
          empty={
            <EmptyState
              title="No campaigns yet"
              description="Upload a SmarterContact campaign history file on the Data Import page. Its campaigns, sends and replies appear here."
            />
          }
          columns={[
            {
              key: 'name',
              header: 'Campaign',
              cell: (c) => (
                <div className="min-w-[12rem]">
                  <div className="flex items-center gap-1.5">
                    <span className="font-medium">{c.name}</span>
                    <AccountBadge name={accountName(c.accountId, accounts) || 'No account'} />
                  </div>
                  {c.fileName && <div className="text-xs text-muted-foreground">File: {c.fileName}</div>}
                  <div className="text-xs text-muted-foreground">
                    {[c.states.join(', '), c.counties.slice(0, 3).join(', ') + (c.counties.length > 3 ? ` +${c.counties.length - 3}` : '')].filter(Boolean).join(' · ') || '—'}
                  </div>
                </div>
              ),
              sortValue: (c) => c.name,
              searchValue: (c) => `${c.name} ${c.fileName ?? ''} ${c.states.join(' ')} ${c.counties.join(' ')} ${accountName(c.accountId, accounts)}`,
            },
            { key: 'started', header: 'Started', cell: (c) => (c.startedAt ? formatDate(c.startedAt) : '—'), sortValue: (c) => c.startedAt, hideBelow: 'md' },
            { key: 'leads', header: 'Leads', cell: (c) => formatCount(c.leadsTargeted), sortValue: (c) => c.leadsTargeted },
            { key: 'sent', header: 'Texts sent', cell: (c) => formatCount(c.textsSent), sortValue: (c) => c.textsSent },
            { key: 'replies', header: 'Replies', cell: (c) => formatCount(c.replies), sortValue: (c) => c.replies },
            { key: 'rate', header: 'Reply rate', cell: (c) => rateText(c.replies, c.textsSent), sortValue: (c) => replyRate(c.replies, c.textsSent) },
            { key: 'wrong', header: 'Wrong numbers', cell: (c) => formatCount(c.wrongNumbers), sortValue: (c) => c.wrongNumbers, hideBelow: 'lg' },
            { key: 'optouts', header: 'Opt-outs', cell: (c) => formatCount(c.optOuts), sortValue: (c) => c.optOuts, hideBelow: 'lg' },
            { key: 'followups', header: 'Follow-ups', cell: () => <span className="text-xs text-muted-foreground" title="SmarterContact does not provide follow-ups per campaign">{UNAVAILABLE}</span>, hideBelow: 'lg' },
            {
              key: 'last',
              header: 'Last activity',
              cell: (c) => {
                const last = latest(c.lastSentAt, c.lastReplyAt);
                return last ? formatDate(last) : '—';
              },
              sortValue: (c) => latest(c.lastSentAt, c.lastReplyAt),
              hideBelow: 'md',
            },
            { key: 'synced', header: 'Last sync', cell: (c) => (c.lastSyncedAt ? formatDate(c.lastSyncedAt) : '—'), sortValue: (c) => c.lastSyncedAt, hideBelow: 'lg' },
          ]}
        />
      </div>
    </div>
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="card p-5">
      <div className="text-sm font-medium text-muted-foreground">{label}</div>
      <div className="mt-1 text-3xl font-semibold tabular-nums">{value}</div>
    </div>
  );
}
