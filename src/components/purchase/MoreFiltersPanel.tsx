import { useQuery } from '@tanstack/react-query';
import { ChevronDown, Plus, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FilterRow, fill, IsNot, MinMax } from '@/components/purchase/FilterRow';
import { DatePicker, type DatePreset } from '@/components/ui/DatePicker';
import { monthsFromToday } from '@/lib/datePresets';
import { getFilterValues } from '@/lib/landportal';
import { dictionaryValues, valuesFor } from '@/lib/landportalFilters';
import {
  describe,
  emptyValue,
  formSections,
  groupFilters,
  groupTitle,
  isActive,
  MAX_ONLY_KEYS,
  MIN_ONLY_KEYS,
  SLOPE_THRESHOLDS,
  STATIC_OPTIONS,
  takesList,
  type ExtraFilters,
  type ExtraValue,
  type FilterDefinition,
} from '@/lib/landportalExtraFilters';

interface PanelProps {
  defs: FilterDefinition[];
  value: ExtraFilters;
  onChange: (next: ExtraFilters) => void;
  /** Counties chosen in the main form; county-specific value lists (zoning, subdivision, ...) need them. */
  fips: string[];
}

// Applies changes to several filters at once (the slope builder moves a value from one threshold key to another).
// Half-filled values are kept so typing is not lost; blank ones are removed.
function applyChanges(value: ExtraFilters, changes: Record<string, ExtraValue | null>): ExtraFilters {
  const copy = { ...value };
  for (const [key, next] of Object.entries(changes)) {
    if (next && !isBlank(next)) copy[key] = next;
    else delete copy[key];
  }
  return copy;
}

function isBlank(v: ExtraValue): boolean {
  switch (v.kind) {
    case 'boolean': return v.choice === '';
    case 'range': return !v.min && !v.max;
    case 'date': return !v.from && !v.to;
    case 'values': return v.values.length === 0;
    case 'text': return !v.text;
    case 'mls': return !v.status && !v.days;
    case 'toggle': return !v.mode && !v.days;
    case 'words': return !v.words;
  }
}

/**
 * The part of Land Portal's filter form that follows Acres and Lot sqft, in the same order as its own screen
 * (MLS Filters, Out of county owner, ..., Words exclude/include). `landUse` is drawn where Land Portal shows Land use.
 */
export function FormOrderFields({ defs, value, onChange, fips, landUse }: PanelProps & { landUse: ReactNode }) {
  const sections = useMemo(() => formSections(defs), [defs]);
  const setMany = (changes: Record<string, ExtraValue | null>) => onChange(applyChanges(value, changes));
  const rows = (items: (typeof sections)[number]['items']) =>
    items.map((item) =>
      item === '@landUse' ? (
        <div key="landUse">{landUse}</div>
      ) : item === '@slope' ? (
        <SlopeBuilder key="slope" value={value} onApply={setMany} />
      ) : (
        <FilterField key={item.key} def={item} value={value[item.key] ?? emptyValue(item)} onChange={(next) => setMany({ [item.key]: next })} fips={fips} />
      ),
    );
  return (
    <>
      {sections.map((s, i) =>
        s.section ? (
          <fieldset key={s.section} className="my-3 rounded-[10px] border border-border px-4">
            <legend className="px-1 text-sm font-semibold">{s.section}</legend>
            <div className="divide-y divide-border">{rows(s.items)}</div>
          </fieldset>
        ) : (
          <div key={`s${i}`} className="divide-y divide-border">{rows(s.items)}</div>
        ),
      )}
    </>
  );
}

