import { Download } from 'lucide-react';
import { useMemo, useState } from 'react';
import { CitySearch } from '@/components/import/CitySearch';
import { ImportHistory } from '@/components/import/ImportHistory';
import { ImportWizard } from '@/components/import/ImportWizard';
import { MarketingPlatformHistory } from '@/components/import/MarketingPlatformHistory';
import { UploadLog } from '@/components/import/UploadLog';
import { SmarterContactHistory } from '@/components/import/SmarterContactHistory';
import { SmarterContactLabelsImport } from '@/components/import/SmarterContactLabelsImport';
import { PageHeader } from '@/components/ui/PageHeader';
import { SearchableSelect } from '@/components/ui/SearchableSelect';
import { CardSkeleton, EmptyState, ErrorState } from '@/components/ui/States';
import { useCountyRecordsQuery, usePropertyFilterOptionsQuery, useSuppressedPhonesQuery } from '@/hooks/useNextCrestData';
import { getSuppressedPhones, getTexterFields } from '@/services/nextcrestData';
import { EXCLUSION_REASONS, planCampaignExport } from '@/lib/campaignExport';
import { freshExportPlan } from '@/lib/exportOptOuts';
import { texterFileName } from '@/lib/sellingZip';
import { countyCountsFor, sellingZipFor } from '@/lib/sellingZipLive';
import { TEXTER_HEADERS, texterPhones, texterRow, usablePhoneCount } from '@/lib/texterFile';
import { applyOwnerGate, parseOwnerCheckSummary, type OwnerCheckSummary } from '@/lib/ownerGate';
import { validateTexterExport } from '@/lib/texterValidation';
import { downloadCsv, toTexterCsv } from '@/lib/csv';
import { formatCount } from '@/lib/format';

type Tab = 'import' | 'city' | 'history' | 'export';

