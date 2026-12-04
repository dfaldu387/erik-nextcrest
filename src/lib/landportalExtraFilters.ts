// Every Land Portal filter beyond the ones Search & Buy shows in its main panel, driven by the API's own filter list
// (GET /v2/filter-data/filters). Each filter is drawn like Land Portal's own filter screen (Yes/No choices, Is / Is not,
// "include unknown", maximum or minimum percentages, slope conditions) and turned into a request object shaped like the
// API's example for that type. Every shape used here was checked against the live API (Dec 2026): boolean true and false,
// comparison is / is_not, include_nulls true and false, single-bound ranges, mls_condition, the listing toggles and
// words_in_name are all accepted. Pure functions, tested offline.

import { STATE_CODES } from './landportalFilters';

export interface FilterDefinition {
  key: string;
  label: string;
  type: string;
  /** The API's own group (Location, Characteristics, Owner, Sale Information, Open Lien Information, Assessor Information, MLS). */
  group?: string;
  /** 'dictionary' (fixed code -> label list), 'county' (values depend on the chosen counties), or absent (typed values). */
  values_source?: string;
  /** True when the filter accepts a list of values; otherwise exactly one value is sent. */
  multiple?: boolean;
  operators?: string[];
  example?: unknown;
}

/** Filters the main Search & Buy panel already handles, and map searches that need a drawing tool. */
export const MAIN_PANEL_KEYS = new Set([
  'fips', 'situscity', 'situszip5', 'vacant', 'vacantflag', 'landusecode', 'lotsizeacres', 'lotsizesqft',
  'apn', // used for the "already owned" exclusion
  'polygon', 'bbox', // need a map to draw on
]);

/**
 * The rest of Land Portal's filter form, in the order its own screen shows it (after State, County, City, ZIP, the
 * Vacant lots / Vacant structures / Residential boxes, Acres and Lot sqft). '@landUse' is the main panel's Land use field
 * and '@slope' the slope builder. Land Portal's LP Estimate Price, Land Cover, Water Wells and Parcel Shape are not in
 * the API, so they have no place here. "Improvement Value", "Total Assessed Value" and "Total Land Value" are the
 * assessor's values (assd...), the group Land Portal shows them in.
 */
export const LP_FORM_ORDER: { section: string | null; items: string[] }[] = [
  { section: 'MLS Filters', items: ['mls_for_sale', 'mls_sold'] },
  {
    section: null,
    items: [
      'out_of_county', 'out_of_state', 'city_limits', '@landUse', 'currentsalerecordingdate', '@slope',
      'buildability_total_perc', 'buildability_area', 'land_locked', 'road_frontage', 'wf_near_water_types',
      'fema_cover_percentage', 'wetlands_cover_percentage',
      'otherpropertiesowned', 'assdimprovementvalue', 'assdtotalvalue', 'assdlandvalue',
      'bedrooms', 'sumlivingareasqft', 'buildingarea', 'corporate_owned', 'words_in_name',
    ],
  },
];

/** Filters drawn in Land Portal's form order (so they are not repeated under More filters). */
export const LP_FORM_KEYS = new Set([
  ...LP_FORM_ORDER.flatMap((s) => s.items).filter((k) => !k.startsWith('@')),
  ...['percentage_of_land_with_flat_slope_0_05', 'sum_up_to_5', 'sum_up_to_10', 'sum_up_to_15'],
]);

/** Slope filters: "<percent> % of the property has slope under <threshold>", as Land Portal shows them. */
export const SLOPE_THRESHOLDS: { key: string; label: string }[] = [
  { key: 'percentage_of_land_with_flat_slope_0_05', label: '0.5%' },
  { key: 'sum_up_to_5', label: '5%' },
  { key: 'sum_up_to_10', label: '10%' },
  { key: 'sum_up_to_15', label: '15%' },
];
export const SLOPE_KEYS = new Set(SLOPE_THRESHOLDS.map((s) => s.key));

/** Ranges Land Portal shows with a single box: an upper limit only, or a lower limit only. */
export const MAX_ONLY_KEYS = new Set(['fema_cover_percentage', 'wetlands_cover_percentage']);
export const MIN_ONLY_KEYS = new Set(['buildability_total_perc', 'buildability_area']);