// Every other Land Portal filter (those not on Land Portal's main form), grouped as the API groups them.
export function MoreFiltersPanel({ defs, value, onChange, fips }: PanelProps) {
  const groups = useMemo(() => groupFilters(defs), [defs]);
  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();
  const byKey = useMemo(() => new Map(defs.map((d) => [d.key, d])), [defs]);
  const groupedKeys = useMemo(() => new Set(groups.flatMap((g) => g.filters.map((f) => f.key))), [groups]);
  const activeKeys = Object.keys(value).filter((k) => groupedKeys.has(k) && isActive(value[k]));
  const total = groups.reduce((n, g) => n + g.filters.length, 0);
  const setMany = (changes: Record<string, ExtraValue | null>) => onChange(applyChanges(value, changes));

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={`Search ${total} more filters (flood, mortgage, owner name…)`}
          aria-label="Search more filters"
          className={`${fill} max-w-md flex-1`}
        />
        {activeKeys.length > 0 && (
          <button type="button" className="text-xs font-medium text-primary hover:underline" onClick={() => setMany(Object.fromEntries(activeKeys.map((k) => [k, null])))}>
            Clear {activeKeys.length} more filter{activeKeys.length === 1 ? '' : 's'}
          </button>
        )}
      </div>

      {activeKeys.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {activeKeys.map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setMany({ [k]: null })}
              className="inline-flex items-center gap-1 rounded-full bg-accent px-2.5 py-1 text-xs font-medium text-accent-foreground hover:opacity-80"
              title="Remove this filter"
            >
              {describe(byKey.get(k) as FilterDefinition, value[k])} <X size={12} aria-hidden="true" />
            </button>
          ))}
        </div>
      )}

      {groups.map((g) => {
        const shown = g.filters.filter((f) => !term || `${f.label} ${f.key}`.toLowerCase().includes(term));
        if (shown.length === 0) return null;
        const activeHere = g.filters.filter((f) => isActive(value[f.key])).length;
        return (
          <details key={g.group} className="group rounded-[10px] border border-border" open={term !== '' || undefined}>
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-sm font-medium">
              <span className="flex items-center gap-2">
                {groupTitle(g.group)}
                <span className="text-xs font-normal text-muted-foreground">{g.filters.length} filters</span>
                {activeHere > 0 && <span className="rounded-full bg-primary px-2 py-0.5 text-[11px] text-primary-foreground">{activeHere} on</span>}
              </span>
              <ChevronDown size={16} aria-hidden="true" className="shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
            </summary>
            <div className="divide-y divide-border border-t border-border px-4">
              {shown.map((f) => (
                <FilterField key={f.key} def={f} value={value[f.key] ?? emptyValue(f)} onChange={(next) => setMany({ [f.key]: next })} fips={fips} />
              ))}
            </div>
          </details>
        );
      })}
    </div>
  );
}

// Quick choices for dates in the past (sale and mortgage dates).
const PAST_PRESETS = (): DatePreset[] => [
  { label: 'Today', value: monthsFromToday(0) },
  { label: '6 months ago', value: monthsFromToday(-6) },
  { label: '1 year ago', value: monthsFromToday(-12) },
  { label: '5 years ago', value: monthsFromToday(-60) },
  { label: '10 years ago', value: monthsFromToday(-120) },
];

function UnknownToggle({ on, onChange, label }: { on: boolean; onChange: (on: boolean) => void; label: string }) {
  return (
    <label className="inline-flex items-center gap-1.5" title="Also include properties where this value is not recorded">
      <input type="checkbox" className="h-3.5 w-3.5 accent-primary" checked={on} onChange={(e) => onChange(e.target.checked)} aria-label={`${label}: include unknown`} />
      Include unknown
    </label>
  );
}