export function ImportExport() {
  const [tab, setTab] = useState<Tab>('import');

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumbs={[{ label: 'Command Center', to: '/dashboard' }, { label: 'Data Import' }]}
        title="Data Import"
        description="Bring purchased files in, and prepare SmarterContact files to send out."
      />

      <div role="tablist" aria-label="Import or export" className="flex gap-1 border-b border-border">
        {(
          [
            ['import', 'Import a file'],
            ['city', 'Search a city (Land Portal)'],
            ['history', 'Marketing history'],
            ['export', 'Export for SmarterContact'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            role="tab"
            type="button"
            aria-selected={tab === key}
            onClick={() => setTab(key)}
            className={`-mb-px border-b-2 px-4 py-2.5 text-sm font-medium ${
              tab === key ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'import' && (
        <div className="space-y-6">
          <ImportWizard />
          <ImportHistory />
          <UploadLog />
        </div>
      )}
      {tab === 'city' && <CitySearch />}
      {tab === 'history' && (
        <div className="space-y-6">
          <SmarterContactHistory />
          <SmarterContactLabelsImport />
          <MarketingPlatformHistory />
        </div>
      )}
      {tab === 'export' && <ExportBuilder />}
    </div>
  );
}

function ExportBuilder() {
  const [county, setCounty] = useState('');
  const [checkingOptOuts, setCheckingOptOuts] = useState(false);
  const [exportNote, setExportNote] = useState<string | null>(null);
  const [ownerSummary, setOwnerSummary] = useState<OwnerCheckSummary | null>(null);
  const [acres, setAcres] = useState('0.25');
  const [filePreview, setFilePreview] = useState<{ rows: string[][]; total: number } | null>(null);

  // The county list comes from the small place list; only the chosen county's properties are loaded.
  const placeOptions = usePropertyFilterOptionsQuery();
  const counties = useMemo(
    () => [...new Set((placeOptions.data?.places ?? []).map((p) => `${p.county}|${p.state}`))].sort(),
    [placeOptions.data],
  );
  const [countyName, countyState] = county ? county.split('|') : ['', ''];
  const countyQuery = useCountyRecordsQuery(countyState, countyName);
  const data = countyQuery.data;
  const isPending = !county ? false : countyQuery.isPending;
  const isError = countyQuery.isError;
  const refetch = countyQuery.refetch;
  const records = useMemo(() => data?.data ?? [], [data]);
  const scoped = records;
  const suppressed = useSuppressedPhonesQuery();
  const plan = useMemo(() => planCampaignExport(scoped, suppressed.data), [scoped, suppressed.data]);

  if (!county) {
    return (
      <div className="card p-5">
        <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          County
          <SearchableSelect
            ariaLabel="County"
            placeholder="Choose a county"
            value={county}
            onChange={(value) => { setCounty(value); setFilePreview(null); }}
            options={counties.map((c) => {
              const [name, state] = c.split('|');
              return { value: c, label: `${name}, ${state}` };
            })}
          />
        </label>
        <p className="mt-3 text-xs text-muted-foreground">Only the chosen county is loaded, so the export opens quickly.</p>
      </div>
    );
  }

  if (isPending) return <CardSkeleton rows={6} />;

  if (isError) {
    return <ErrorState message="Records could not be loaded for export." onRetry={() => refetch()} />;
  }

  if (records.length === 0) {
    return (
      <div className="card">
        <EmptyState title="Nothing to export yet" description="Import a dataset first, then prepare a SmarterContact file here." />
      </div>
    );
  }

  const scopeName = county ? county.split('|')[0] : 'All';
  const exportFile = async () => {
    setExportNote(null);
    const acresValue = Number(acres);
    if (!acres.trim() || !Number.isFinite(acresValue) || acresValue < 0) {
      setExportNote('Enter the acres as a number, for example 0.25. It is used in the file name.');
      return;
    }
    setCheckingOptOuts(true);
    try {
      setExportNote('Checking the stored opt-out list…');
      const loadedSuppressed = suppressed.data ?? (await getSuppressedPhones());
      const fresh = await freshExportPlan(scoped, loadedSuppressed);
      if (!fresh.ok) {
        setExportNote(fresh.message);
        return;
      }
      // Owner-change gate: every county must have been owner-checked, and held parcels are left out.
      if (!ownerSummary) {
        setExportNote('Load the owner check file (owner_check_summary.json) before exporting. Nothing was created.');
        return;
      }
      const gate = applyOwnerGate(fresh.plan.included, ownerSummary);
      if (gate.unchecked.length) {
        setExportNote(`Not owner-checked: ${gate.unchecked.map((k) => k.replace('|', ' ')).join('; ')}. Run the owner check for these counties first. Nothing was created.`);
        return;
      }
      const included = gate.kept;
      setExportNote('Preparing the file and looking up Selling Zip counts from Land Portal. This can take a few minutes for a large county.');
      const stamp = new Date().toISOString().slice(0, 10);
      const fields = await getTexterFields(included.map((record) => record.id));
      const counts = await countyCountsFor(included);
      const candidates = included.map((record) => {
        const phones = texterPhones(record, loadedSuppressed);
        const row = texterRow(record, fields.get(record.id), phones, sellingZipFor(record, counts.fipsByKey, counts.snapshot));
        return { id: record.id, apn: record.apn, row, usablePhones: usablePhoneCount(record, loadedSuppressed) };
      });
      const check = validateTexterExport([...TEXTER_HEADERS], candidates, county ? { county: scopeName, state: county.split('|')[1] } : undefined);
      setFilePreview(check.blocked ? null : { rows: candidates.slice(0, 8).map((c) => c.row), total: candidates.length });
      if (check.blocked) {
        setExportNote(`The file was not created: ${check.structureIssues.map((i) => i.message).join(' ')}`);
        return;
      }
      const rows = candidates.map((c) => c.row);
      const name = county
        ? texterFileName({ state: county.split('|')[1], county: scopeName, date: new Date(), acres: acresValue })
        : `SmarterContact_${scopeName}_${stamp}`;
      downloadCsv(`${name}.csv`, toTexterCsv([...TEXTER_HEADERS], rows));
      setExportNote(`Opt-out list checked at ${new Date(fresh.checkedAt).toLocaleTimeString()}. Owner check (${ownerSummary.generated.slice(0, 10)}): ${gate.held.length.toLocaleString('en-US')} parcels held back for owner change or review. ${check.totalRows.toLocaleString('en-US')} rows exported: ${check.validRows.toLocaleString('en-US')} ready, ${check.reviewRows.toLocaleString('en-US')} flagged for review (missing Selling Zip, name, phone, or extra phones). Scope check: all rows are in ${scopeName}.`);
    } catch (error) {
      setExportNote(`The file could not be prepared: ${error instanceof Error ? error.message : String(error)}. Try again.`);
    } finally {
      setCheckingOptOuts(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="card flex flex-wrap items-end gap-4 p-5">
        <label className="flex min-w-[240px] flex-1 flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          Scope
          <SearchableSelect
            ariaLabel="Scope"
            placeholder="All counties"
            value={county}
            onChange={(value) => { setCounty(value); setFilePreview(null); }}
            options={counties.map((c) => {
              const [name, state] = c.split('|');
              return { value: c, label: `${name}, ${state}` };
            })}
          />
        </label>
        <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          Acres (file name)
          <input
            className="field h-9 w-28"
            inputMode="decimal"
            value={acres}
            onChange={(e) => setAcres(e.target.value)}
            aria-label="Acres for the file name"
          />
        </label>
        {exportNote && (
          <p role="status" className="text-xs text-muted-foreground">
            {exportNote}
          </p>
        )}
        <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          Owner check file (owner_check_summary.json, from owner-check.mjs)
          <input
            type="file"
            accept="application/json,.json"
            onChange={async (event) => {
              const file = event.target.files?.[0];
              if (!file) return;
              try {
                setOwnerSummary(parseOwnerCheckSummary(JSON.parse(await file.text())));
                setExportNote(`Owner check loaded from ${file.name}.`);
              } catch (error) {
                setOwnerSummary(null);
                setExportNote(error instanceof Error ? error.message : 'The owner check file could not be read.');
              }
            }}
          />
        </label>
        <button type="button" className="btn-primary" onClick={exportFile} disabled={checkingOptOuts || suppressed.isPending || suppressed.isError || plan.included.length === 0}>
          <Download size={16} aria-hidden="true" /> Download {formatCount(plan.included.length)} records
        </button>
      </div>

      <section className="card space-y-4 p-5" aria-labelledby="export-summary">
        <h2 id="export-summary" className="text-base font-semibold">
          Export summary
        </h2>
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Total selected" value={formatCount(plan.total)} />
          <Stat label="Eligible" value={formatCount(plan.included.length)} tone="good" />
          {EXCLUSION_REASONS.map((reason) => (
            <Stat key={reason} label={reason} value={formatCount(plan.excluded[reason])} />
          ))}
        </dl>
        <p className="text-xs text-muted-foreground">
          Excluded records are never removed silently. Each one is counted here under the reason it was left out.
        </p>
      </section>

      <section className="card overflow-hidden" aria-labelledby="export-preview">
        <div className="border-b border-border p-4">
          <h2 id="export-preview" className="text-base font-semibold">
            Preview
          </h2>
          <p className="text-xs text-muted-foreground">
            {filePreview
              ? `Exact columns and rows in the file. First ${filePreview.rows.length} of ${formatCount(filePreview.total)} rows.`
              : `Click Download to build the file. The preview then shows the exact rows that go into it.`}
          </p>
        </div>
        {!filePreview ? (
          <div className="p-4">
            <EmptyState title="Not built yet" description="The preview is created with the file, so it always matches what is downloaded." />
          </div>
        ) : (
          <div className="overflow-x-auto p-4">
            <table className="w-full min-w-[640px] text-left text-xs">
              <caption className="sr-only">Texter file preview</caption>
              <thead>
                <tr className="border-b border-border text-muted-foreground">
                  {TEXTER_HEADERS.map((h) => (
                    <th key={h} scope="col" className="px-2 py-2 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filePreview.rows.map((row, r) => (
                  <tr key={r} className="border-b border-border last:border-0">
                    {row.map((value, i) => (
                      <td key={i} className="px-2 py-2">
                        {value === "" ? <span className="text-muted-foreground">—</span> : value}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'good' }) {
  return (
    <div className="rounded-md border border-border p-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={`mt-1 text-lg font-semibold tabular-nums ${tone === 'good' ? 'text-green-700 dark:text-green-300' : ''}`}>{value}</dd>
    </div>
  );
}
