// Turns the filter panel's choices into a Land Portal filter request. Pure functions, so they can be tested offline.
import { polygonFilter, type LngLat } from './mapArea';
// Filter keys and value shapes come from the Land Portal API: /filter-data/filters-list and /filter-data/filter-values.

export const STATE_CODES: Record<string, string> = {
  Alabama: 'AL', Alaska: 'AK', Arizona: 'AZ', Arkansas: 'AR', California: 'CA', Colorado: 'CO', Connecticut: 'CT',
  Delaware: 'DE', 'District of Columbia': 'DC', Florida: 'FL', Georgia: 'GA', Hawaii: 'HI', Idaho: 'ID', Illinois: 'IL',
  Indiana: 'IN', Iowa: 'IA', Kansas: 'KS', Kentucky: 'KY', Louisiana: 'LA', Maine: 'ME', Maryland: 'MD',
  Massachusetts: 'MA', Michigan: 'MI', Minnesota: 'MN', Mississippi: 'MS', Missouri: 'MO', Montana: 'MT', Nebraska: 'NE',
  Nevada: 'NV', 'New Hampshire': 'NH', 'New Jersey': 'NJ', 'New Mexico': 'NM', 'New York': 'NY', 'North Carolina': 'NC',
  'North Dakota': 'ND', Ohio: 'OH', Oklahoma: 'OK', Oregon: 'OR', Pennsylvania: 'PA', 'Rhode Island': 'RI',
  'South Carolina': 'SC', 'South Dakota': 'SD', Tennessee: 'TN', Texas: 'TX', Utah: 'UT', Vermont: 'VT', Virginia: 'VA',
  Washington: 'WA', 'West Virginia': 'WV', Wisconsin: 'WI', Wyoming: 'WY',
};

export interface Range {
  min?: number;
  max?: number;
}

export interface PanelFilters {
  fips: string[];
  cities: string[];
  zips: string[];
  vacantLots: boolean;
  vacantSources: string[];
  landUseCodes: string[];
  acres: Range;
  lotSqft: Range;
  /** Owner-occupancy codes from /filter-data/filters/owneroccupied/values (a dictionary filter, like vacantflag). */
  ownerOccupied?: string[];
  /** "Is not" instead of "Is" for the city, ZIP and land-use lists (comparison is_not, checked against the live API). */
  citiesNot?: boolean;
  zipsNot?: boolean;
  landUseNot?: boolean;
  /**
   * "Residential properties" (Land Portal: "properties with residential Standardized Land Use codes"): the 1000-series
   * land-use codes. residentialCodes is that list, read from Land Portal's land-use values.
   */
  residential?: boolean;
  residentialCodes?: string[];
  /** "Vacant structures": every vacancy source unless vacantSources narrows it. allVacancyCodes is Land Portal's list. */
  vacantStructures?: boolean;
  allVacancyCodes?: string[];
  /** A search area drawn on the map: corners as [longitude, latitude]. Sent as Land Portal's polygon filter. */
  area?: LngLat[];
}

/** The residential land-use codes: Land Portal's standardized codes 1000-1999 ("Residential (General)" ... "SFR (Assumed)"). */
export function residentialLandUseCodes(codes: string[]): string[] {
  return codes.filter((c) => /^1\d{3}$/.test(c)).sort();
}

/**
 * The land-use filter from the "Residential properties" box and the Land use field (Is / Is not), as one request.
 * Residential alone sends the residential codes; Land use alone sends its codes with its comparison; both together send
 * the residential codes narrowed by the Land use choice (kept with "Is", removed with "Is not").
 * Returns null when nothing is chosen, and an empty list when the two choices leave no code at all.
 */
export function landUseRequest(input: Pick<PanelFilters, 'residential' | 'residentialCodes' | 'landUseCodes' | 'landUseNot'>): { comparison: 'is' | 'is_not'; value: string[] } | null {
  const residential = input.residential ? (input.residentialCodes ?? []) : null;
  const chosen = input.landUseCodes;
  if (residential && residential.length > 0) {
    if (chosen.length === 0) return { comparison: 'is', value: residential };
    const picked = new Set(chosen);
    return { comparison: 'is', value: residential.filter((c) => (input.landUseNot ? !picked.has(c) : picked.has(c))) };
  }
  if (chosen.length > 0) return { comparison: input.landUseNot ? 'is_not' : 'is', value: chosen };
  return null;
}