function FilterField({ def, value, onChange, fips }: { def: FilterDefinition; value: ExtraValue | null; onChange: (v: ExtraValue | null) => void; fips: string[] }) {
  if (!value) return null;

  switch (value.kind) {
    case 'boolean':
      return (
        <FilterRow label={def.label}>
          <select className={fill} aria-label={def.label} value={value.choice} onChange={(e) => onChange({ ...value, choice: e.target.value as '' | 'yes' | 'no' })}>
            <option value="">Select value</option>
            <option value="yes">Yes</option>
            <option value="no">No</option>
          </select>
        </FilterRow>
      );
    case 'range': {
      if (MAX_ONLY_KEYS.has(def.key) || MIN_ONLY_KEYS.has(def.key)) {
        const isMax = MAX_ONLY_KEYS.has(def.key);
        const unit = /perc/.test(def.key) ? 'percentage' : 'acres';
        return (
          <FilterRow label={isMax ? `Maximum ${def.label.replace(/ Coverage/, ' coverage')}` : def.label}>
            <input
              className={fill}
              inputMode="decimal"
              placeholder={`${isMax ? 'Maximum' : 'Minimum'} ${unit}`}
              aria-label={def.label}
              value={isMax ? value.max : value.min}
              onChange={(e) => onChange(isMax ? { ...value, max: e.target.value, min: '' } : { ...value, min: e.target.value, max: '' })}
            />
          </FilterRow>
        );
      }
      return (
        <FilterRow label={def.label} note={<UnknownToggle on={value.nulls} onChange={(nulls) => onChange({ ...value, nulls })} label={def.label} />}>
          <MinMax label={def.label} min={value.min} max={value.max} onMin={(min) => onChange({ ...value, min })} onMax={(max) => onChange({ ...value, max })} />
        </FilterRow>
      );
    }
    case 'date':
      return (
        <FilterRow label={def.label} note={<UnknownToggle on={value.nulls} onChange={(nulls) => onChange({ ...value, nulls })} label={def.label} />}>
          <div className="flex items-center gap-2">
            <DatePicker
              fullWidth
              compact
              value={value.from}
              onChange={(from) => onChange({ ...value, from })}
              placeholder="From"
              ariaLabel={`${def.label} from`}
              presets={PAST_PRESETS()}
            />
            <span className="shrink-0 text-xs text-muted-foreground">to</span>
            <DatePicker
              fullWidth
              compact
              value={value.to}
              onChange={(to) => onChange({ ...value, to })}
              placeholder="To"
              ariaLabel={`${def.label} to`}
              presets={PAST_PRESETS()}
            />
          </div>
          {value.from && value.to && value.from > value.to && (
            <p role="alert" className="mt-1 text-xs text-red-700 dark:text-red-300">The "from" date is after the "to" date, so this filter is not used.</p>
          )}
        </FilterRow>
      );
    case 'values':
      return (
        <FilterRow label={def.label}>
          <div className="flex items-start gap-2">
            <IsNot not={value.not} onChange={(not) => onChange({ ...value, not })} label={def.label} />
            <div className="min-w-0 flex-1">
              <ValuesPicker def={def} value={value} onChange={onChange} fips={fips} />
            </div>
          </div>
        </FilterRow>
      );
    case 'text':
      return (
        <FilterRow label={def.label}>
          <div className="flex items-center gap-2">
            {def.type !== 'equals' && <IsNot not={value.not} onChange={(not) => onChange({ ...value, not })} label={def.label} />}
            <input
              className={fill}
              placeholder={def.type === 'equals' ? 'Exact value' : takesList(def) ? 'Values, separated by commas' : 'Enter value'}
              aria-label={def.label}
              value={value.text}
              onChange={(e) => onChange({ ...value, text: e.target.value })}
            />
          </div>
        </FilterRow>
      );
    case 'mls': {
      const sold = def.key === 'mls_sold';
      return (
        <FilterRow label={sold ? 'MLS Sold Listings' : 'MLS Active Listings (For Sale)'}>
          <div className="flex items-center gap-2">
            <select className={fill} aria-label={def.label} value={value.status} onChange={(e) => onChange({ ...value, status: e.target.value })}>
              <option value="">Select value</option>
              <option value={sold ? 'sold' : 'active'}>{sold ? 'Sold' : 'For sale'}</option>
            </select>
            <select className={fill} aria-label={`${def.label} period`} value={value.days} onChange={(e) => onChange({ ...value, days: e.target.value })}>
              <option value="">{sold ? 'All MLS sold listings' : 'Any time'}</option>
              {['30', '90', '180', '365', '730'].map((d) => (
                <option key={d} value={d}>Last {Number(d) >= 365 ? `${Number(d) / 365} year${d === '365' ? '' : 's'}` : `${d} days`}</option>
              ))}
            </select>
          </div>
        </FilterRow>
      );
    }
    case 'toggle':
      return (
        <FilterRow label={def.label}>
          <div className="flex items-center gap-2">
            <select className={fill} aria-label={def.label} value={value.mode} onChange={(e) => onChange({ ...value, mode: e.target.value })}>
              <option value="">Select value</option>
              <option value="include">Include</option>
              <option value="exclude">Exclude</option>
            </select>
            {def.type === 'listing_sold_toggle' && (
              <input className={`${fill} max-w-[8rem]`} inputMode="numeric" placeholder="Days" aria-label={`${def.label} within days`} value={value.days} onChange={(e) => onChange({ ...value, days: e.target.value })} />
            )}
          </div>
        </FilterRow>
      );
    case 'words':
      return (
        <FilterRow label="Words exclude / include" note="In the owner's name, e.g. LLC, TRUST">
          <div className="flex items-center gap-2">
            <select className="field h-9 w-28 shrink-0 text-sm" aria-label={`${def.label} mode`} value={value.mode} onChange={(e) => onChange({ ...value, mode: e.target.value })}>
              <option value="exclude">Exclude</option>
              <option value="include">Include</option>
            </select>
            <input className={fill} placeholder="Enter words, separated by commas" aria-label={def.label} value={value.words} onChange={(e) => onChange({ ...value, words: e.target.value })} />
          </div>
        </FilterRow>
      );
  }
}

