import type { ReactNode } from 'react';

// One filter on the Search & Buy form, laid out like Land Portal's filter screen: the label on the left, the control on
// the right, the same widths on every row. On a narrow screen the label sits above the control.
export function FilterRow({ label, note, children, htmlFor }: { label: ReactNode; note?: ReactNode; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="grid gap-1.5 py-3 sm:grid-cols-[13rem_minmax(0,1fr)] sm:items-start sm:gap-4">
      <div className="min-w-0 sm:pt-2">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="text-sm font-medium text-foreground">{label}</label>
        ) : (
          <span className="text-sm font-medium text-foreground">{label}</span>
        )}
        {note && <div className="mt-1 text-xs text-muted-foreground">{note}</div>}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** Classes for a text box or select that fills its space in a FilterRow. */
export const fill = 'field h-9 w-full min-w-0 text-sm';

// Min and max boxes side by side, filling the control column.
export function MinMax({
  label,
  min,
  max,
  onMin,
  onMax,
  minPlaceholder = 'Min',
  maxPlaceholder = 'Max',
}: {
  label: string;
  min: string;
  max: string;
  onMin: (v: string) => void;
  onMax: (v: string) => void;
  minPlaceholder?: string;
  maxPlaceholder?: string;
}) {
  return (
    <div className="flex items-center gap-2">
      <input className={fill} inputMode="decimal" placeholder={minPlaceholder} aria-label={`${label} minimum`} value={min} onChange={(e) => onMin(e.target.value)} />
      <span className="shrink-0 text-muted-foreground" aria-hidden="true">–</span>
      <input className={fill} inputMode="decimal" placeholder={maxPlaceholder} aria-label={`${label} maximum`} value={max} onChange={(e) => onMax(e.target.value)} />
    </div>
  );
}

// "Is / Is not" in front of a list or text control, as Land Portal shows it.
export function IsNot({ not, onChange, label, disabled }: { not: boolean; onChange: (not: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <select className="field h-9 w-28 shrink-0 text-sm" aria-label={`${label}: is or is not`} value={not ? 'not' : 'is'} onChange={(e) => onChange(e.target.value === 'not')} disabled={disabled}>
      <option value="is">Is</option>
      <option value="not">Is not</option>
    </select>
  );
}