const DIRECTIONS = ['N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW'];
/** Filters with no value list in the API whose values are a known fixed set. */
export const STATIC_OPTIONS: Record<string, { code: string; label: string }[]> = {
  mailingstate: Object.entries(STATE_CODES).map(([name, code]) => ({ code, label: name })).sort((a, b) => a.label.localeCompare(b.label)),
  situsdirectionleft: DIRECTIONS.map((d) => ({ code: d, label: d })),
  situsdirectionright: DIRECTIONS.map((d) => ({ code: d, label: d })),
  mailingdirectionleft: DIRECTIONS.map((d) => ({ code: d, label: d })),
  mailingdirectionright: DIRECTIONS.map((d) => ({ code: d, label: d })),
};

// Groups in the order the panel shows them; the names are the API's own. A group the API adds later is shown after these.
const GROUP_ORDER = ['Location', 'Characteristics', 'Owner', 'Sale Information', 'Open Lien Information', 'Assessor Information', 'MLS'];
const GROUP_TITLE: Record<string, string> = {
  Characteristics: 'Land and buildings',
  'Open Lien Information': 'Mortgage (open lien)',
  'Assessor Information': 'Value and tax',
  MLS: 'MLS listings',
};

export function groupOf(def: FilterDefinition): string {
  return def.group?.trim() || 'Other';
}

export function groupTitle(group: string): string {
  return GROUP_TITLE[group] ?? group;
}

/**
 * True when the filter takes a list of values. The API's `multiple` flag is not always set where its own example sends a
 * list (e.g. wf_near_water_types), so either one counts.
 */
export function takesList(def: FilterDefinition): boolean {
  const example = def.example as { value?: unknown } | undefined;
  return def.multiple === true || Array.isArray(example?.value);
}

/** How a filter is edited on screen. */
export type FilterControl = 'boolean' | 'range' | 'date' | 'values' | 'text' | 'equals' | 'mls' | 'toggle' | 'words' | 'slope' | 'unsupported';

export function controlFor(def: FilterDefinition): FilterControl {
  if (SLOPE_KEYS.has(def.key)) return 'slope';
  switch (def.type) {
    case 'boolean': return 'boolean';
    case 'range': return 'range';
    case 'date': return 'date';
    case 'mls_condition': return 'mls';
    case 'active_listing_toggle':
    case 'listing_sold_toggle': return 'toggle';
    case 'equals': return 'equals';
    case 'polygon':
    case 'bbox': return 'unsupported';
    default:
      if (def.key === 'words_in_name' || def.operators?.includes('words_in_name')) return 'words';
      if (def.values_source === 'dictionary' || def.values_source === 'county' || STATIC_OPTIONS[def.key]) return 'values';
      return 'text'; // condition, text and select filters with no value list: typed values
  }
}

/**
 * The filters for the "More filters" panel, grouped in display order, leaving out the main-panel ones and (unless
 * includeFormKeys) the ones drawn in Land Portal's form order.
 */
export function groupFilters(defs: FilterDefinition[], includeFormKeys = false): { group: string; filters: FilterDefinition[] }[] {
  const groups = new Map<string, FilterDefinition[]>();
  for (const def of defs) {
    if (MAIN_PANEL_KEYS.has(def.key) || controlFor(def) === 'unsupported') continue;
    if (!includeFormKeys && LP_FORM_KEYS.has(def.key)) continue;
    const g = groupOf(def);
    const list = groups.get(g);
    if (list) list.push(def);
    else groups.set(g, [def]);
  }
  const rank = (g: string) => {
    const i = GROUP_ORDER.indexOf(g);
    return i === -1 ? GROUP_ORDER.length : i;
  };
  return [...groups.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([group, filters]) => ({ group, filters }));
}

/**
 * Land Portal's form order resolved against the API's list: each section with its filters (or the '@landUse' / '@slope'
 * placeholders). A key the API no longer offers is skipped.
 */
export function formSections(defs: FilterDefinition[]): { section: string | null; items: (FilterDefinition | '@landUse' | '@slope')[] }[] {
  const byKey = new Map(defs.map((d) => [d.key, d]));
  const hasSlope = defs.some((d) => SLOPE_KEYS.has(d.key));
  return LP_FORM_ORDER.map((s) => ({
    section: s.section,
    items: s.items.flatMap((k): (FilterDefinition | '@landUse' | '@slope')[] => {
      if (k === '@landUse') return ['@landUse'];
      if (k === '@slope') return hasSlope ? ['@slope'] : [];
      const d = byKey.get(k);
      return d ? [d] : [];
    }),
  }));
}