export const EMPTY_FILTERS: PanelFilters = {
  fips: [],
  cities: [],
  zips: [],
  vacantLots: false,
  vacantSources: [],
  landUseCodes: [],
  acres: {},
  lotSqft: {},
};

// Splits "a, b ,c" into trimmed, non-empty values.
export function splitList(value: string): string[] {
  return value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

// Land Portal ranges: both bounds use is_between; a single bound uses min or max alone, as in the API examples.
export function rangeFilter(range: Range): Record<string, unknown> | null {
  const { min, max } = range;
  const hasMin = typeof min === 'number' && Number.isFinite(min);
  const hasMax = typeof max === 'number' && Number.isFinite(max);
  if (!hasMin && !hasMax) return null;
  if (hasMin && hasMax) {
    return { operator: 'range', comparison: 'is_between', value: { min, max } };
  }
  return { operator: 'range', value: hasMin ? { min } : { max } };
}

export function buildSearchFilters(input: PanelFilters): Record<string, unknown> {
  // Land Portal needs a place: counties, a drawn area, or both (the area then narrows the counties).
  const area = input.area ? polygonFilter(input.area) : null;
  if (input.fips.length === 0 && !area) {
    throw new Error('Choose at least one county, or draw an area on the map, before searching.');
  }
  const filters: Record<string, unknown> = {};
  if (input.fips.length > 0) filters.fips = { operator: 'condition', comparison: 'is', value: input.fips };
  if (area) filters.polygon = area;
  const cmp = (not: boolean | undefined) => (not ? 'is_not' : 'is');
  if (input.cities.length > 0) {
    filters.situscity = { operator: 'condition', comparison: cmp(input.citiesNot), value: input.cities.map((c) => c.toUpperCase()) };
  }
  if (input.zips.length > 0) {
    filters.situszip5 = { operator: 'condition', comparison: cmp(input.zipsNot), value: input.zips };
  }
  if (input.vacantLots) {
    filters.vacant = { operator: 'boolean', value: true };
  }
  // Vacant structures: the sources picked, or every source when the box is ticked without narrowing it.
  const vacancy = input.vacantSources.length > 0 ? input.vacantSources : input.vacantStructures ? (input.allVacancyCodes ?? []) : [];
  if (vacancy.length > 0) {
    filters.vacantflag = { operator: 'condition', comparison: 'is', value: vacancy };
  }
  const landUse = landUseRequest(input);
  if (landUse) {
    if (landUse.value.length === 0) {
      throw new Error('Residential properties and the Land use choice leave no land-use code to search. Change one of them.');
    }
    filters.landusecode = { operator: 'condition', comparison: landUse.comparison, value: landUse.value };
  }
  if (input.ownerOccupied && input.ownerOccupied.length > 0) {
    filters.owneroccupied = { operator: 'condition', comparison: 'is', value: input.ownerOccupied };
  }
  const acres = rangeFilter(input.acres);
  if (acres) filters.lotsizeacres = acres;
  const sqft = rangeFilter(input.lotSqft);
  if (sqft) filters.lotsizesqft = sqft;
  return filters;
}

// Parses the number typed into a range box. Blank or invalid input means "no bound".
export function parseBound(value: string): number | undefined {
  const cleaned = value.replace(/,/g, '').trim();
  if (cleaned === '') return undefined;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : undefined;
}

// Reads the county names from /filter-data/filter-values?filter=fips.
// Shape: { "Alabama": { "01001": "Autauga", ... }, ... }
export function countiesByState(raw: unknown): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [state, counties] of Object.entries(raw as Record<string, unknown>)) {
    if (!counties || typeof counties !== 'object') continue;
    const map: Record<string, string> = {};
    for (const [fips, name] of Object.entries(counties as Record<string, unknown>)) {
      if (typeof name === 'string') map[fips] = name;
    }
    out[state] = map;
  }
  return out;
}