// "<percent> % of property has slope under <threshold>", one line per condition, as Land Portal shows it.
// Each threshold is its own API filter (sum_up_to_5, ...), so a threshold can be used once. A line only becomes a filter
// once it has a threshold; until then its percent is kept here.
function SlopeBuilder({ value, onApply }: { value: ExtraFilters; onApply: (changes: Record<string, ExtraValue | null>) => void }) {
  const used = SLOPE_THRESHOLDS.filter((t) => value[t.key]);
  const [pending, setPending] = useState<{ id: number; percent: string }[]>(() => (used.length === 0 ? [{ id: 0, percent: '' }] : []));
  const free = SLOPE_THRESHOLDS.filter((t) => !value[t.key]);
  const slope = (percent: string): ExtraValue => ({ kind: 'range', min: percent, max: '', nulls: false });

  const line = (key: string, percent: string, onPercent: (p: string) => void, onKey: (k: string) => void, onRemove: () => void, id: string) => (
    <div key={id} className="flex items-center gap-2">
      <div className="relative w-28 shrink-0">
        <input className={`${fill} pr-7`} inputMode="decimal" placeholder="Percent" aria-label="Percent of property" value={percent} onChange={(e) => onPercent(e.target.value)} />
        <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">%</span>
      </div>
      <span className="shrink-0 text-xs text-muted-foreground">of property has slope under</span>
      <select className={fill} aria-label="Slope threshold" value={key} onChange={(e) => onKey(e.target.value)}>
        <option value="">Select</option>
        {SLOPE_THRESHOLDS.filter((t) => t.key === key || !value[t.key]).map((t) => (
          <option key={t.key} value={t.key}>{t.label}</option>
        ))}
      </select>
      <button type="button" aria-label="Remove slope condition" className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground" onClick={onRemove}>
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );

  return (
    <FilterRow label="Property Slope">
      <div className="space-y-2">
        {used.map((t) => {
          const v = value[t.key];
          const percent = v?.kind === 'range' ? v.min : '';
          return line(
            t.key,
            percent,
            (p) => onApply({ [t.key]: p ? slope(p) : null }),
            (k) => onApply(k ? { [t.key]: null, [k]: slope(percent) } : { [t.key]: null }),
            () => onApply({ [t.key]: null }),
            t.key,
          );
        })}
        {pending.map((p) =>
          line(
            '',
            p.percent,
            (percent) => setPending((rows) => rows.map((r) => (r.id === p.id ? { ...r, percent } : r))),
            (k) => {
              if (!k) return;
              onApply({ [k]: slope(p.percent) });
              setPending((rows) => rows.filter((r) => r.id !== p.id));
            },
            () => setPending((rows) => rows.filter((r) => r.id !== p.id)),
            `new-${p.id}`,
          ),
        )}
        {free.length > pending.length && (
          <button
            type="button"
            className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            onClick={() => setPending((rows) => [...rows, { id: Date.now(), percent: '' }])}
          >
            <Plus size={12} aria-hidden="true" /> Add new condition
          </button>
        )}
      </div>
    </FilterRow>
  );
}