/** The value of one extra filter, as stored in the form and in saved filters. */
export type ExtraValue =
  | { kind: 'boolean'; choice: '' | 'yes' | 'no' }
  | { kind: 'range'; min: string; max: string; nulls: boolean }
  | { kind: 'date'; from: string; to: string; nulls: boolean }
  | { kind: 'values'; values: string[]; not: boolean }
  | { kind: 'text'; text: string; not: boolean }
  | { kind: 'mls'; status: string; days: string }
  | { kind: 'toggle'; mode: string; days: string }
  | { kind: 'words'; mode: string; words: string };

export type ExtraFilters = Record<string, ExtraValue>;

const num = (s: string): number | undefined => {
  const cleaned = s.replace(/[,$%\s]/g, '');
  if (cleaned === '') return undefined;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : undefined;
};
const list = (s: string) => s.split(',').map((v) => v.trim()).filter(Boolean);
const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

/** True when the value would add something to the search. */
export function isActive(value: ExtraValue | undefined): boolean {
  if (!value) return false;
  switch (value.kind) {
    case 'boolean': return value.choice === 'yes' || value.choice === 'no';
    case 'range': return num(value.min) !== undefined || num(value.max) !== undefined;
    case 'date': return isDay(value.from) || isDay(value.to);
    case 'values': return value.values.length > 0;
    case 'text': return value.text.trim() !== '';
    case 'mls': return value.status === 'active' || value.status === 'sold';
    case 'toggle': return value.mode === 'include' || value.mode === 'exclude';
    case 'words': return list(value.words).length > 0;
  }
}

/**
 * The API filter object for one value, shaped like the API's example for that filter type.
 * Returns null when the value is empty or invalid (nothing is sent for it).
 */
export function toRequest(def: FilterDefinition, value: ExtraValue | undefined): Record<string, unknown> | null {
  if (!value || !isActive(value)) return null;
  switch (value.kind) {
    case 'boolean':
      return { operator: 'boolean', value: value.choice === 'yes' };
    case 'range': {
      // Max-only / min-only filters ignore the other box even if a saved value has it.
      const min = MAX_ONLY_KEYS.has(def.key) ? undefined : num(value.min);
      const max = MIN_ONLY_KEYS.has(def.key) ? undefined : num(value.max);
      if (min === undefined && max === undefined) return null;
      if (min !== undefined && max !== undefined) {
        if (min > max) return null;
        return { operator: 'range', comparison: 'is_between', include_nulls: value.nulls, value: { min, max } };
      }
      // One bound: the API's own examples send min or max alone (e.g. slope filters: { min: 50 }).
      return { operator: 'range', include_nulls: value.nulls, value: min !== undefined ? { min } : { max } };
    }
    case 'date': {
      // The API documents dates only as is_between, so a missing end is filled with a wide bound.
      const min = isDay(value.from) ? value.from : '1900-01-01';
      const max = isDay(value.to) ? value.to : '2100-12-31';
      if (min > max) return null;
      return { operator: 'date', comparison: 'is_between', include_nulls: value.nulls, value: { min, max } };
    }
    case 'values':
      // A filter that takes one value gets exactly one.
      return { operator: 'condition', comparison: value.not ? 'is_not' : 'is', value: takesList(def) ? value.values : value.values[0] };
    case 'text': {
      if (def.type === 'equals') return { operator: 'equals', value: value.text.trim() };
      // Land Portal stores names and addresses in upper case.
      const many = takesList(def);
      const typed = many ? list(value.text) : [value.text.trim()];
      const values = /^(situs|mailing|owner|currentsaleseller)/.test(def.key) ? typed.map((v) => v.toUpperCase()) : typed;
      return { operator: 'condition', comparison: value.not ? 'is_not' : 'is', value: many ? values : values[0] };
    }
    case 'mls': {
      const days = num(value.days);
      return { operator: 'mls_condition', value: value.status, days: days !== undefined && days > 0 ? Math.round(days) : 0 };
    }
    case 'toggle': {
      const days = num(value.days);
      const out: Record<string, unknown> = { operator: def.type, value: value.mode };
      if (def.type === 'listing_sold_toggle' && days !== undefined && days > 0) out.days = Math.round(days);
      return out;
    }
    case 'words':
      return { operator: 'words_in_name', condition: value.mode === 'exclude' ? 'exclude' : 'include', value: list(value.words).map((w) => w.toUpperCase()) };
  }
}

