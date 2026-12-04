// The Search & Buy filter form as one object, so a saved filter can store every field and restore it exactly.
// The form follows Land Portal's own filter screen: Residential properties and Vacant structures are tick-boxes, and
// Land use is its own field (Is / Is not).

import { parseBound, type PanelFilters } from './landportalFilters';
import { parseExtraFilters, type ExtraFilters } from './landportalExtraFilters';
import { areaCorners, type LngLat } from './mapArea';

/** Saved filters written by this version carry FORM_VERSION; older ones are upgraded when read (see criteriaToForm). */
export const FORM_VERSION = 2;

export interface FilterForm {
  stateName: string;
  fips: string[];
  cities: string[];
  zips: string[];
  vacantLots: boolean;
  /** "Vacant structures" tick-box: every vacancy source, unless vacantSources narrows it. */
  vacantStructures: boolean;
  vacantSources: string[];
  /** "Residential properties" tick-box: the residential (1000-series) land-use codes. */
  residential: boolean;
  /** The Land use field, with Is / Is not (landUseNot). */
  landUseCodes: string[];
  acresMin: string;
  acresMax: string;
  sqftMin: string;
  sqftMax: string;
  /** Kept only to read saved filters from before owner occupancy moved to the other filters (extra.owneroccupied). */
  ownerOccupied: string[];
  /** Every other Land Portal filter, keyed by the API's filter key. */
  extra: ExtraFilters;
  /** "Is not" instead of "Is" for the city, ZIP and land-use lists. */
  citiesNot: boolean;
  zipsNot: boolean;
  landUseNot: boolean;
  /** A search area drawn on the map, corners as [longitude, latitude]; empty when none. */
  area: LngLat[];
}

export const EMPTY_FORM: FilterForm = {
  stateName: '',
  fips: [],
  cities: [],
  zips: [],
  vacantLots: false,
  vacantStructures: false,
  vacantSources: [],
  residential: false,
  landUseCodes: [],
  acresMin: '',
  acresMax: '',
  sqftMin: '',
  sqftMax: '',
  ownerOccupied: [],
  extra: {},
  citiesNot: false,
  zipsNot: false,
  landUseNot: false,
  area: [],
};

/** Values the form needs from Land Portal to build the search: the residential codes and every vacancy source. */
export interface FormContext {
  residentialCodes?: string[];
  allVacancyCodes?: string[];
}

// Turns the form into the filter object the search uses.
export function formToPanel(form: FilterForm, context: FormContext = {}): PanelFilters {
  return {
    fips: form.fips,
    cities: form.cities,
    zips: form.zips,
    vacantLots: form.vacantLots,
    vacantStructures: form.vacantStructures,
    vacantSources: form.vacantStructures ? form.vacantSources : [],
    allVacancyCodes: context.allVacancyCodes,
    residential: form.residential,
    residentialCodes: context.residentialCodes,
    landUseCodes: form.landUseCodes,
    acres: { min: parseBound(form.acresMin), max: parseBound(form.acresMax) },
    lotSqft: { min: parseBound(form.sqftMin), max: parseBound(form.sqftMax) },
    ownerOccupied: form.ownerOccupied,
    citiesNot: form.citiesNot,
    zipsNot: form.zipsNot,
    landUseNot: form.landUseNot,
    area: form.area,
  };
}

// Reads a saved filter back into a form. Anything missing or of the wrong type falls back to the empty value,
// so a saved filter never breaks the page. Filters saved before FORM_VERSION 2 are upgraded:
//   - land-use codes only applied while "Residential" was ticked, so without it they are dropped (as before);
//   - picked vacancy sources mean "Vacant structures" was on;
//   - owner occupancy moves to the other filters (extra.owneroccupied, one value as the API takes it).
export function criteriaToForm(criteria: unknown): FilterForm {
  const c = criteria && typeof criteria === 'object' ? (criteria as Record<string, unknown>) : {};
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const legacy = c.version !== FORM_VERSION;
  const residential = c.residential === true;
  const vacantSources = list(c.vacantSources);
  const extra = parseExtraFilters(c.extra);
  const ownerOccupied = list(c.ownerOccupied);
  if (ownerOccupied.length > 0 && !extra.owneroccupied) extra.owneroccupied = { kind: 'values', values: [ownerOccupied[0]], not: false };
  return {
    stateName: text(c.stateName),
    fips: list(c.fips),
    cities: list(c.cities),
    zips: list(c.zips),
    vacantLots: c.vacantLots === true,
    vacantStructures: c.vacantStructures === true || (legacy && vacantSources.length > 0),
    vacantSources,
    residential,
    landUseCodes: legacy && !residential ? [] : list(c.landUseCodes),
    acresMin: text(c.acresMin),
    acresMax: text(c.acresMax),
    sqftMin: text(c.sqftMin),
    sqftMax: text(c.sqftMax),
    ownerOccupied: [],
    extra,
    citiesNot: c.citiesNot === true,
    zipsNot: c.zipsNot === true,
    landUseNot: c.landUseNot === true,
    area: areaCorners(
      Array.isArray(c.area)
        ? c.area.filter((p): p is [number, number] => Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === 'number'))
        : [],
    ),
  };
}

export function formToCriteria(form: FilterForm): Record<string, unknown> {
  return { ...form, version: FORM_VERSION };
}

// Names are 1 to 80 characters after trimming, the same rule the database enforces.
export function validateFilterName(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return 'Give the filter a name.';
  if (trimmed.length > 80) return 'Keep the name to 80 characters or fewer.';
  return null;
}