// State names by FIPS prefix (the first two digits of a county FIPS code). Used to group V2 county values by state.
const STATE_BY_FIPS_PREFIX: Record<string, string> = {
  '01': 'Alabama', '02': 'Alaska', '04': 'Arizona', '05': 'Arkansas', '06': 'California', '08': 'Colorado',
  '09': 'Connecticut', '10': 'Delaware', '11': 'District of Columbia', '12': 'Florida', '13': 'Georgia', '15': 'Hawaii',
  '16': 'Idaho', '17': 'Illinois', '18': 'Indiana', '19': 'Iowa', '20': 'Kansas', '21': 'Kentucky', '22': 'Louisiana',
  '23': 'Maine', '24': 'Maryland', '25': 'Massachusetts', '26': 'Michigan', '27': 'Minnesota', '28': 'Mississippi',
  '29': 'Missouri', '30': 'Montana', '31': 'Nebraska', '32': 'Nevada', '33': 'New Hampshire', '34': 'New Jersey',
  '35': 'New Mexico', '36': 'New York', '37': 'North Carolina', '38': 'North Dakota', '39': 'Ohio', '40': 'Oklahoma',
  '41': 'Oregon', '42': 'Pennsylvania', '44': 'Rhode Island', '45': 'South Carolina', '46': 'South Dakota',
  '47': 'Tennessee', '48': 'Texas', '49': 'Utah', '50': 'Vermont', '51': 'Virginia', '53': 'Washington',
  '54': 'West Virginia', '55': 'Wisconsin', '56': 'Wyoming',
};

// V2 county values are a flat map of FIPS code to county name. This regroups them as state -> FIPS -> county,
// the shape the Search & Buy county picker reads. Codes whose state is unknown are left out.
export function countiesFromFips(flat: unknown): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  if (!flat || typeof flat !== 'object') return out;
  for (const [fips, county] of Object.entries(flat as Record<string, unknown>)) {
    const state = STATE_BY_FIPS_PREFIX[fips.slice(0, 2)];
    if (!state || typeof county !== 'string') continue;
    (out[state] ??= {})[fips] = county;
  }
  return out;
}

// V2 land-use values are a flat map of code to label, with no categories. They are shown as one group.
export function landUseFromFlat(flat: unknown): { category: string; codes: { code: string; label: string }[] }[] {
  return landUseGroups({ 'Land use codes': flat });
}

// Reads land-use codes from /filter-data/filter-values?filter=landusecode.
// Shape: { "Category": { "1024": "Label", ... }, ... }. Returns groups sorted by category.
export function landUseGroups(raw: unknown): { category: string; codes: { code: string; label: string }[] }[] {
  if (!raw || typeof raw !== 'object') return [];
  return Object.entries(raw as Record<string, unknown>)
    .filter(([, codes]) => codes && typeof codes === 'object')
    .map(([category, codes]) => ({
      category,
      codes: Object.entries(codes as Record<string, unknown>)
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
        .map(([code, label]) => ({ code, label }))
        .sort((a, b) => a.code.localeCompare(b.code)),
    }))
    .sort((a, b) => a.category.localeCompare(b.category));
}

// Reads vacancy sources from /filter-data/filter-values?filter=vacantflag. Shape: { "vacantflag": { "B": "Bank Owned" } }.
export function vacancySources(raw: unknown): { code: string; label: string }[] {
  return dictionaryValues(raw, 'vacantflag');
}

// Reads the code -> label values of any dictionary filter (vacantflag, owneroccupied, ...).
// Shape: { "<key>": { "<code>": "<label>" } }. Returns them sorted by label.
export function dictionaryValues(raw: unknown, key: string): { code: string; label: string }[] {
  const map = raw && typeof raw === 'object' ? ((raw as Record<string, unknown>)[key] as Record<string, unknown> | undefined) : undefined;
  if (!map || typeof map !== 'object') return [];
  return Object.entries(map)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([code, label]) => ({ code, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

// Reads city or ZIP values from /filter-data/filter-values?filter=<key>&fips=<code>.
// Shape: { "situscity": ["BRANFORD", "MAYO"] }. Returns a sorted, de-duplicated list.
export function valuesFor(raw: unknown, key: string): string[] {
  const list = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)[key] : undefined;
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim()))].sort();
}

// Most owned APNs sent to Land Portal in one search. A county with more owned parcels than this is searched without the
// exclusion, and the owned check on our side removes them instead.
export const MAX_EXCLUDED_APNS = 5000;

// Adds Land Portal's own exclusion: the apn filter with comparison "is_not" and the list of parcels already owned in
// that county. Use it on a single-county search, because the same APN can exist in another county. Returns the filters
// and how many APNs were sent (0 when there was nothing to exclude, or too many to send).
export function withOwnedExclusion(
  filters: Record<string, unknown>,
  ownedApns: string[],
): { filters: Record<string, unknown>; excluded: number } {
  const apns = [...new Set(ownedApns.map((a) => a.trim()).filter(Boolean))];
  if (apns.length === 0 || apns.length > MAX_EXCLUDED_APNS) return { filters, excluded: 0 };
  return { filters: { ...filters, apn: { operator: 'condition', comparison: 'is_not', value: apns } }, excluded: apns.length };
}
