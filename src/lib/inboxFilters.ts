// Filter choices for the Inbox, and the pure helpers behind them (tested offline).

export type MatchMode = 'any' | 'all';

export interface InboxFilters {
  includeLabels: string[];
  includeMode: MatchMode;
  excludeLabels: string[];
  excludeMode: MatchMode;
  responseFrom: string; // YYYY-MM-DD, '' when not set
  responseTo: string; // YYYY-MM-DD, '' when not set
  areaCodes: string[];
  propertyMatch: PropertyMatch;
  minProperties: number; // 0 means any number of properties
  /** Property states (two letters) of the matched property; empty means any state. */
  states: string[];
  /** SmarterContact account ids (Primary, Z, ...); empty means every account the user can see. */
  accountIds: string[];
}

// Whether the conversation is linked to a property in the imported records.
export type PropertyMatch = 'any' | 'matched' | 'unmatched';

export const PROPERTY_MATCH_OPTIONS: { value: PropertyMatch; label: string }[] = [
  { value: 'any', label: 'Any' },
  { value: 'matched', label: 'Matched to a property' },
  { value: 'unmatched', label: 'Not matched' },
];

export const EMPTY_INBOX_FILTERS: InboxFilters = {
  includeLabels: [],
  includeMode: 'any',
  excludeLabels: [],
  excludeMode: 'any',
  responseFrom: '',
  responseTo: '',
  areaCodes: [],
  propertyMatch: 'any',
  minProperties: 0,
  states: [],
  accountIds: [],
};

export type DatePreset = 'today' | 'last_week' | 'this_month' | 'last_month' | 'last_30_days' | 'last_year';

export const DATE_PRESETS: { key: DatePreset; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'last_week', label: 'Last week' },
  { key: 'this_month', label: 'This month' },
  { key: 'last_month', label: 'Last month' },
  { key: 'last_30_days', label: 'Last 30 days' },
  { key: 'last_year', label: 'Last year' },
];

// Local calendar date as YYYY-MM-DD.
export function toIsoDay(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// The from and to days for a preset, counted back from today. Calendar weeks start on Sunday.
export function presetRange(preset: DatePreset, now: Date = new Date()): { from: string; to: string } {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const daysAgo = (n: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - n);
  switch (preset) {
    case 'today':
      return { from: toIsoDay(today), to: toIsoDay(today) };
    case 'last_week': {
      const start = daysAgo(today.getDay() + 7);
      const end = daysAgo(today.getDay() + 1);
      return { from: toIsoDay(start), to: toIsoDay(end) };
    }
    case 'this_month':
      return { from: toIsoDay(new Date(today.getFullYear(), today.getMonth(), 1)), to: toIsoDay(today) };
    case 'last_month':
      return {
        from: toIsoDay(new Date(today.getFullYear(), today.getMonth() - 1, 1)),
        to: toIsoDay(new Date(today.getFullYear(), today.getMonth(), 0)),
      };
    case 'last_30_days':
      return { from: toIsoDay(daysAgo(29)), to: toIsoDay(today) };
    case 'last_year':
      return { from: toIsoDay(new Date(today.getFullYear() - 1, today.getMonth(), today.getDate())), to: toIsoDay(today) };
  }
}

// The 42 cells of a month view, Sunday first. Days from the neighbouring months are included, marked inMonth false.
export function calendarGrid(year: number, month: number): { day: string; inMonth: boolean }[] {
  const firstWeekday = new Date(year, month, 1).getDay();
  return Array.from({ length: 42 }, (_, i) => {
    const d = new Date(year, month, 1 - firstWeekday + i);
    return { day: toIsoDay(d), inMonth: d.getMonth() === month };
  });
}

// The first three digits of a 10-digit US phone number.
export function areaCodeOf(phone: string | null | undefined): string {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10, -7) : '';
}

// How many filter groups are set, for the button badge.
export function countActiveFilters(filters: InboxFilters): number {
  let count = 0;
  if (filters.includeLabels.length) count += 1;
  if (filters.excludeLabels.length) count += 1;
  if (filters.responseFrom || filters.responseTo) count += 1;
  if (filters.areaCodes.length) count += 1;
  if (filters.propertyMatch !== 'any' || filters.minProperties > 0) count += 1;
  if (filters.states.length) count += 1;
  if (filters.accountIds.length) count += 1;
  return count;
}

/** The display name of a SmarterContact account id, e.g. 'primary' -> 'Primary'. */
export function accountName(accountId: string | null | undefined, accounts: { id: string; label: string }[]): string {
  if (!accountId) return '';
  const known = accounts.find((a) => a.id === accountId);
  if (known) return known.label;
  if (accountId === 'primary') return 'Primary';
  return accountId;
}

/**
 * The full property (situs) address as one line: street, city, state ZIP. Missing parts are left out; nothing is taken from
 * the owner's mailing address. Returns '' when no part is known.
 */
export function fullPropertyAddress(parts: { street?: string | null; city?: string | null; state?: string | null; zip?: string | null }): string {
  const clean = (v: string | null | undefined) => (v ?? '').replace(/\s+/g, ' ').trim();
  const street = clean(parts.street);
  const city = clean(parts.city);
  const stateZip = [clean(parts.state), clean(parts.zip)].filter(Boolean).join(' ');
  return [street, city, stateZip].filter(Boolean).join(', ');
}

// Checks the response-date range is in order. Returns a message, or null when it is fine.
export function dateRangeError(filters: InboxFilters): string | null {
  if (filters.responseFrom && filters.responseTo && filters.responseFrom > filters.responseTo) {
    return 'The "from" date is after the "to" date.';
  }
  return null;
}
