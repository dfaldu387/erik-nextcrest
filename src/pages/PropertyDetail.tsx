import type { ReactNode } from 'react';
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { DatePicker } from '@/components/ui/DatePicker';
import { PageHeader } from '@/components/ui/PageHeader';
import { CardSkeleton, EmptyState, ErrorState } from '@/components/ui/States';
import { StatusChip } from '@/components/ui/StatusChip';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getCountyMarket, getLeadHistory, getMarketingTimeline, getOwnerProperties, getOwnerSkipTrace, getPropertyChanges, getPropertyPhones, getPropertyRecord, markPhoneWrongNumber, type MarketingTimelineRow } from '@/services/nextcrestData';
import { usePropertyFactsQuery } from '@/hooks/useNextCrestData';
import { fullPropertyAddress } from '@/lib/inboxFilters';
import { clearPropertyFollowUp, getChatDateSuggestion, getPropertyFollowUp, setPropertyFollowUp } from '@/services/followUpEngine';
import { formatScheduleDate } from '@/lib/followUpSchedule';
import type { LandRecord, MarketingStatus } from '@/data/types';
import { normalizePhone } from '@/lib/campaignExport';
import { daysSince, formatAcres, formatDate } from '@/lib/format';
import { splitOwner } from '@/lib/owner';

const TABS = [
  'Overview',
  'Ownership',
  'Location',
  'Data sources',
  'Acquisition',
  'Marketing',
  'Responses',
  'Follow-ups',
  'Notes',
  'Audit',
] as const;
type Tab = (typeof TABS)[number];

const NOT_RECORDED = 'Not recorded';

