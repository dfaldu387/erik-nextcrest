import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, Download, Search, ShieldCheck, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { CommitPanel } from '@/components/import/CommitPanel';
import { SavedFiltersMenu } from '@/components/purchase/SavedFiltersBar';
import { PageHeader } from '@/components/ui/PageHeader';
import { SearchableSelect } from '@/components/ui/SearchableSelect';
import { EmptyState, ErrorState } from '@/components/ui/States';
import { useAuth } from '@/lib/auth';
import { parseCsv } from '@/lib/csv';
import { buildOwnedIndex } from '@/lib/duplicates';
import { formatCount } from '@/lib/format';
import { BuyPreviewCard } from '@/components/purchase/BuyPreviewCard';
import { autoMap } from '@/lib/autoMap';
import { createExport, filterProperties, getFilterList, getFilterValues, getExportStatus, LandPortalError } from '@/lib/landportal';
import { extraFilterRequests, isActive, LP_FORM_KEYS, type FilterDefinition } from '@/lib/landportalExtraFilters';
import { FormOrderFields, MoreFiltersDialog } from '@/components/purchase/MoreFiltersPanel';
import { FilterRow, fill, IsNot, MinMax } from '@/components/purchase/FilterRow';
import type { LandPortalExportStatus } from '@/lib/landportal';
import { exportRequestKey } from '@/lib/exportKey';
import { isMappingComplete } from '@/lib/importMapping';
import { ownedSearchResults } from '@/lib/ownedParcels';
import { reviewBatch, summarizeBatch } from '@/lib/importReview';
import type { BatchFile, ReviewRow } from '@/lib/importReview';
import { buildSearchFilters, countiesFromFips, landUseFromFlat, residentialLandUseCodes, STATE_CODES, valuesFor, vacancySources, withOwnedExclusion } from '@/lib/landportalFilters';
import {
  criteriaToForm,
  EMPTY_FORM,
  formToCriteria,
  formToPanel,
  type FilterForm,
} from '@/lib/savedFilters';
import {
  exportRequest,
  ownedKeysFrom,
  ownedRecordsFrom,
  splitByOwned,
  toSearchResults,
  type SearchResult,
} from '@/lib/purchaseFlow';
import {
  claimExportSubmission,
  deleteSavedFilter,
  finishExportSubmission,
  getOwnedParcels,
  listSavedFilters,
  saveFilter,
  type SavedFilterRecord,
} from '@/services/nextcrestData';

// The county field shows this many county chips; more are counted ("+12 more") and listed in the picker.
const MAX_COUNTY_CHIPS = 8;
const TERMINAL: LandPortalExportStatus['status'][] = ['completed', 'failed', 'stopped'];

interface Place {
  fips: string;
  state: string; // two-letter code, as stored in our records
  stateName: string;
  county: string;
}

interface SearchOutcome {
  fresh: SearchResult[];
  // Results our own check found to be owned. Land Portal already leaves out the APNs we sent, so this is the double check.
  owned: SearchResult[];
  ownedKeys: Set<string>;
  // All matches in Land Portal, counting the owned parcels it left out.
  total: number;
  // Owned parcels Land Portal left out of the search because their APNs were sent with "is_not".
  ownedExcluded: number;
  // True when a county had more matches than can be listed here (see MAX_FILTER_ROWS).
  truncated: boolean;
  // Searches Land Portal says remain for today, from the last response.
  requestsLeft: number | null;
  // Rows Land Portal returned more than once (same property ID); each parcel is listed and bought once.
  duplicates: number;
  // Filters Land Portal did not apply to this search, with its reason (e.g. MLS filters without MLS access).
  rejectedFilters: { label: string; reason: string }[];
  countyNames: Record<string, string>;
}