/** All extra filters as entries for the search request (keyed by filter key). Unknown keys are ignored. */
export function extraFilterRequests(defs: FilterDefinition[], values: ExtraFilters): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  const byKey = new Map(defs.map((d) => [d.key, d]));
  for (const [key, value] of Object.entries(values)) {
    const def = byKey.get(key);
    if (!def || MAIN_PANEL_KEYS.has(key)) continue;
    const request = toRequest(def, value);
    if (request) out[key] = request;
  }
  return out;
}

/** The empty value for a filter's control. */
export function emptyValue(def: FilterDefinition): ExtraValue | null {
  switch (controlFor(def)) {
    case 'boolean': return { kind: 'boolean', choice: '' };
    case 'range':
    case 'slope': return { kind: 'range', min: '', max: '', nulls: false };
    case 'date': return { kind: 'date', from: '', to: '', nulls: false };
    case 'values': return { kind: 'values', values: [], not: false };
    case 'text':
    case 'equals': return { kind: 'text', text: '', not: false };
    case 'mls': return { kind: 'mls', status: '', days: '' };
    case 'toggle': return { kind: 'toggle', mode: '', days: '' };
    case 'words': return { kind: 'words', mode: 'include', words: '' };
    default: return null;
  }
}

/**
 * Reads saved extra filters back, dropping anything malformed, so an old or edited saved filter never breaks the page.
 * Saved filters from the first version ({ kind: 'boolean', on: true }) are read as "Yes".
 */
export function parseExtraFilters(raw: unknown): ExtraFilters {
  const out: ExtraFilters = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[a-z0-9_]{1,64}$/.test(key) || !v || typeof v !== 'object') continue;
    const o = v as Record<string, unknown>;
    switch (o.kind) {
      case 'boolean': {
        const choice = o.choice === 'yes' || o.choice === 'no' ? o.choice : o.on === true ? 'yes' : '';
        out[key] = { kind: 'boolean', choice };
        break;
      }
      case 'range': out[key] = { kind: 'range', min: s(o.min), max: s(o.max), nulls: o.nulls === true }; break;
      case 'date': out[key] = { kind: 'date', from: s(o.from), to: s(o.to), nulls: o.nulls === true }; break;
      case 'values': out[key] = { kind: 'values', values: Array.isArray(o.values) ? o.values.filter((x): x is string => typeof x === 'string') : [], not: o.not === true }; break;
      case 'text': out[key] = { kind: 'text', text: s(o.text), not: o.not === true }; break;
      case 'mls': out[key] = { kind: 'mls', status: s(o.status), days: s(o.days) }; break;
      case 'toggle': out[key] = { kind: 'toggle', mode: s(o.mode), days: s(o.days) }; break;
      case 'words': out[key] = { kind: 'words', mode: s(o.mode) || 'include', words: s(o.words) }; break;
    }
  }
  return out;
}

/** Short text describing an active value, for the summary chips. */
export function describe(def: FilterDefinition, value: ExtraValue): string {
  const unknown = (on: boolean) => (on ? ' (incl. unknown)' : '');
  switch (value.kind) {
    case 'boolean': return `${def.label}: ${value.choice === 'yes' ? 'Yes' : 'No'}`;
    case 'range':
      if (SLOPE_KEYS.has(def.key)) return `${value.min}% under ${SLOPE_THRESHOLDS.find((t) => t.key === def.key)?.label ?? ''} slope`;
      if (MAX_ONLY_KEYS.has(def.key)) return `${def.label}: at most ${value.max}`;
      if (MIN_ONLY_KEYS.has(def.key)) return `${def.label}: at least ${value.min}`;
      return `${def.label}: ${value.min || '…'} – ${value.max || '…'}${unknown(value.nulls)}`;
    case 'date': return `${def.label}: ${value.from || '…'} to ${value.to || '…'}${unknown(value.nulls)}`;
    case 'values': return `${def.label} ${value.not ? 'is not' : 'is'} ${value.values.length <= 2 ? value.values.join(', ') : `${value.values.length} values`}`;
    case 'text': return `${def.label} ${value.not ? 'is not' : 'is'} ${value.text}`;
    case 'mls': return `${def.label}: ${value.status}${num(value.days) ? `, last ${value.days} days` : ''}`;
    case 'toggle': return `${def.label}: ${value.mode}${num(value.days) ? `, last ${value.days} days` : ''}`;
    case 'words': return `${def.label}: ${value.mode} ${value.words}`;
  }
}