// A value list: a fixed list (mailing state, directions), or loaded from Land Portal only when it is opened.
// County-specific lists are read for each chosen county.
function ValuesPicker({ def, value, onChange, fips }: { def: FilterDefinition; value: Extract<ExtraValue, { kind: 'values' }>; onChange: (v: ExtraValue) => void; fips: string[] }) {
  const fixed = STATIC_OPTIONS[def.key];
  const [open, setOpen] = useState(!!fixed);
  const [find, setFind] = useState('');
  const perCounty = def.values_source === 'county';
  const many = takesList(def);
  const fipsKey = [...fips].sort().join('|');
  const options = useQuery({
    queryKey: ['landportal-filter-values', def.key, perCounty ? fipsKey : ''],
    enabled: !fixed && open && (!perCounty || fips.length > 0),
    staleTime: 60 * 60_000,
    retry: false,
    queryFn: async () => {
      if (!perCounty) return dictionaryValues((await getFilterValues(def.key)).data, def.key);
      const lists: string[][] = [];
      for (const code of fips) lists.push(valuesFor((await getFilterValues(def.key, code)).data, def.key));
      return [...new Set(lists.flat())].sort().map((v) => ({ code: v, label: v }));
    },
  });

  if (perCounty && fips.length === 0) {
    return <select className={fill} disabled aria-label={def.label}><option>Choose a county first</option></select>;
  }
  if (!open) {
    return (
      <button type="button" className={`${fill} flex items-center justify-between text-left`} onClick={() => setOpen(true)} aria-label={`${def.label}: load values`}>
        <span className="truncate text-muted-foreground">{value.values.length > 0 ? value.values.join(', ') : 'Select values'}</span>
        <ChevronDown size={14} aria-hidden="true" className="shrink-0" />
      </button>
    );
  }
  if (!fixed && options.isPending) return <select className={fill} disabled aria-label={def.label}><option>Loading values…</option></select>;
  if (!fixed && options.isError) return <p className="py-2 text-xs text-red-700 dark:text-red-300">Land Portal did not return the values for this filter.</p>;
  const opts = fixed ?? options.data ?? [];
  const name = (o: { code: string; label: string }) => (o.label === o.code ? o.code : `${o.label} (${o.code})`);

  if (!many) {
    return (
      <select className={fill} aria-label={def.label} value={value.values[0] ?? ''} onChange={(e) => onChange({ ...value, values: e.target.value ? [e.target.value] : [] })}>
        <option value="">Select value</option>
        {opts.map((o) => (
          <option key={o.code} value={o.code}>{name(o)}</option>
        ))}
      </select>
    );
  }
  const shown = opts.filter((o) => !find || `${o.code} ${o.label}`.toLowerCase().includes(find.toLowerCase()));
  return (
    <div className="space-y-1.5 rounded-md border border-border p-2">
      <input className={fill} placeholder="Search values" aria-label={`Search ${def.label}`} value={find} onChange={(e) => setFind(e.target.value)} />
      <div className="max-h-40 space-y-1 overflow-y-auto px-1">
        {shown.map((o) => (
          <label key={o.code} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4 accent-primary"
              checked={value.values.includes(o.code)}
              onChange={() => onChange({ ...value, values: value.values.includes(o.code) ? value.values.filter((v) => v !== o.code) : [...value.values, o.code] })}
            />
            {name(o)}
          </label>
        ))}
        {shown.length === 0 && <p className="text-xs text-muted-foreground">No values.</p>}
      </div>
    </div>
  );
}

/**
 * "More filters" as a popup, as on Land Portal. Changes are made on a draft and only reach the search form on Apply;
 * Cancel, Esc or a click outside leaves the form as it was.
 */
export function MoreFiltersDialog({ defs, value, onApply, onClose, fips }: Omit<PanelProps, 'onChange'> & { onApply: (next: ExtraFilters) => void; onClose: () => void }) {
  const [draft, setDraft] = useState<ExtraFilters>(value);
  const groupedKeys = useMemo(() => new Set(groupFilters(defs).flatMap((g) => g.filters.map((f) => f.key))), [defs]);
  const activeCount = Object.keys(draft).filter((k) => groupedKeys.has(k) && isActive(draft[k])).length;
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Esc closes an open date picker or list inside the popup first; only a second Esc closes the popup.
      const nestedOpen = dialogRef.current?.querySelector('[role="dialog"], [role="listbox"]');
      if (event.key === 'Escape' && !event.defaultPrevented && !nestedOpen) onClose();
    };
    document.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="more-filters-title" className="card flex max-h-[90vh] w-full max-w-3xl flex-col shadow-xl">
        <div className="flex items-start justify-between gap-3 border-b border-border px-6 py-4">
          <div>
            <h2 id="more-filters-title" className="text-lg font-semibold">More filters</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">Owner occupied, mailing address, sale, mortgage, market values, buildings, MLS price and more</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-full p-1 hover:bg-accent">
            <X size={18} aria-hidden />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4">
          <MoreFiltersPanel defs={defs} value={draft} onChange={setDraft} fips={fips} />
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-border px-6 py-3">
          <span className="text-sm font-medium text-primary" aria-live="polite">
            {activeCount} filter{activeCount === 1 ? '' : 's'} selected
          </span>
          <div className="flex items-center gap-2">
            <button type="button" className="btn-secondary h-10 px-5" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary h-10 px-5"
              onClick={() => {
                onApply(draft);
                onClose();
              }}
            >
              Apply filters
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
