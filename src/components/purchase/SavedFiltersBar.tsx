import { ChevronDown, Save, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { validateFilterName } from '@/lib/savedFilters';
import type { SavedFilterRecord } from '@/services/nextcrestData';

interface SavedFiltersMenuProps {
  records: SavedFilterRecord[];
  loading: boolean;
  error: string | null;
  userId: string | null;
  loadedName: string | null;
  saving: boolean;
  deleting: boolean;
  message: { tone: 'ok' | 'error'; text: string } | null;
  onLoad: (record: SavedFilterRecord) => void;
  onSave: (name: string) => void;
  onDelete: (record: SavedFilterRecord) => void;
}

// "Saved Filters" dropdown at the top of the filter panel, as on Land Portal: pick a saved filter set to load it, delete
// your own, or save the current filters under a name. Saved filters are shared with the team.
export function SavedFiltersMenu({ records, loading, error, userId, loadedName, saving, deleting, message, onLoad, onSave, onDelete }: SavedFiltersMenuProps) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [find, setFind] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const nameError = name.trim() ? validateFilterName(name) : null;
  const shown = records.filter((r) => !find.trim() || r.name.toLowerCase().includes(find.trim().toLowerCase()));

  // Closes on a click outside or Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={root} className="relative">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="btn-secondary h-10 w-full justify-between px-3"
      >
        <span className="truncate">{loadedName ? `Saved: ${loadedName}` : 'Saved Filters'}</span>
        <ChevronDown size={16} aria-hidden="true" className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div role="dialog" aria-label="Saved filters" className="absolute right-0 z-30 mt-1 w-full min-w-[20rem] space-y-3 rounded-[10px] border border-border bg-card p-3 shadow-shell">
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">Load a saved filter <span className="font-normal">(shared with your team)</span></p>
            {records.length > 5 && (
              <input type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder="Search saved filters" aria-label="Search saved filters" className="field h-9 w-full text-sm" />
            )}
            <ul className="max-h-56 space-y-0.5 overflow-y-auto">
              {loading && <li className="px-2 py-1.5 text-sm text-muted-foreground">Loading…</li>}
              {error && <li role="alert" className="px-2 py-1.5 text-sm text-red-700 dark:text-red-300">{error}</li>}
              {!loading && !error && records.length === 0 && <li className="px-2 py-1.5 text-sm text-muted-foreground">No saved filters yet.</li>}
              {shown.map((r) => {
                const mine = r.created_by === userId;
                return (
                  <li key={r.id} className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        onLoad(r);
                        setOpen(false);
                      }}
                      className={`min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted ${loadedName === r.name ? 'font-semibold text-primary' : ''}`}
                    >
                      {r.name}
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete saved filter ${r.name}`}
                      disabled={!mine || deleting}
                      onClick={() => onDelete(r)}
                      title={mine ? 'Delete this saved filter' : 'Only the person who saved this filter can delete it'}
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-red-50 hover:text-danger disabled:opacity-30 dark:hover:bg-red-950"
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>

          <div className="space-y-1.5 border-t border-border pt-3">
            <label htmlFor="save-filter-name" className="text-xs font-medium text-muted-foreground">Save the current filters as</label>
            <div className="flex gap-2">
              <input
                id="save-filter-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Lafayette vacant lots"
                className="field h-9 min-w-0 flex-1 text-sm"
                maxLength={80}
              />
              <button
                type="button"
                className="btn-primary h-9 shrink-0 px-3"
                disabled={!!nameError || !name.trim() || saving}
                onClick={() => {
                  onSave(name.trim());
                  setName('');
                }}
              >
                <Save size={14} aria-hidden="true" /> {saving ? 'Saving…' : 'Save'}
              </button>
            </div>
            {nameError && <p className="text-xs text-red-700 dark:text-red-300">{nameError}</p>}
          </div>

          {message && (
            <p role="status" className={`text-xs ${message.tone === 'ok' ? 'text-success' : 'text-red-700 dark:text-red-300'}`}>
              {message.text}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