const followUpText: Record<MarketingStatus, string> = {
  never_marketed: 'Not in a follow-up sequence yet.',
  contacted_1: 'Contacted once. Waiting for the next follow-up window.',
  contacted_2: 'Contacted twice. Waiting for the next follow-up window.',
  contacted_3: 'Contact limit reached. Eligible for re-hit after 90 days.',
  followup_due: 'Due for follow-up.',
  rehit_due: 'Due for the 90-day re-hit.',
  wrong_number: 'Excluded: wrong number on file.',
  opted_out: 'Excluded: owner opted out.',
};

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="divide-y divide-border rounded-md border border-border">
      {rows.map(([label, value]) => (
        <div key={label} className="flex justify-between gap-4 px-4 py-2.5 text-sm">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="text-right font-medium">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="card space-y-3 p-5">
      <h2 className="text-sm font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export function PropertyDetail() {
  const { id = '' } = useParams();
  const { data: record, isPending, isError, refetch } = useQuery({
    queryKey: ['property', id],
    queryFn: () => getPropertyRecord(id),
    enabled: id !== '',
  });
  const { data: market } = useQuery({
    queryKey: ['county-market', record?.state, record?.county],
    queryFn: () => getCountyMarket(record!.state, record!.county),
    enabled: Boolean(record),
  });
  const [tab, setTab] = useState<Tab>('Overview');

  if (isPending) {
    return (
      <div className="space-y-6">
        <PageHeader title="Property" description="Loading the property record." />
        <CardSkeleton rows={5} />
      </div>
    );
  }

  if (isError) {
    return (
      <div className="space-y-6">
        <PageHeader title="Property" description="Could not load this property." />
        <ErrorState message="The property could not be loaded." onRetry={() => refetch()} />
      </div>
    );
  }

  if (!record) {
    return (
      <div className="space-y-6">
        <PageHeader
          breadcrumbs={[{ label: 'Properties', to: '/properties' }, { label: 'Not found' }]}
          title="Property not found"
          description="This property is not in your database."
        />
        <div className="card">
          <EmptyState
            title="No property with this ID"
            description="It may have been merged or removed. Go back to the property list to find it."
            action={
              <Link to="/properties" className="btn-primary">
                Back to properties
              </Link>
            }
          />
        </div>
      </div>
    );
  }

  const dataset = market ?? undefined;

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumbs={[{ label: 'Properties', to: '/properties' }, { label: record.apn }]}
        title={record.ownerName}
        description={`APN ${record.apn} · ${record.county} County, ${record.state} · ${formatAcres(record.acres)}`}
        actions={<StatusChip status={record.status} />}
      />

      <div role="tablist" aria-label="Property sections" className="flex gap-1 overflow-x-auto border-b border-border [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {TABS.map((t) => (
          <button
            key={t}
            role="tab"
            type="button"
            aria-selected={t === tab}
            onClick={() => setTab(t)}
            className={`-mb-px whitespace-nowrap border-b-2 px-4 py-2.5 text-sm font-medium ${
              t === tab ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {t}
          </button>
        ))}
      </div>

      <div role="tabpanel" className="space-y-6">
        {tab === 'Overview' && <OverviewTab record={record} dataset={dataset?.name} />}
        {tab === 'Ownership' && <OwnershipTab record={record} />}
        {tab === 'Location' && <LocationTab record={record} />}
        {tab === 'Data sources' && <SourcesTab record={record} datasetId={dataset?.id} datasetName={dataset?.name} />}
        {tab === 'Acquisition' && <AcquisitionTab record={record} datasetId={dataset?.id} datasetName={dataset?.name} />}
        {tab === 'Marketing' && <MarketingTab record={record} />}
        {tab === 'Responses' && <ResponsesTab record={record} />}
        {tab === 'Follow-ups' && <FollowUpsTab record={record} />}
        {tab === 'Notes' && (
          <div className="card">
            <EmptyState title="No notes yet" description="Notes are saved once the database is connected." />
          </div>
        )}
        {tab === 'Audit' && (
          <div className="card">
            <EmptyState
              title="No audit history yet"
              description="Changes to this property will be logged here once the database and sign-in are connected."
            />
          </div>
        )}
      </div>
    </div>
  );
}

function OverviewTab({ record, dataset }: { record: LandRecord; dataset: string | undefined }) {
  const days = daysSince(record.lastContactedAt);
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Panel title="Key facts">
        <Facts
          rows={[
            ['Owner', record.ownerName],
            ['Owner type', record.ownerType],
            ['APN', <span key="apn" className="font-mono text-xs">{record.apn}</span>],
            ['County', `${record.county}, ${record.state}`],
            ['Acres', formatAcres(record.acres)],
            ['Dataset', dataset ?? NOT_RECORDED],
          ]}
        />
      </Panel>
      <Panel title="Activity timeline">
        <ol className="space-y-3 text-sm">
          <li className="flex gap-3">
            <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-primary" aria-hidden="true" />
            <span>
              <span className="font-medium">Acquired</span> <span className="text-muted-foreground">{formatDate(record.acquiredAt)}</span>
            </span>
          </li>
          {record.lastContactedAt ? (
            <li className="flex gap-3">
              <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-blue-500" aria-hidden="true" />
              <span>
                <span className="font-medium">
                  Last texted ({record.timesContacted}x total)
                </span>{' '}
                <span className="text-muted-foreground">
                  {formatDate(record.lastContactedAt)}
                  {days !== null && ` · ${days} days ago`}
                </span>
              </span>
            </li>
          ) : (
            <li className="text-muted-foreground">Never texted.</li>
          )}
          {record.responded && (
            <li className="flex gap-3">
              <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-green-600" aria-hidden="true" />
              <span className="font-medium">Owner replied</span>
            </li>
          )}
        </ol>
      </Panel>
      <div className="lg:col-span-2">
        <OwnerPropertiesPanel propertyId={record.id} />
      </div>
    </div>
  );
}

// The owner's other properties, so the team sees the whole portfolio of one owner and its contact history.
function OwnerPropertiesPanel({ propertyId }: { propertyId: string }) {
  const owned = useQuery({ queryKey: ['owner-properties', propertyId], queryFn: () => getOwnerProperties(propertyId) });
  return (
    <Panel title="Other properties of this owner">
      {owned.isPending && <p className="text-sm text-muted-foreground">Loading…</p>}
      {owned.isError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">The owner's properties could not be loaded.</p>}
      {owned.data && owned.data.length === 0 && <p className="text-sm text-muted-foreground">No other property has this owner's name and mailing address.</p>}
      {owned.data && owned.data.length > 0 && (
        <ul className="divide-y divide-border text-sm">
          {owned.data.map((property) => (
            <li key={property.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <Link to={`/properties/${property.id}`} className="font-mono text-xs text-primary hover:underline">
                {property.apn}
              </Link>
              <span className="text-muted-foreground">
                {property.county}, {property.state} · {formatAcres(property.acres)}
              </span>
              <span className="text-muted-foreground">
                {property.timesContacted > 0 ? `Texted ${property.timesContacted}x` : 'Never texted'}
                {property.lastContactedAt && ` · last ${formatDate(property.lastContactedAt)}`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function OwnershipTab({ record }: { record: LandRecord }) {
  const owner = splitOwner(record.ownerName);
  const phone = normalizePhone(record.phone);
  const facts = usePropertyFactsQuery(record.id);
  const mailing = facts.data
    ? fullPropertyAddress({ street: facts.data.mailingAddress, city: facts.data.mailingCity, state: facts.data.mailingState, zip: facts.data.mailingZip })
    : '';
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Panel title="Owner">
        <Facts
          rows={[
            ['Full name', record.ownerName],
            ['Owner type', record.ownerType],
            ['First name (for SmarterContact)', owner.first || NOT_RECORDED],
            ['Last name (for SmarterContact)', owner.isEntity ? 'Not used for entities' : owner.last || NOT_RECORDED],
            ['Phone on file', phone ? record.phone : NOT_RECORDED],
            ["Owner's mailing address", facts.isPending ? 'Loading…' : mailing || NOT_RECORDED],
            ['Email', NOT_RECORDED],
          ]}
        />
      </Panel>
      <PhoneNumbersPanel propertyId={record.id} />
      <p className="text-sm text-muted-foreground lg:col-span-2">
        Entities such as LLCs, trusts and corporations keep their full name in First Name. They are never split into a first and last name.
        The mailing address is where the owner receives mail; it is not the property's location.
      </p>
      <SkipTracePanel propertyId={record.id} />
    </div>
  );
}

const SOURCE_LABEL: Record<string, string> = { import: 'Purchase file', skip_trace: 'Skip trace' };

// Every number linked to the property, with where it came from and whether it may be texted. A number can be marked as a
// wrong number here; it stays in the list (history is kept) but is left out of campaign exports and re-skip candidates.
function PhoneNumbersPanel({ propertyId }: { propertyId: string }) {
  const queryClient = useQueryClient();
  const phones = useQuery({ queryKey: ['property-phones', propertyId], queryFn: () => getPropertyPhones(propertyId) });
  const [pending, setPending] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [note, setNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const mark = async (number: string) => {
    setPending(number);
    setNote(null);
    try {
      const result = await markPhoneWrongNumber(number, propertyId);
      setNote({
        tone: 'ok',
        text:
          result.usableNumbersLeft === 0
            ? 'Marked as a wrong number. This property has no usable number left, so it now appears on the Data Refresh page for a re-skip.'
            : 'Marked as a wrong number. It will be left out of campaign exports.',
      });
      void queryClient.invalidateQueries({ queryKey: ['property-phones', propertyId] });
      void queryClient.invalidateQueries({ queryKey: ['refresh-summary'] });
    } catch (error) {
      setNote({ tone: 'error', text: error instanceof Error ? error.message : 'The number could not be marked.' });
    } finally {
      setPending(null);
      setConfirming(null);
    }
  };

  return (
    <Panel title="Phone numbers">
      {phones.isPending && <p className="text-sm text-muted-foreground">Loading…</p>}
      {phones.isError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{(phones.error as Error).message}</p>}
      {phones.data && phones.data.length === 0 && <p className="text-sm text-muted-foreground">No phone numbers linked to this property.</p>}
      {phones.data && phones.data.length > 0 && (
        <ul className="divide-y divide-border text-sm">
          {phones.data.map((p) => {
            const flags = [p.wrongNumber && 'Wrong number', p.optedOut && 'Opted out', p.dnc && 'DNC'].filter(Boolean) as string[];
            return (
              <li key={p.phone} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div>
                  <span className={`font-mono text-xs ${p.wrongNumber ? 'line-through text-muted-foreground' : ''}`}>{p.phone}</span>
                  <div className="text-xs text-muted-foreground">
                    {SOURCE_LABEL[p.source] ?? 'Earlier import'}
                    {p.lineType ? ` · ${p.lineType}` : ''} · added {formatDate(p.addedAt)}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {flags.map((f) => (
                    <span key={f} className="rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-medium text-red-800 dark:bg-red-950 dark:text-red-200">{f}</span>
                  ))}
                  {!p.wrongNumber &&
                    (confirming === p.phone ? (
                      <span className="flex items-center gap-1 text-xs">
                        Mark as wrong?
                        <button type="button" className="btn-secondary h-7 px-2 text-xs" disabled={pending !== null} onClick={() => mark(p.phone)}>
                          {pending === p.phone ? 'Saving…' : 'Yes'}
                        </button>
                        <button type="button" className="h-7 px-2 text-xs text-muted-foreground hover:underline" onClick={() => setConfirming(null)}>
                          No
                        </button>
                      </span>
                    ) : (
                      <button type="button" className="text-xs text-primary hover:underline" onClick={() => setConfirming(p.phone)}>
                        Wrong number
                      </button>
                    ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {note && (
        <p role={note.tone === 'error' ? 'alert' : 'status'} className={`text-xs ${note.tone === 'error' ? 'text-red-700 dark:text-red-300' : 'text-green-800 dark:text-green-200'}`}>
          {note.text}
        </p>
      )}
    </Panel>
  );
}

const CHANGE_LABELS: Record<string, string> = {
  marketing_status: 'Marketing status',
  owner_name: 'Owner name',
  owner_key: 'Owner match key',
  mailing_address: 'Mailing address',
  mailing_city: 'Mailing city',
  mailing_state: 'Mailing state',
  mailing_zip: 'Mailing ZIP',
};

// The owner's latest skip trace (owner_key). Only admins and data managers can read skip-trace data.
function SkipTracePanel({ propertyId }: { propertyId: string }) {
  const trace = useQuery({ queryKey: ['owner-skip-trace', propertyId], queryFn: () => getOwnerSkipTrace(propertyId) });
  return (
    <Panel title="Skip trace (this owner)">
      {trace.isPending && <p className="text-sm text-muted-foreground">Loading…</p>}
      {trace.isError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">The skip trace could not be loaded.</p>}
      {trace.data && !trace.data.traced && (
        <p className="text-sm text-muted-foreground">No skip trace on record for this owner.</p>
      )}
      {trace.data?.traced && (
        <div className="space-y-2 text-sm">
          <p>
            {trace.data.outcome === 'matched'
              ? `${trace.data.phones.length} phone${trace.data.phones.length === 1 ? '' : 's'} found`
              : 'Traced, no phone found'}
            <span className="text-muted-foreground"> · {formatDate(trace.data.tracedAt)}</span>
          </p>
          {trace.data.phones.length > 0 && (
            <ul className="divide-y divide-border">
              {trace.data.phones.map((p) => (
                <li key={p.phone} className="flex flex-wrap justify-between gap-2 py-1.5">
                  <span className="font-mono text-xs">{p.phone}</span>
                  <span className="text-muted-foreground">
                    {p.rank === 1 ? 'Primary' : `Alt ${p.rank - 1}`}
                    {p.lineType ? ` · ${p.lineType}` : ''}
                    {p.dncFlags.length > 0 ? ` · ${p.dncFlags.join(', ')}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Panel>
  );
}

function LocationTab({ record }: { record: LandRecord }) {
  const facts = usePropertyFactsQuery(record.id);
  const f = facts.data;
  const loading = facts.isPending ? 'Loading…' : NOT_RECORDED;
  const street = f?.propertyAddress || '';
  return (
    <Panel title="Property location">
      <Facts
        rows={[
          ['Property address', f ? fullPropertyAddress({ street, city: f.propertyCity, state: record.state, zip: f.propertyZip || record.zip }) || NOT_RECORDED : loading],
          ['Street', f ? street || 'Not recorded (most land has no street address)' : loading],
          ['City', f?.propertyCity || loading],
          ['State', record.state],
          ['County', record.county],
          ['ZIP', record.zip || NOT_RECORDED],
          ['APN / parcel ID', <span key="apn" className="font-mono text-xs">{record.apn}</span>],
          ['Latitude / longitude', f && f.latitude !== null && f.longitude !== null ? `${f.latitude.toFixed(6)}, ${f.longitude.toFixed(6)}` : loading],
          ['Zoning and land use', f && (f.zoning || f.landUse) ? [f.zoning, f.landUse].filter(Boolean).join(' · ') : loading],
        ]}
      />
      <p className="text-xs text-muted-foreground">This is where the land is. The owner's mailing address is on the Ownership tab.</p>
    </Panel>
  );
}

function SourcesTab({
  record,
  datasetId,
  datasetName,
}: {
  record: LandRecord;
  datasetId: string | undefined;
  datasetName: string | undefined;
}) {
  return (
    <Panel title="Data sources">
      <Facts
        rows={[
          ['Source', 'Land Portal'],
          ['Original source record ID', NOT_RECORDED],
          [
            'Dataset',
            datasetId && datasetName ? (
              <Link key="ds" to={`/purchases/${datasetId}`} className="text-primary hover:underline">
                {datasetName}
              </Link>
            ) : (
              NOT_RECORDED
            ),
          ],
          ['First acquired', formatDate(record.acquiredAt)],
        ]}
      />
    </Panel>
  );
}

function AcquisitionTab({
  record,
  datasetId,
  datasetName,
}: {
  record: LandRecord;
  datasetId: string | undefined;
  datasetName: string | undefined;
}) {
  return (
    <Panel title="Acquisition history">
      {datasetId && datasetName ? (
        <ul className="divide-y divide-border text-sm">
          <li className="flex items-center justify-between gap-4 py-3">
            <div className="min-w-0">
              <Link to={`/purchases/${datasetId}`} className="block truncate font-mono text-xs text-primary hover:underline">
                {datasetName}
              </Link>
              <p className="text-xs text-muted-foreground">Added {formatDate(record.acquiredAt)}</p>
            </div>
            <span className="shrink-0 text-xs text-muted-foreground">Cost: {NOT_RECORDED}</span>
          </li>
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No dataset is linked to this property.</p>
      )}
    </Panel>
  );
}

function MarketingTab({ record }: { record: LandRecord }) {
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Panel title="Marketing history">
        <Facts
          rows={[
            ['Times texted', String(record.timesContacted)],
            ['Last texted', formatDate(record.lastContactedAt)],
            ['Campaigns', record.timesContacted > 0 ? 'Recorded in contact history' : 'None'],
          ]}
        />
      </Panel>
      <ChangeHistoryPanel propertyId={record.id} />
      <MarketingTimelinePanel propertyId={record.id} />
      <LeadHistoryPanel propertyId={record.id} />
    </div>
  );
}

// How the lead's status (SmarterContact labels) changed over time. Every change is kept; nothing is overwritten.
function LeadHistoryPanel({ propertyId }: { propertyId: string }) {
  const history = useQuery({ queryKey: ['lead-history', propertyId], queryFn: () => getLeadHistory(propertyId, true) });
  const rows = history.data ?? [];
  return (
    <div className="lg:col-span-2">
      <Panel title="Lead status history (SmarterContact labels)">
        {history.isPending && <p className="text-sm text-muted-foreground">Loading…</p>}
        {history.isError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">The lead status history could not be loaded.</p>}
        {history.data && rows.length === 0 && <p className="text-sm text-muted-foreground">No label changes recorded yet. Changes are recorded from the moment they happen.</p>}
        {rows.length > 0 && (
          <ul className="max-h-80 divide-y divide-border overflow-auto text-sm">
            {rows.map((r, i) => (
              <li key={`${r.changedAt}-${r.contactId}-${i}`} className="flex flex-wrap items-start justify-between gap-2 py-2">
                <div className="min-w-0">
                  <p>
                    <span className="font-medium">{r.contactName || 'Conversation'}</span>
                    {r.propertyId !== propertyId ? <span className="text-muted-foreground"> · parcel {r.apn}</span> : null}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {r.added.length > 0 && <span className="text-green-700 dark:text-green-300">+ {r.added.join(', ')}</span>}
                    {r.added.length > 0 && r.removed.length > 0 ? ' · ' : ''}
                    {r.removed.length > 0 && <span className="text-red-700 dark:text-red-300">− {r.removed.join(', ')}</span>}
                    {' · now: '}
                    {r.labelsAfter.join(', ') || 'no labels'} · {r.source === 'app' ? 'changed in NextCrest' : 'from SmarterContact'}
                  </p>
                </div>
                <time className="shrink-0 text-xs text-muted-foreground">{formatDate(r.changedAt)}</time>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

const CHANNEL_LABEL: Record<string, string> = { sms: 'Text', direct_mail: 'Direct mail', cold_call: 'Cold call', email: 'Email', other: 'Other' };

// Every outreach across platforms, newest first, so nobody is contacted twice through different tools or parcels.
function MarketingTimelinePanel({ propertyId }: { propertyId: string }) {
  const [includeOwner, setIncludeOwner] = useState(true);
  const timeline = useQuery({ queryKey: ['marketing-timeline', propertyId, includeOwner], queryFn: () => getMarketingTimeline(propertyId, includeOwner) });
  const rows: MarketingTimelineRow[] = timeline.data ?? [];
  const platforms = [...new Set(rows.map((r) => r.platform))];
  return (
    <div className="lg:col-span-2">
      <Panel title="Outreach timeline (all platforms)">
        <label className="mb-3 flex items-center gap-2 text-xs text-muted-foreground">
          <input type="checkbox" checked={includeOwner} onChange={(e) => setIncludeOwner(e.target.checked)} />
          Include this owner&apos;s other properties
        </label>
        {timeline.isPending && <p className="text-sm text-muted-foreground">Loading…</p>}
        {timeline.isError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">The marketing history could not be loaded.</p>}
        {timeline.data && rows.length === 0 && <p className="text-sm text-muted-foreground">No outreach recorded for this property yet.</p>}
        {rows.length > 0 && (
          <>
            <p className="mb-2 text-xs text-muted-foreground">
              {rows.length} {rows.length === 1 ? 'entry' : 'entries'} · platforms: {platforms.join(', ')}
            </p>
            <ul className="max-h-96 divide-y divide-border overflow-auto text-sm">
              {rows.map((r, i) => (
                <li key={`${r.occurredAt}-${r.platform}-${i}`} className="flex flex-wrap items-start justify-between gap-2 py-2">
                  <div className="min-w-0">
                    <p>
                      <span className="font-medium">{r.platform}</span>{' '}
                      <span className="text-muted-foreground">
                        · {CHANNEL_LABEL[r.channel] ?? r.channel} · {r.direction === 'inbound' ? 'reply' : 'sent'}
                        {r.campaign ? ` · ${r.campaign}` : ''}
                        {r.propertyId !== propertyId ? ` · parcel ${r.apn}` : ''}
                      </span>
                    </p>
                    {r.detail && <p className="truncate text-xs text-muted-foreground">{r.detail}</p>}
                  </div>
                  <time className="shrink-0 text-xs text-muted-foreground">{formatDate(r.occurredAt)}</time>
                </li>
              ))}
            </ul>
          </>
        )}
      </Panel>
    </div>
  );
}

// Status and owner changes, newest first. Nothing is overwritten, so every earlier value stays visible (migration 066).
function ChangeHistoryPanel({ propertyId }: { propertyId: string }) {
  const changes = useQuery({ queryKey: ['property-changes', propertyId], queryFn: () => getPropertyChanges(propertyId) });
  return (
    <Panel title="Change history">
      {changes.isPending && <p className="text-sm text-muted-foreground">Loading…</p>}
      {changes.isError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">The change history could not be loaded.</p>}
      {changes.data && changes.data.length === 0 && <p className="text-sm text-muted-foreground">No changes recorded yet.</p>}
      {changes.data && changes.data.length > 0 && (
        <ul className="divide-y divide-border text-sm">
          {changes.data.map((c, i) => (
            <li key={`${c.changedAt}-${c.field}-${i}`} className="py-2">
              <div className="flex flex-wrap justify-between gap-2">
                <span className="font-medium">{CHANGE_LABELS[c.field] ?? c.field}</span>
                <span className="text-muted-foreground">{formatDate(c.changedAt)}</span>
              </div>
              <p className="text-muted-foreground">
                {c.oldValue ?? 'none'} → {c.newValue ?? 'none'}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function ResponsesTab({ record }: { record: LandRecord }) {
  return (
    <Panel title="Responses">
      <Facts
        rows={[
          ['Replied', record.responded ? 'Yes' : 'No reply recorded'],
          ['Response classification', NOT_RECORDED],
          ['Reply text', NOT_RECORDED],
        ]}
      />
    </Panel>
  );
}

function FollowUpsTab({ record }: { record: LandRecord }) {
  return (
    <div className="space-y-6">
      <Panel title="Follow-ups">
        <Facts
          rows={[
            ['Status', <StatusChip key="s" status={record.status} />],
            ['What this means', followUpText[record.status]],
            ['Assigned to', record.assignedTo ?? 'Unassigned'],
          ]}
        />
      </Panel>
      <ScheduledFollowUp propertyId={record.id} />
    </div>
  );
}

// "Follow Up On": a date the team sets. The property shows on the dashboard on that day and after it, until it is marked done.
function ScheduledFollowUp({ propertyId }: { propertyId: string }) {
  const queryClient = useQueryClient();
  const current = useQuery({ queryKey: ['property-follow-up', propertyId], queryFn: () => getPropertyFollowUp(propertyId) });
  const suggestion = useQuery({
    queryKey: ['property-chat-suggestion', propertyId],
    queryFn: () => getChatDateSuggestion(propertyId),
    enabled: current.isSuccess && current.data === null,
  });
  const [date, setDate] = useState('');
  const [note, setNote] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const useSuggestion = async () => {
    if (!suggestion.data) return;
    setBusy(true);
    setMessage(null);
    const result = await setPropertyFollowUp(propertyId, suggestion.data.followUpOn, `From chat: "${suggestion.data.phrase}"`);
    setBusy(false);
    if (!result.ok) return setMessage(result.message);
    setMessage('Follow-up saved from the chat.');
    refreshSchedule();
  };

  const refreshSchedule = () => {
    for (const key of ['property-follow-up', 'follow-up-schedule-counts', 'follow-up-schedule-due', 'follow-up-schedule-upcoming']) {
      queryClient.invalidateQueries({ queryKey: [key] });
    }
  };

  const save = async () => {
    setBusy(true);
    setMessage(null);
    const result = await setPropertyFollowUp(propertyId, date, note);
    setBusy(false);
    if (!result.ok) return setMessage(result.message);
    setDate('');
    setNote('');
    setMessage('Follow-up saved.');
    refreshSchedule();
  };

  const markDone = async () => {
    setBusy(true);
    setMessage(null);
    const result = await clearPropertyFollowUp(propertyId);
    setBusy(false);
    if (!result.ok) return setMessage(result.message);
    setMessage('Follow-up marked done.');
    refreshSchedule();
  };

  return (
    <Panel title="Scheduled follow-up">
      {current.isPending ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : current.isError ? (
        <ErrorState message="The scheduled follow-up could not be loaded." onRetry={() => current.refetch()} />
      ) : current.data ? (
        <Facts
          rows={[
            ['Follow up on', formatScheduleDate(current.data.followUpOn)],
            ['Note', current.data.note ?? '—'],
          ]}
        />
      ) : (
        <p className="text-sm text-muted-foreground">Nothing scheduled.</p>
      )}

      {current.data === null && suggestion.data && (
        <div className="rounded-[10px] border border-brand/30 bg-brand-tint p-3 text-sm">
          <p>
            <span className="font-medium">
              {suggestion.data.status === 'overdue' ? 'Overdue from chat:' : 'Booked in chat:'}
            </span>{' '}
            {formatScheduleDate(suggestion.data.followUpOn)}
            <span className="text-muted-foreground"> · you wrote &ldquo;{suggestion.data.phrase}&rdquo; on {formatDate(suggestion.data.sentAt)}</span>
          </p>
          {suggestion.data.status === 'overdue' && (
            <p className="mt-1 text-muted-foreground">
              Our team has not replied since this date. Mark it done once the call or visit is confirmed.
            </p>
          )}
          {suggestion.data.sellerRepliedSince && (
            <p className="mt-1 font-medium text-amber-700 dark:text-amber-300">
              The seller has written since this date, and our team has not responded yet.
            </p>
          )}
          <button type="button" className="btn-secondary mt-2" disabled={busy} onClick={useSuggestion}>Track this date</button>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-[240px_1fr]">
        <label className="space-y-1 text-sm">
          <span className="font-medium">Follow up on</span>
          <DatePicker value={date} onChange={setDate} disabled={busy} />
        </label>
        <label className="space-y-1 text-sm">
          <span className="font-medium">Note (optional)</span>
          <input className="field w-full" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} disabled={busy} />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn-primary" disabled={busy || !date} onClick={save}>
          {current.data ? 'Change date' : 'Schedule'}
        </button>
        {current.data && (
          <button type="button" className="btn-secondary" disabled={busy} onClick={markDone}>
            Mark done
          </button>
        )}
        {message && <span role="status" className="text-sm text-muted-foreground">{message}</span>}
      </div>
    </Panel>
  );
}
