import { CalendarDays, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { localDateKey } from '@/lib/followUpSchedule';

export interface DatePreset {
  label: string;
  /** YYYY-MM-DD */
  value: string;
}

interface DatePickerProps {
  /** YYYY-MM-DD, or empty when no date is chosen. */
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  id?: string;
  placeholder?: string;
  /** Quick choices under the calendar. Defaults to the follow-up choices (Today, Tomorrow, In 1 week, In 2 weeks). */
  presets?: DatePreset[];
  /** Fill the width of its container instead of the fixed field width. */
  fullWidth?: boolean;
  /** Shorter date text ("Dec 4, 2026"), for narrow fields. */
  compact?: boolean;
  /** Accessible name when there is no visible label. */
  ariaLabel?: string;
  /** Earliest year in the year list (default 1950). */
  minYear?: number;
}

const WEEKDAY_LABELS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function parseKey(key: string): Date {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function formatLong(key: string): string {
  return parseKey(key).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

function formatShort(key: string): string {
  return parseKey(key).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function addDays(base: Date, days: number): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + days);
}

/** Six weeks of days, Monday first, covering the month shown. */
function calendarDays(month: Date): Date[] {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const offset = (first.getDay() + 6) % 7; // Monday = 0
  const start = addDays(first, -offset);
  return Array.from({ length: 42 }, (_, i) => addDays(start, i));
}

const FOLLOW_UP_PRESETS = (): DatePreset[] => [
  { label: 'Today', value: localDateKey() },
  { label: 'Tomorrow', value: localDateKey(addDays(new Date(), 1)) },
  { label: 'In 1 week', value: localDateKey(addDays(new Date(), 7)) },
  { label: 'In 2 weeks', value: localDateKey(addDays(new Date(), 14)) },
];

/** A date field in the app's style, with a calendar, month and year lists and quick choices. */
export function DatePicker({
  value,
  onChange,
  disabled = false,
  id,
  placeholder = 'Pick a date',
  presets,
  fullWidth = false,
  compact = false,
  ariaLabel,
  minYear = 1950,
}: DatePickerProps) {
  const [open, setOpen] = useState(false);
  const [viewMonth, setViewMonth] = useState(() => {
    const base = value ? parseKey(value) : new Date();
    return new Date(base.getFullYear(), base.getMonth(), 1);
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const todayKey = localDateKey();
  const quick = presets ?? FOLLOW_UP_PRESETS();
  const thisYear = new Date().getFullYear();
  const years = Array.from({ length: thisYear + 5 - minYear + 1 }, (_, i) => thisYear + 5 - i);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const choose = (key: string) => {
    onChange(key);
    setOpen(false);
  };

  const shift = (months: number) => setViewMonth((m) => new Date(m.getFullYear(), m.getMonth() + months, 1));
  const days = calendarDays(viewMonth);
  const shown = value ? (compact ? formatShort(value) : formatLong(value)) : placeholder;

  return (
    <div ref={rootRef} className={`relative ${fullWidth ? 'w-full min-w-0' : 'w-full sm:w-56'}`}>
      <div className="relative">
        <button
          id={id}
          type="button"
          disabled={disabled}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={ariaLabel ? `${ariaLabel}: ${value ? formatLong(value) : 'not set'}` : undefined}
          onClick={() => {
            if (!open && value) setViewMonth(new Date(parseKey(value).getFullYear(), parseKey(value).getMonth(), 1));
            setOpen((o) => !o);
          }}
          className={`field flex w-full items-center gap-2 text-left ${value ? 'pr-8' : ''}`}
        >
          <CalendarDays size={15} aria-hidden="true" className="shrink-0 text-muted-foreground" />
          <span className={`truncate ${value ? 'text-foreground' : 'text-muted-foreground'}`}>{shown}</span>
        </button>
        {value && !disabled && (
          <button
            type="button"
            aria-label={ariaLabel ? `Clear ${ariaLabel}` : 'Clear date'}
            onClick={() => onChange('')}
            className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X size={13} aria-hidden="true" />
          </button>
        )}
      </div>

      {open && (
        <div role="dialog" aria-label={ariaLabel ? `Choose ${ariaLabel}` : 'Choose a date'} className="card absolute left-0 z-30 mt-2 w-72 space-y-3 p-3 shadow-lg">
          <div className="flex items-center gap-1.5">
            <button type="button" className="btn-secondary h-8 w-8 shrink-0 p-0" aria-label="Previous month" onClick={() => shift(-1)}>
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
            <select
              aria-label="Month"
              className="field h-8 min-w-0 flex-1 px-2 text-sm"
              value={viewMonth.getMonth()}
              onChange={(e) => setViewMonth((m) => new Date(m.getFullYear(), Number(e.target.value), 1))}
            >
              {MONTHS.map((m, i) => (
                <option key={m} value={i}>{m}</option>
              ))}
            </select>
            <select
              aria-label="Year"
              className="field h-8 w-20 shrink-0 px-2 text-sm"
              value={viewMonth.getFullYear()}
              onChange={(e) => setViewMonth((m) => new Date(Number(e.target.value), m.getMonth(), 1))}
            >
              {years.map((y) => (
                <option key={y} value={y}>{y}</option>
              ))}
            </select>
            <button type="button" className="btn-secondary h-8 w-8 shrink-0 p-0" aria-label="Next month" onClick={() => shift(1)}>
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          </div>

          <div className="grid grid-cols-7 gap-1 text-center text-[11px] font-medium uppercase text-muted-foreground">
            {WEEKDAY_LABELS.map((label) => (
              <span key={label}>{label}</span>
            ))}
          </div>

          <div className="grid grid-cols-7 gap-1">
            {days.map((day) => {
              const key = localDateKey(day);
              const inMonth = day.getMonth() === viewMonth.getMonth();
              const selected = key === value;
              const isToday = key === todayKey;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => choose(key)}
                  aria-label={formatLong(key)}
                  aria-pressed={selected}
                  className={[
                    'h-8 rounded-md text-[13px] tabular-nums transition-colors',
                    selected ? 'bg-primary font-semibold text-primary-foreground' : 'hover:bg-muted',
                    !selected && !inMonth ? 'text-muted-foreground/50' : '',
                    !selected && isToday ? 'ring-1 ring-primary' : '',
                  ].join(' ')}
                >
                  {day.getDate()}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap gap-1.5 border-t border-border pt-3">
            {quick.map((p) => (
              <button key={p.label} type="button" className="btn-secondary h-7 px-2 text-xs" onClick={() => choose(p.value)}>
                {p.label}
              </button>
            ))}
            <button type="button" className="ml-auto h-7 px-2 text-xs text-muted-foreground hover:text-foreground" onClick={() => choose('')}>
              Clear
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