// Filter panel, saved filter sets, and results for Land Portal. Matches are checked against the parcels
// already in our records, and only new parcels can be exported.
export function SearchAndBuy() {
  const queryClient = useQueryClient();
  const auth = useAuth();
  const userId = auth.status === 'signed-in' ? auth.session.user.id : null;

  const lpValues = useQuery({
    queryKey: ['landportal-filter-values'],
    queryFn: async () => {
      const [fips, landUse, vacancy] = await Promise.all([
        getFilterValues('fips'),
        getFilterValues('landusecode'),
        getFilterValues('vacantflag'),
      ]);
      return { fips: countiesFromFips(fips.data.fips), landUse: landUseFromFlat(landUse.data.landusecode), vacancy: vacancySources(vacancy.data) };
    },
    staleTime: 60 * 60_000,
  });

  // Every filter Land Portal offers (GET /filter-data/filters, no quota). The "More filters" panel is built from it, so
  // filters Land Portal adds later appear without a code change.
  const filterDefs = useQuery({
    queryKey: ['landportal-filter-list'],
    queryFn: async () => (await getFilterList()).data as FilterDefinition[],
    staleTime: 24 * 60 * 60_000,
    retry: 1,
  });
  const [moreOpen, setMoreOpen] = useState(false);

  // What the Residential box and the Vacant structures box send: Land Portal's residential land-use codes (1000-1999)
  // and every vacancy source, both read from Land Portal's own value lists.
  const residentialCodes = useMemo(
    () => residentialLandUseCodes((lpValues.data?.landUse ?? []).flatMap((g) => g.codes.map((c) => c.code))),
    [lpValues.data],
  );
  const formContext = useMemo(
    () => ({ residentialCodes, allVacancyCodes: (lpValues.data?.vacancy ?? []).map((v) => v.code) }),
    [residentialCodes, lpValues.data],
  );

  const places = useMemo<Place[]>(() => {
    const out: Place[] = [];
    for (const [stateName, counties] of Object.entries(lpValues.data?.fips ?? {})) {
      const code = STATE_CODES[stateName];
      if (!code) continue;
      for (const [fips, county] of Object.entries(counties)) out.push({ fips, state: code, stateName, county });
    }
    return out;
  }, [lpValues.data]);
  const placeByFips = useMemo(() => new Map(places.map((p) => [p.fips, p])), [places]);
  const stateNames = useMemo(() => [...new Set(places.map((p) => p.stateName))].sort(), [places]);

  const [form, setForm] = useState<FilterForm>(EMPTY_FORM);
  const [countyFilter, setCountyFilter] = useState('');
  // The county picker opens from the County field, which shows the chosen counties.
  const [countyOpen, setCountyOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // Filters switched on under "More filters" (the ones not in Land Portal's main form order).
  const moreActive = Object.entries(form.extra).filter(([k, v]) => !LP_FORM_KEYS.has(k) && isActive(v)).length;
  // Every filter that narrows the search, for the footer's "N applied filters" (the state alone narrows nothing).
  const appliedCount =
    [
      form.fips.length > 0,
      form.cities.length > 0,
      form.zips.length > 0,
      form.vacantLots,
      form.vacantStructures,
      form.residential,
      form.landUseCodes.length > 0,
      form.acresMin.trim() !== '' || form.acresMax.trim() !== '',
      form.sqftMin.trim() !== '' || form.sqftMax.trim() !== '',
    ].filter(Boolean).length + Object.values(form.extra).filter((v) => isActive(v)).length;

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [taskId, setTaskId] = useState<string | null>(null);
  const [tokensLeft, setTokensLeft] = useState<number | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  // Buying needs two clicks: review, then an explicit "Yes, buy".
  const [confirmBuy, setConfirmBuy] = useState(false);

  // Saved filters
  const saved = useQuery({ queryKey: ['saved-filters'], queryFn: listSavedFilters });
  const [saveMessage, setSaveMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [loadedName, setLoadedName] = useState<string | null>(null);

  const saveMutation = useMutation({
    mutationFn: (name: string) => saveFilter(name, formToCriteria(form)),
    onSuccess: (_data, name) => {
      setSaveMessage({ tone: 'ok', text: `Saved “${name.trim()}”.` });
      setLoadedName(name.trim());
      void queryClient.invalidateQueries({ queryKey: ['saved-filters'] });
    },
    onError: (error) => setSaveMessage({ tone: 'error', text: error instanceof Error ? error.message : 'The filter could not be saved.' }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteSavedFilter(id),
    onSuccess: () => {
      setSaveMessage({ tone: 'ok', text: 'Filter deleted.' });
      void queryClient.invalidateQueries({ queryKey: ['saved-filters'] });
    },
    onError: (error) => setSaveMessage({ tone: 'error', text: error instanceof Error ? error.message : 'The filter could not be deleted.' }),
  });

  const loadFilter = (record: SavedFilterRecord) => {
    setForm(criteriaToForm(record.criteria));
    setLoadedName(record.name);
    setSaveMessage({ tone: 'ok', text: `Loaded “${record.name}”.` });
    setFormError(null);
  };

  // Cities and ZIP codes that exist in the selected counties. Land Portal returns them per county.
  const placeKey = [...form.fips].sort().join('|');
  const placeValues = useQuery({
    queryKey: ['landportal-place-values', placeKey],
    enabled: form.fips.length > 0,
    staleTime: 30 * 60_000,
    queryFn: async () => {
      const perCounty = await Promise.all(
        form.fips.map(async (fips) => {
          const [cities, zips] = await Promise.all([getFilterValues('situscity', fips), getFilterValues('situszip5', fips)]);
          return { cities: valuesFor(cities.data, 'situscity'), zips: valuesFor(zips.data, 'situszip5') };
        }),
      );
      return {
        cities: [...new Set(perCounty.flatMap((p) => p.cities))].sort(),
        zips: [...new Set(perCounty.flatMap((p) => p.zips))].sort(),
      };
    },
  });

  const countiesInState = useMemo(
    () => places.filter((p) => p.stateName === form.stateName && p.county.toLowerCase().includes(countyFilter.trim().toLowerCase())),
    [places, form.stateName, countyFilter],
  );

  const search = useMutation<SearchOutcome, Error, FilterForm>({
    mutationFn: async (input) => {
      const panel = formToPanel(input, formContext);

      const chosen = panel.fips.map((f) => placeByFips.get(f)).filter((p): p is Place => !!p);
      const unique = [...new Map(chosen.map((p) => [`${p.state}|${p.county}`, p])).values()];
      const parcelSets = await Promise.all(unique.map((p) => getOwnedParcels(p.state, p.county)));
      const ownedKeys = ownedKeysFrom(parcelSets.flat());
      const ownedApnsByPlace = new Map(unique.map((p, i) => [`${p.state}|${p.county}`, parcelSets[i].map((x) => x.apn)]));

      // One search per county, so the owned APNs sent with "is_not" only exclude that county's parcels. The same APN can
      // exist in another county. Filtered searches do not use export tokens.
      const rows: Array<Record<string, unknown>> = [];
      let matches = 0;
      let ownedExcluded = 0;
      let truncated = false;
      let requestsLeft: number | null = null;
      // Filters Land Portal did not apply (e.g. MLS filters without MLS access), reported in meta.rejected_filters.
      const rejected = new Map<string, string>();
      // The "More filters" choices, as request objects shaped like Land Portal's own examples.
      const extra = extraFilterRequests(filterDefs.data ?? [], input.extra);
      // One search per county (so owned APNs excluded with "is_not" only apply to their county); with no county chosen,
      // one search of the drawn area.
      const places: (string | null)[] = panel.fips.length > 0 ? panel.fips : [null];
      for (const fips of places) {
        const place = fips ? placeByFips.get(fips) : undefined;
        const base = { ...buildSearchFilters({ ...panel, fips: fips ? [fips] : [] }), ...extra };
        const { filters, excluded } = withOwnedExclusion(base, place ? (ownedApnsByPlace.get(`${place.state}|${place.county}`) ?? []) : []);
        const result = await withRetry(() => filterProperties({ filters }));
        rows.push(...result.data.properties);
        matches += result.data.count;
        if (result.data.count > result.data.properties.length) truncated = true;
        if (typeof result.meta.requests_left === 'number') requestsLeft = result.meta.requests_left;
        for (const r of result.meta.rejected_filters ?? []) rejected.set(r.key, r.reason);
        if (excluded > 0) {
          // The count without the exclusion, so the screen can say how many owned parcels were left out.
          const all = await withRetry(() => filterProperties({ filters: base, countOnly: true }));
          ownedExcluded += Math.max(0, all.data.count - result.data.count);
          matches += Math.max(0, all.data.count - result.data.count);
          if (typeof all.meta.requests_left === 'number') requestsLeft = all.meta.requests_left;
        }
      }
      const results = toSearchResults(rows);
      // The same parcel returned more than once by Land Portal (it is listed and bought once).
      const duplicates = rows.length - results.length;

      const split = splitByOwned(results, ownedKeys, (fips) => {
        const p = placeByFips.get(fips);
        return p ? { state: p.state, county: p.county } : null;
      });
      // Second, authoritative check in the master database across every data source: parcel key (case and separators
      // ignored) and Land Portal property ID. Anything it finds is moved to "already owned".
      const ownedInDb = await ownedSearchResults(
        split.fresh.map((r) => {
          const p = placeByFips.get(r.fips);
          return { propertyId: r.propertyId, state: p?.state ?? '', county: p?.county ?? '', apn: r.apn };
        }),
      );
      const fresh = split.fresh.filter((r) => !ownedInDb.has(r.propertyId));
      const owned = [...split.owned, ...split.fresh.filter((r) => ownedInDb.has(r.propertyId))];
      const countyNames = Object.fromEntries(results.map((r) => [r.fips, placeByFips.get(r.fips)?.county ?? r.fips]));
      const labelOf = new Map((filterDefs.data ?? []).map((d) => [d.key, d.label]));
      const rejectedFilters = [...rejected.entries()].map(([key, reason]) => ({ label: labelOf.get(key) ?? key, reason }));
      return { fresh, owned, ownedKeys, total: matches, ownedExcluded, truncated, requestsLeft, countyNames, duplicates, rejectedFilters };
    },
    onSuccess: (outcome) => {
      setConfirmBuy(false);
      setSelected(new Set(outcome.fresh.map((r) => r.propertyId)));
      setTaskId(null);
      setExportError(null);
    },
  });

  const outcome = search.data;

  const submit = () => {
    // Keep only cities and ZIP codes that exist in the selected counties.
    const valid = placeValues.data;
    const scoped: FilterForm = valid
      ? { ...form, cities: form.cities.filter((c) => valid.cities.includes(c)), zips: form.zips.filter((z) => valid.zips.includes(z)) }
      : form;
    try {
      buildSearchFilters(formToPanel(scoped, formContext));
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Check the search.');
      return;
    }
    setFormError(null);
    search.mutate(scoped);
  };

  const toggleIn = (list: string[], value: string) => (list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);
  const set = <K extends keyof FilterForm>(key: K, value: FilterForm[K]) => setForm((f) => ({ ...f, [key]: value }));

  const toggleSelected = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const chosen = useMemo(() => (outcome ? outcome.fresh.filter((r) => selected.has(r.propertyId)) : []), [outcome, selected]);

  const startExport = useMutation({
    mutationFn: async () => {
      const req = exportRequest(chosen);
      // Reserve the selection first: the same properties are never bought twice, even from two tabs or users.
      const requestKey = await exportRequestKey(req.propertyid);
      const claim = await claimExportSubmission(requestKey, req.propertyid.length);
      if (!claim.claimed) {
        if (claim.task_id) return { taskId: claim.task_id, tokensLeft: null as number | null, resumed: true };
        throw new Error('This selection is already being submitted. Wait a minute, then check the exports list.');
      }
      try {
        // The same key for the same selection: Land Portal does not charge a retried submission again.
        const res = await createExport(req.fips, req.propertyid, `nc-export-${requestKey}`.replace(/[^A-Za-z0-9:_\-.]/g, ''));
        await finishExportSubmission(claim.id, res.data.task_id);
        return { taskId: res.data.task_id, tokensLeft: res.data.export_tokens_left as number | null, resumed: false };
      } catch (error) {
        // No answer at all (status 0): the purchase may have gone through, so the reservation stays until it times out.
        if (!(error instanceof LandPortalError && error.status === 0)) {
          await finishExportSubmission(claim.id, null, error instanceof Error ? error.message : 'failed').catch(() => undefined);
        }
        throw error;
      }
    },
    onSuccess: (res) => {
      setTaskId(res.taskId);
      if (res.tokensLeft !== null) setTokensLeft(res.tokensLeft);
      setExportError(res.resumed ? 'This selection was already submitted. Showing that export.' : null);
    },
    onError: (error) => setExportError(error instanceof Error ? error.message : 'The export could not be started.'),
  });

  const status = useQuery({
    queryKey: ['landportal-export', taskId],
    queryFn: async () => (await getExportStatus(taskId as string)).data,
    enabled: taskId !== null,
    refetchInterval: (query) => {
      const data = query.state.data as LandPortalExportStatus | undefined;
      return data && TERMINAL.includes(data.status) ? false : 5000;
    },
  });

  const exportDone = status.data?.status === 'completed' && !!status.data.file_url;

  const download = useQuery({
    queryKey: ['landportal-export-file', taskId],
    queryFn: async () => {
      const response = await fetch(status.data?.file_url as string);
      if (!response.ok) throw new Error(`The export file could not be downloaded (HTTP ${response.status}).`);
      return response.text();
    },
    enabled: exportDone,
    retry: false,
  });

  const batch = useMemo<{ files: BatchFile[]; reviewed: ReviewRow[]; mappingOk: boolean } | null>(() => {
    if (!download.data || !outcome) return null;
    const table = parseCsv(download.data);
    if (table.length < 2) return { files: [], reviewed: [], mappingOk: false };
    const mapping = autoMap(table[0], table.slice(1)).mapping;
    const files: BatchFile[] = [{ name: `landportal-export-${taskId}.csv`, table, mapping }];
    const owned = buildOwnedIndex(ownedRecordsFrom([...outcome.ownedKeys].map(parseKey)));
    return { files, reviewed: reviewBatch(files, owned), mappingOk: isMappingComplete(mapping) };
  }, [download.data, outcome, taskId]);

  const isRunning = taskId !== null && !(status.data && TERMINAL.includes(status.data.status));

  // Land use sits in Land Portal's order between City Limits and Last Sale Date (see FormOrderFields).
  const landUseRow = (
    <LandUseField
      groups={lpValues.data?.landUse ?? []}
      selected={form.landUseCodes}
      not={form.landUseNot}
      onChange={(codes) => set('landUseCodes', codes)}
      onNotChange={(not) => set('landUseNot', not)}
    />
  );
  const selectedCounties = form.fips.length;
  const countiesOfState = places.filter((p) => p.stateName === form.stateName);
  const allCountiesPicked = countiesOfState.length > 1 && countiesOfState.every((p) => form.fips.includes(p.fips));

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumbs={[{ label: 'Command Center', to: '/dashboard' }, { label: 'Search & Buy' }]}
        title="Search & Buy"
        description="Filter Land Portal, see which matches you already own, and export only the new parcels. The export goes through the same review and save steps as an import."
      />

      {lpValues.isError && (
        <ErrorState message="Land Portal's county list could not be loaded. Try again in a moment." onRetry={() => lpValues.refetch()} />
      )}

      <section aria-labelledby="filter-heading" className="card">
        <div className="p-5 pb-0">
        <h2 id="filter-heading" className="text-base font-semibold">Filtered search</h2>
        {/* As on Land Portal: the extra filters and the saved filters open from the top of the panel. */}
        <div className="mt-3 grid max-w-3xl grid-cols-2 gap-3">
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={moreOpen}
            disabled={!filterDefs.data}
            onClick={() => setMoreOpen(true)}
            className="btn-secondary h-10 justify-center px-3 font-medium text-primary"
          >
            More filters{moreActive > 0 ? ` (${moreActive})` : ''}
          </button>
          <SavedFiltersMenu
            records={saved.data ?? []}
            loading={saved.isPending}
            error={saved.isError ? 'Saved filters could not be loaded.' : null}
            userId={userId}
            loadedName={loadedName}
            saving={saveMutation.isPending}
            deleting={deleteMutation.isPending}
            message={saveMessage}
            onLoad={loadFilter}
            onSave={(name) => saveMutation.mutate(name)}
            onDelete={(record) => deleteMutation.mutate(record.id)}
          />
        </div>

        {/* One column, label left and control right on every row, like Land Portal's filter panel. */}
        <div className="mt-3 max-w-3xl">
          <div className="divide-y divide-border">
            <FilterRow label="State">
              <SearchableSelect
                ariaLabel="State"
                value={form.stateName}
                onChange={(v) => {
                  setForm((f) => ({ ...f, stateName: v, fips: [], cities: [], zips: [] }));
                  setCountyFilter('');
                }}
                options={stateNames}
                placeholder="Choose a state"
                disabled={!lpValues.data}
              />
            </FilterRow>

            <FilterRow label="County" note={form.stateName && selectedCounties > 0 ? `${selectedCounties} selected` : undefined}>
              {!form.stateName ? (
                <select className={fill} disabled aria-label="County"><option>Choose a state first</option></select>
              ) : (
                <div className="space-y-2">
                  {/* The field shows the chosen counties; clicking it opens the county picker (as on Land Portal). */}
                  <div
                    role="button"
                    tabIndex={0}
                    aria-expanded={countyOpen}
                    aria-label={`Counties: ${selectedCounties} selected. Open the county picker`}
                    onClick={() => setCountyOpen((o) => !o)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setCountyOpen((o) => !o);
                      }
                    }}
                    className="field flex h-auto min-h-9 w-full cursor-pointer items-center gap-2 py-1.5 text-sm"
                  >
                    <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
                      {form.fips.length === 0 && <span className="text-muted-foreground">Select counties</span>}
                      {allCountiesPicked ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-accent px-2 py-0.5 text-xs text-accent-foreground">
                          All {selectedCounties} counties
                          <button
                            type="button"
                            aria-label="Remove all counties"
                            className="rounded-full hover:opacity-70"
                            onClick={(e) => {
                              e.stopPropagation();
                              set('fips', []);
                            }}
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        </span>
                      ) : (
                        <>
                          {/* A few chips keep the field one or two lines high; the rest are counted, and the picker lists them all. */}
                          {form.fips.slice(0, MAX_COUNTY_CHIPS).map((f) => (
                            <span key={f} className="inline-flex items-center gap-1 rounded-full bg-accent px-2 py-0.5 text-xs text-accent-foreground">
                              {placeByFips.get(f)?.county ?? f}
                              <button
                                type="button"
                                aria-label={`Remove ${placeByFips.get(f)?.county ?? f}`}
                                className="rounded-full hover:opacity-70"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  set('fips', form.fips.filter((x) => x !== f));
                                }}
                              >
                                <X size={12} aria-hidden="true" />
                              </button>
                            </span>
                          ))}
                          {form.fips.length > MAX_COUNTY_CHIPS && (
                            <span className="inline-flex items-center rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">
                              +{form.fips.length - MAX_COUNTY_CHIPS} more
                            </span>
                          )}
                        </>
                      )}
                    </div>
                    <ChevronDown size={14} aria-hidden="true" className={`shrink-0 text-muted-foreground transition-transform ${countyOpen ? 'rotate-180' : ''}`} />
                  </div>

                  {countyOpen && (
                    <div className="space-y-2 rounded-md border border-border p-3">
                      <div className="flex items-center gap-3">
                        <input
                          type="search"
                          value={countyFilter}
                          onChange={(e) => setCountyFilter(e.target.value)}
                          placeholder="Search county"
                          aria-label="Search counties"
                          className={fill}
                          autoFocus
                        />
                        <button
                          type="button"
                          className="shrink-0 text-xs font-medium text-primary hover:underline"
                          onClick={() => set('fips', [...new Set([...form.fips, ...countiesInState.map((p) => p.fips)])])}
                        >
                          Select all{countyFilter.trim() ? ' shown' : ''}
                        </button>
                        <button type="button" className="shrink-0 text-xs font-medium text-muted-foreground hover:underline disabled:opacity-50" onClick={() => set('fips', [])} disabled={form.fips.length === 0}>
                          Clear all
                        </button>
                      </div>
                      <div className="grid max-h-56 grid-cols-2 gap-x-4 gap-y-1.5 overflow-y-auto sm:grid-cols-3" role="group" aria-label="Counties">
                        {countiesInState.map((p) => (
                          <label key={p.fips} className="flex min-w-0 items-center gap-2 text-sm">
                            <input type="checkbox" checked={form.fips.includes(p.fips)} onChange={() => set('fips', toggleIn(form.fips, p.fips))} className="h-4 w-4 shrink-0 accent-primary" />
                            <span className="truncate">{p.county}</span>
                          </label>
                        ))}
                        {countiesInState.length === 0 && <p className="col-span-full text-xs text-muted-foreground">No county matches.</p>}
                      </div>
                      <div className="flex justify-end border-t border-border pt-2">
                        <button type="button" className="btn-primary h-8 px-4 text-sm" onClick={() => { setCountyOpen(false); setCountyFilter(''); }}>
                          Done
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </FilterRow>

            <FilterRow label="Parcel Address City">
              <div className="flex items-start gap-2">
                <IsNot not={form.citiesNot} onChange={(not) => set('citiesNot', not)} label="Parcel address city" disabled={form.fips.length === 0} />
                <ValuePicker
                  label="Parcel address city"
                  options={placeValues.data?.cities ?? []}
                  selected={form.cities}
                  onChange={(v) => set('cities', v)}
                  disabled={form.fips.length === 0}
                  loading={placeValues.isFetching}
                  emptyText="Choose a county first"
                />
              </div>
            </FilterRow>

            <FilterRow label="Parcel Address ZIP Code">
              <div className="flex items-start gap-2">
                <IsNot not={form.zipsNot} onChange={(not) => set('zipsNot', not)} label="Parcel address ZIP code" disabled={form.fips.length === 0} />
                <ValuePicker
                  label="Parcel address ZIP code"
                  options={placeValues.data?.zips ?? []}
                  selected={form.zips}
                  onChange={(v) => set('zips', v)}
                  disabled={form.fips.length === 0}
                  loading={placeValues.isFetching}
                  emptyText="Choose a county first"
                />
              </div>
            </FilterRow>
          </div>

          <fieldset className="my-3 space-y-3 rounded-[10px] border border-border p-4">
            <legend className="sr-only">Property type</legend>
            <label className="flex items-start gap-3 text-sm">
              <input type="checkbox" checked={form.vacantLots} onChange={(e) => set('vacantLots', e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-primary" />
              <span>
                <span className="font-medium">Vacant Lots</span>
                <span className="block text-xs text-muted-foreground">Properties with no structures identified by AI</span>
              </span>
            </label>
            <label className="flex items-start gap-3 text-sm">
              <input
                type="checkbox"
                checked={form.vacantStructures}
                onChange={(e) => setForm((f) => ({ ...f, vacantStructures: e.target.checked, vacantSources: e.target.checked ? f.vacantSources : [] }))}
                className="mt-0.5 h-4 w-4 shrink-0 accent-primary"
              />
              <span>
                <span className="font-medium">Vacant Structures</span>
                <span className="block text-xs text-muted-foreground">Identifies if the property is vacant</span>
              </span>
            </label>
            {form.vacantStructures && (lpValues.data?.vacancy ?? []).length > 0 && (
              <div className="ml-7 space-y-1.5">
                <p className="text-xs text-muted-foreground">Every source is used. To use only some, tick them:</p>
                <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                  {(lpValues.data?.vacancy ?? []).map((v) => (
                    <label key={v.code} className="flex items-center gap-2 text-xs">
                      <input type="checkbox" checked={form.vacantSources.includes(v.code)} onChange={() => set('vacantSources', toggleIn(form.vacantSources, v.code))} className="h-4 w-4 accent-primary" />
                      {v.label}
                    </label>
                  ))}
                </div>
              </div>
            )}
            <label className="flex items-start gap-3 text-sm">
              <input type="checkbox" checked={form.residential} onChange={(e) => set('residential', e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-primary" />
              <span>
                <span className="font-medium">Residential Properties</span>
                <span className="block text-xs text-muted-foreground">Properties with residential Standardized Land Use codes</span>
              </span>
            </label>
          </fieldset>

          <div className="divide-y divide-border">
            <FilterRow label="Acres">
              <MinMax label="Acres" min={form.acresMin} max={form.acresMax} onMin={(v) => set('acresMin', v)} onMax={(v) => set('acresMax', v)} />
            </FilterRow>
            <FilterRow label="Lot sqft">
              <MinMax label="Lot sqft" min={form.sqftMin} max={form.sqftMax} onMin={(v) => set('sqftMin', v)} onMax={(v) => set('sqftMax', v)} />
            </FilterRow>
          </div>

          {filterDefs.isPending && <p className="py-3 text-xs text-muted-foreground">Loading Land Portal's filters…</p>}
          {filterDefs.isError && (
            <p className="py-3 text-xs text-red-700 dark:text-red-300">
              Land Portal did not return its filter list, so only the filters above are available right now.{' '}
              <button type="button" className="text-primary hover:underline" onClick={() => filterDefs.refetch()}>Try again</button>
            </p>
          )}
          {filterDefs.data ? (
            <FormOrderFields defs={filterDefs.data} value={form.extra} onChange={(next) => set('extra', next)} fips={form.fips} landUse={landUseRow} />
          ) : (
            <div className="divide-y divide-border">{landUseRow}</div>
          )}

          {moreOpen && filterDefs.data && (
            <MoreFiltersDialog
              defs={filterDefs.data}
              value={form.extra}
              onApply={(next) => set('extra', next)}
              onClose={() => setMoreOpen(false)}
              fips={form.fips}
            />
          )}

          <p className="mt-4 text-xs text-muted-foreground">
            Not in Land Portal's API, so not offered here: LP Estimate Price, Land Cover, Water Wells, Parcel Shape and map area search.
          </p>

          {formError && <p role="alert" className="mt-3 text-sm text-red-700 dark:text-red-300">{formError}</p>}
          {search.isError && <p role="alert" className="mt-3 text-sm text-red-700 dark:text-red-300">{search.error.message}</p>}
        </div>
        </div>

        {/* Footer like Land Portal's: how many filters are applied, Clear all, and the search button. It stays in view while
            the form scrolls. */}
        <div className="sticky -bottom-4 z-10 mt-5 flex items-center justify-between gap-3 rounded-b-card border-t border-border bg-card px-5 py-3 shadow-[0_-6px_16px_-8px_rgba(0,0,0,0.35)] md:-bottom-10">
          <span className="text-sm font-medium text-primary" aria-live="polite">
            {appliedCount} applied filter{appliedCount === 1 ? '' : 's'}
          </span>
          <div className="flex items-center gap-2">
            <button type="button" className="btn-secondary h-10 px-5" onClick={() => { setForm(EMPTY_FORM); setFormError(null); setLoadedName(null); }} disabled={appliedCount === 0}>
              Clear all
            </button>
            <button type="button" className="btn-primary h-10 px-5" onClick={submit} disabled={search.isPending || !lpValues.data}>
              <Search size={15} aria-hidden="true" /> {search.isPending ? 'Searching…' : 'Search Land Portal'}
            </button>
          </div>
        </div>
      </section>

      {!outcome && !search.isPending && (
        <div className="card">
          <EmptyState title="Set your filters and search" description="Results show which matches you already own, so only new parcels are exported." />
        </div>
      )}

      {outcome && (
        <>
          {outcome.total === 0 && (
            <div className="card">
              <EmptyState
                title="No parcels match these filters"
                description="Land Portal returned no parcels for this search. Try removing a vacancy source or a land-use code, or widen the acre or lot-size range."
              />
            </div>
          )}
          <section aria-label="Search summary" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            <Stat label="Matches in Land Portal" value={formatCount(outcome.total)} />
            <Stat label="Already in your database" value={formatCount(outcome.ownedExcluded + outcome.owned.length)} />
            <Stat label="Duplicates in results" value={formatCount(outcome.duplicates)} />
            <Stat label="New (not in your database)" value={formatCount(outcome.fresh.length)} />
            <Stat label="Selected to buy" value={formatCount(chosen.length)} />
          </section>
          <p className="text-xs text-muted-foreground">
            "Already in your database" is checked against every property you have, from any source, by state, county and APN and by Land Portal property ID. Those parcels are never offered for purchase.
          </p>
          {outcome.rejectedFilters.length > 0 && (
            <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
              Land Portal did not apply {outcome.rejectedFilters.length === 1 ? 'this filter' : 'these filters'}, so the results ignore {outcome.rejectedFilters.length === 1 ? 'it' : 'them'}:{' '}
              {outcome.rejectedFilters.map((r) => `${r.label} (${r.reason})`).join('; ')}.
            </p>
          )}
          {outcome.truncated && (
            <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
              Land Portal has more matches than can be listed here, so some new parcels are not shown. Each county lists at most 5,000 parcels per search. Narrow the search (more filters, a ZIP code or fewer counties) and search again.
            </p>
          )}
          {outcome.requestsLeft !== null && (
            <p className="text-xs text-muted-foreground">
              Land Portal searches left today: {formatCount(outcome.requestsLeft)}. Searches do not use export tokens.
            </p>
          )}

          <BuyPreviewCard
            matches={outcome.total}
            alreadyOwned={outcome.ownedExcluded + outcome.owned.length}
            newCount={outcome.fresh.length}
            truncated={outcome.truncated}
            tokensLeft={tokensLeft}
          />

          <div className="card overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
              <div>
                <p className="text-sm font-semibold">New parcels · {formatCount(chosen.length)} selected</p>
                <p className="text-xs text-muted-foreground">Exporting uses one Land Portal export token per selected parcel.</p>
              </div>
              <div className="flex items-center gap-2">
                <button type="button" className="btn-secondary h-8" onClick={() => setSelected(new Set(outcome.fresh.map((r) => r.propertyId)))}>Select all</button>
                <button type="button" className="btn-secondary h-8" onClick={() => setSelected(new Set())}>Clear</button>
              </div>
            </div>
            {outcome.fresh.length === 0 ? (
              <div className="p-4"><EmptyState tone="success" title="Nothing new" description="Every match in this search is already in your records." /></div>
            ) : (
              <div className="max-h-96 overflow-auto">
                <table className="w-full min-w-[720px] text-left text-sm">
                  <caption className="sr-only">New parcels from Land Portal</caption>
                  <thead className="sticky top-0 bg-card text-xs uppercase tracking-wide text-muted-foreground">
                    <tr>
                      <th scope="col" className="w-12 px-4 py-2"><span className="sr-only">Select</span></th>
                      <th scope="col" className="px-4 py-2 font-semibold">APN</th>
                      <th scope="col" className="px-4 py-2 font-semibold">County</th>
                      <th scope="col" className="px-4 py-2 font-semibold">Owner</th>
                      <th scope="col" className="px-4 py-2 font-semibold">Address</th>
                      <th scope="col" className="px-4 py-2 text-right font-semibold">Acres</th>
                    </tr>
                  </thead>
                  <tbody>
                    {outcome.fresh.map((r) => (
                      <tr key={r.propertyId} className="border-t border-border hover:bg-muted/60">
                        <td className="px-4 py-2">
                          <input type="checkbox" checked={selected.has(r.propertyId)} onChange={() => toggleSelected(r.propertyId)} aria-label={`Select APN ${r.apn}`} className="h-4 w-4 accent-primary" />
                        </td>
                        <td className="px-4 py-2 font-mono text-xs">{r.apn || '—'}</td>
                        <td className="px-4 py-2">{outcome.countyNames[r.fips] ?? r.fips}</td>
                        <td className="px-4 py-2">{r.owner || '—'}</td>
                        <td className="px-4 py-2 text-muted-foreground">{r.address || '—'}</td>
                        <td className="px-4 py-2 text-right tabular-nums">{r.acres === null ? '—' : r.acres}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <section aria-labelledby="export-heading" className="card space-y-3 p-5">
            <div className="flex items-center gap-2">
              <ShieldCheck size={16} className="text-brand" aria-hidden="true" />
              <h2 id="export-heading" className="text-sm font-semibold">Export the selected parcels</h2>
            </div>
            <p className="text-sm text-muted-foreground">
              This spends {formatCount(chosen.length)} Land Portal export token{chosen.length === 1 ? '' : 's'}
              {tokensLeft !== null && <> · {formatCount(tokensLeft)} left after the last export</>}.
            </p>
            {!confirmBuy ? (
              <button type="button" className="btn-primary h-9" disabled={chosen.length === 0 || startExport.isPending || isRunning} onClick={() => setConfirmBuy(true)}>
                <Download size={15} aria-hidden="true" /> Review purchase of {formatCount(chosen.length)} parcel{chosen.length === 1 ? '' : 's'}
              </button>
            ) : (
              <div role="alertdialog" aria-labelledby="confirm-buy" className="space-y-3 rounded-[10px] border border-amber-300 bg-amber-50 p-4 text-sm dark:border-amber-700 dark:bg-amber-950">
                <p id="confirm-buy" className="font-medium text-amber-900 dark:text-amber-100">
                  Buy {formatCount(chosen.length)} new parcel{chosen.length === 1 ? '' : 's'} from Land Portal? This spends {formatCount(chosen.length)} export token{chosen.length === 1 ? '' : 's'} and cannot be undone.
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn-primary h-9"
                    disabled={chosen.length === 0 || startExport.isPending || isRunning}
                    onClick={() => {
                      setConfirmBuy(false);
                      startExport.mutate();
                    }}
                  >
                    Yes, buy {formatCount(chosen.length)}
                  </button>
                  <button type="button" className="btn-secondary h-9" onClick={() => setConfirmBuy(false)}>Cancel</button>
                </div>
              </div>
            )}
            {exportError && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{exportError}</p>}
            {taskId !== null && (
              <p className="text-sm" aria-live="polite">
                Export #{taskId}: {status.data?.status ?? 'queued'}
                {status.data?.rows !== undefined && <> · {formatCount(status.data.rows)} rows</>}
                {status.data?.status === 'failed' && status.data.error_message && <> · {status.data.error_message}</>}
              </p>
            )}
            {status.isError && <p role="alert" className="text-sm text-red-700 dark:text-red-300">The export status could not be read.</p>}
            {download.isError && (
              <p role="alert" className="text-sm text-red-700 dark:text-red-300">
                {download.error instanceof Error ? download.error.message : 'The export file could not be downloaded.'} The file can still be downloaded from Land Portal and imported on the Data Import page.
              </p>
            )}
          </section>

          {batch && batch.files.length > 0 && (
            <>
              {!batch.mappingOk && (
                <p role="alert" className="text-sm text-amber-800 dark:text-amber-300">
                  Some columns in the export could not be matched automatically. Check the file on the Data Import page before saving.
                </p>
              )}
              <CommitPanel files={batch.files} reviewed={batch.reviewed} summary={summarizeBatch(batch.reviewed)} filename={batch.files[0].name} />
            </>
          )}
        </>
      )}
    </div>
  );
}

// Land Portal occasionally fails a request without a reason. One retry clears most of these.
// The Land Portal client already retries rate limits and timeouts with a delay, so a second blind attempt is only for other failures.
async function withRetry<T>(fn: () => Promise<T>, attempts = 2): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

// Owned keys are stored as "STATE|county|APN". Turns one back into a parcel for the review step.
function parseKey(key: string): { apn: string; state: string; county: string } {
  const [state, county, apn] = key.split('|');
  return { apn: apn ?? '', state: (state ?? '').toUpperCase(), county: county ?? '' };
}

// A searchable list of checkboxes that opens under its box; the chosen values show as chips below. Control only: the
// label is the FilterRow's.
function ValuePicker({
  label,
  options,
  selected,
  onChange,
  disabled,
  loading,
  emptyText,
}: {
  label: string;
  options: string[];
  selected: string[];
  onChange: (values: string[]) => void;
  disabled: boolean;
  loading: boolean;
  emptyText: string;
}) {
  const [query, setQuery] = useState('');
  const shown = options.filter((o) => o.toLowerCase().includes(query.trim().toLowerCase()));
  const toggle = (value: string) => onChange(selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value]);
  const summary = disabled ? emptyText : loading && options.length === 0 ? 'Loading…' : selected.length > 0 ? `${selected.length} selected` : 'Select values';

  return (
    <div className="min-w-0 flex-1 space-y-1.5">
      <details className="relative">
        <summary aria-disabled={disabled} className={`${fill} flex cursor-pointer list-none items-center justify-between gap-2 ${disabled ? 'pointer-events-none opacity-60' : ''}`}>
          <span className={`truncate ${selected.length > 0 ? '' : 'text-muted-foreground'}`}>{summary}</span>
          <ChevronDown size={14} aria-hidden="true" className="shrink-0" />
        </summary>
        <div className="absolute z-20 mt-1 w-full rounded-[10px] border border-border bg-card p-2 shadow-shell">
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search" aria-label={`Search ${label.toLowerCase()}`} className={`${fill} mb-2`} />
          <div className="mb-2 flex items-center justify-between px-1 text-xs">
            <button type="button" className="font-medium text-primary hover:underline" onClick={() => onChange([...new Set([...selected, ...shown])])} disabled={shown.length === 0}>
              Select all{query.trim() ? ' shown' : ''}
            </button>
            <button type="button" className="font-medium text-muted-foreground hover:underline" onClick={() => onChange([])} disabled={selected.length === 0}>
              Clear
            </button>
          </div>
          <ul className="max-h-56 overflow-y-auto px-1" role="group" aria-label={label}>
            {shown.map((o) => (
              <li key={o}>
                <label className="flex items-center gap-2 py-1 text-sm">
                  <input type="checkbox" checked={selected.includes(o)} onChange={() => toggle(o)} className="h-4 w-4 accent-primary" />
                  {o}
                </label>
              </li>
            ))}
          </ul>
          {shown.length === 0 && <p className="px-1 py-2 text-xs text-muted-foreground">No matches.</p>}
        </div>
      </details>
      {selected.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {selected.map((v) => (
            <button key={v} type="button" onClick={() => toggle(v)} aria-label={`Remove ${v}`} className="rounded-full bg-accent px-2 py-0.5 text-[11px] text-accent-foreground">
              {v} ×
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// Land use, with Is / Is not and a searchable list of Land Portal's standardized land-use codes.
function LandUseField({
  groups,
  selected,
  not,
  onChange,
  onNotChange,
}: {
  groups: { category: string; codes: { code: string; label: string }[] }[];
  selected: string[];
  not: boolean;
  onChange: (codes: string[]) => void;
  onNotChange: (not: boolean) => void;
}) {
  const [find, setFind] = useState('');
  const term = find.trim().toLowerCase();
  const codes = groups.flatMap((g) => g.codes);
  const shown = codes.filter((c) => !term || `${c.code} ${c.label}`.toLowerCase().includes(term));
  const toggle = (code: string) => onChange(selected.includes(code) ? selected.filter((c) => c !== code) : [...selected, code]);
  return (
    <FilterRow label="Land Use">
      <div className="flex items-start gap-2">
        <IsNot not={not} onChange={onNotChange} label="Land use" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <details className="relative">
            <summary className={`${fill} flex cursor-pointer list-none items-center justify-between gap-2`}>
              <span className={`truncate ${selected.length > 0 ? '' : 'text-muted-foreground'}`}>{selected.length > 0 ? `${selected.length} selected` : 'Select values'}</span>
              <ChevronDown size={14} aria-hidden="true" className="shrink-0" />
            </summary>
            <div className="absolute z-20 mt-1 w-full rounded-[10px] border border-border bg-card p-2 shadow-shell">
              <input type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder="Search land-use codes" aria-label="Search land-use codes" className={`${fill} mb-2`} />
              <ul className="max-h-60 overflow-y-auto px-1" role="group" aria-label="Land-use codes">
                {shown.map((c) => (
                  <li key={c.code}>
                    <label className="flex items-center gap-2 py-1 text-sm">
                      <input type="checkbox" checked={selected.includes(c.code)} onChange={() => toggle(c.code)} className="h-4 w-4 shrink-0 accent-primary" />
                      <span className="w-10 shrink-0 font-mono text-[11px] text-muted-foreground">{c.code}</span>
                      <span className="min-w-0">{c.label}</span>
                    </label>
                  </li>
                ))}
              </ul>
              {shown.length === 0 && <p className="px-1 py-2 text-xs text-muted-foreground">No matches.</p>}
            </div>
          </details>
          {selected.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {selected.map((code) => (
                <button key={code} type="button" onClick={() => toggle(code)} aria-label={`Remove ${code}`} className="rounded-full bg-accent px-2 py-0.5 text-[11px] text-accent-foreground">
                  {codes.find((c) => c.code === code)?.label ?? code} ×
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </FilterRow>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="card p-5">
      <div className="text-sm font-medium text-muted-foreground">{label}</div>
      <div className="mt-1 text-3xl font-semibold tabular-nums">{value}</div>
    </div>
  );
}
