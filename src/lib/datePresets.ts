import { localDateKey } from '@/lib/followUpSchedule';

/** A date this many months (negative = back) from today, as YYYY-MM-DD in local time. */
export function monthsFromToday(months: number, now: Date = new Date()): string {
  return localDateKey(new Date(now.getFullYear(), now.getMonth() + months, now.getDate()));
}
