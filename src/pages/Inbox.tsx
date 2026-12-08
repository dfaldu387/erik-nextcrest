import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ConversationPanel } from '@/components/inbox/ConversationPanel';
import { LabelPicker } from '@/components/inbox/LabelPicker';
import { ExportDialog } from '@/components/ui/ExportDialog';
import { setConversationLabelsLocal } from '@/services/nextcrestData';
import { syncConversationsNow } from '@/lib/scSyncNow';
import { InboxFilterDialog } from '@/components/inbox/InboxFilterDialog';
import { type Column, DataTable, type SortState } from '@/components/ui/DataTable';
import { PageHeader } from '@/components/ui/PageHeader';
import { EmptyState, ErrorState } from '@/components/ui/States';
import { useInboxCountsQuery, useInboxFilterOptionsQuery, useInboxQuery, usePropertyFilterOptionsQuery } from '@/hooks/useNextCrestData';
import { downloadCsv, toCsv } from '@/lib/csv';
import { formatCount, formatDate, formatTime } from '@/lib/format';
import { useAccountScope } from '@/lib/accountScope';
import { EMPTY_INBOX_FILTERS, accountName, countActiveFilters, fullPropertyAddress, type InboxFilters } from '@/lib/inboxFilters';
import { AccountBadge } from '@/components/inbox/AccountBadge';
import {
  exportInbox,
  INBOX_FOLDER_OPTIONS,
  type InboxFolderKey,
  type InboxRecord,
  type InboxSortKey,
} from '@/services/nextcrestData';

type AccountList = { id: string; label: string }[];

const exportColumns = (accounts: AccountList): { key: string; label: string; value: (r: InboxRecord) => string }[] => [
  { key: 'account', label: 'SmarterContact account', value: (r) => accountName(r.accountId, accounts) },
  { key: 'name', label: 'Name', value: (r) => r.name },
  { key: 'phone', label: 'Phone', value: (r) => formatPhone(r.phone) },
  { key: 'email', label: 'Email', value: (r) => r.email ?? '' },
  { key: 'lastMessage', label: 'Last message', value: (r) => r.lastMessage ?? '' },
  { key: 'lastMessageAt', label: 'Last message date', value: (r) => r.lastMessageAt ?? '' },
  { key: 'direction', label: 'Direction', value: (r) => r.lastDirection ?? '' },
  { key: 'labels', label: 'Labels', value: (r) => r.labels.join('; ') },
  { key: 'folders', label: 'Folders', value: (r) => r.folders.join('; ') },
  { key: 'property', label: 'Property matched', value: (r) => (r.propertyId ? 'Yes' : 'No') },
  { key: 'propertyAddress', label: 'Property address', value: (r) => r.propertyAddress },
  { key: 'propertyCity', label: 'Property city', value: (r) => r.propertyCity },
  { key: 'propertyState', label: 'Property state', value: (r) => r.propertyState },
  { key: 'propertyZip', label: 'Property ZIP', value: (r) => r.propertyZip },
];

// Waits for typing to pause so each keystroke does not send a database request.
function useDebouncedValue<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(id);
  }, [value, delay]);
  return debounced;
}

// "8434758031" -> "(843) 475-8031"
function formatPhone(digits: string): string {
  if (!/^\d{10}$/.test(digits)) return digits || '—';
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

// Table column keys mapped to the database sort column. Labels and property cannot be sorted.
const SORT_COLUMN: Record<string, InboxSortKey> = {
  name: 'name',
  conversation: 'last_message',
  date: 'last_message_at',
};
const COLUMN_FOR_SORT: Record<InboxSortKey, string> = {
  name: 'name',
  last_message: 'conversation',
  last_message_at: 'date',
};

// Summaries of the applied filters, one chip per group, each with its own remove action.
function filterChips(filters: InboxFilters, accounts: AccountList): { key: keyof InboxFilters | 'response' | 'property'; label: string }[] {
  const chips: { key: keyof InboxFilters | 'response' | 'property'; label: string }[] = [];
  if (filters.accountIds.length) {
    chips.push({ key: 'accountIds', label: `Account: ${filters.accountIds.map((id) => accountName(id, accounts)).join(', ')}` });
  }
  if (filters.states.length) chips.push({ key: 'states', label: `Property state: ${filters.states.join(', ')}` });
  if (filters.propertyMatch !== 'any' || filters.minProperties > 0) {
    const match = filters.propertyMatch === 'matched' ? 'Matched' : filters.propertyMatch === 'unmatched' ? 'Not matched' : 'Any';
    chips.push({ key: 'property', label: `Property: ${match}${filters.minProperties > 0 ? `, at least ${filters.minProperties}` : ''}` });
  }
  if (filters.includeLabels.length) {
    chips.push({ key: 'includeLabels', label: `Include (${filters.includeMode}): ${filters.includeLabels.join(', ')}` });
  }
  if (filters.excludeLabels.length) {
    chips.push({ key: 'excludeLabels', label: `Exclude (${filters.excludeMode}): ${filters.excludeLabels.join(', ')}` });
  }
  if (filters.responseFrom || filters.responseTo) {
    chips.push({ key: 'response', label: `Last message: ${filters.responseFrom || '…'} to ${filters.responseTo || '…'}` });
  }
  if (filters.areaCodes.length) chips.push({ key: 'areaCodes', label: `Area code: ${filters.areaCodes.join(', ')}` });
  return chips;
}

// The SmarterContact Messenger inbox, copied into NextCrest by the sync. Replies are sent in SmarterContact.
export function Inbox() {
  // The folder can be opened from a link, for example /inbox?folder=awaiting_reply (used by the Follow-ups page).
  const [params] = useSearchParams();
  const requestedFolder = params.get('folder');
  const [folder, setFolder] = useState<InboxFolderKey>(
    INBOX_FOLDER_OPTIONS.some((f) => f.key === requestedFolder) ? (requestedFolder as InboxFolderKey) : 'all',
  );
  const [search, setSearch] = useState('');
  const [filters, setFilters] = useState<InboxFilters>(EMPTY_INBOX_FILTERS);
  const [filterOpen, setFilterOpen] = useState(false);
  const [sortKey, setSortKey] = useState<InboxSortKey>('last_message_at');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [selected, setSelected] = useState<Map<string, InboxRecord>>(new Map());
  const [openRow, setOpenRow] = useState<InboxRecord | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const debouncedSearch = useDebouncedValue(search, 300);

  const { accountId, accounts } = useAccountScope();
  const EXPORT_COLUMNS = useMemo(() => exportColumns(accounts), [accounts]);
  const propertyOptions = usePropertyFilterOptionsQuery();
  const stateOptions = useMemo(() => [...new Set((propertyOptions.data?.places ?? []).map((p) => p.state))].sort(), [propertyOptions.data]);
  // Show the account on each row when the user can see more than one account and has not narrowed to one in the header.
  const showAccount = accounts.length > 1 || (!accountId && accounts.length === 0);
  const counts = useInboxCountsQuery(accountId);
  const options = useInboxFilterOptionsQuery();
  const queryClient = useQueryClient();
  const [labelError, setLabelError] = useState<string | null>(null);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const syncNow = useMutation({
    mutationFn: syncConversationsNow,
    onMutate: () => setSyncNote(null),
    onSuccess: (result) => {
      if (result.ok) {
        setSyncNote(
          result.more
            ? `Synced part of the list at ${formatTime(result.at)}. Press Sync now again to continue.`
            : `Whole list synced at ${formatTime(result.at)}.`,
        );
        void queryClient.invalidateQueries({ queryKey: ['inbox'] });
      } else {
        setSyncNote(result.message);
      }
    },
  });
  const saveLabels = useMutation({
    mutationFn: (v: { contactId: string; labels: string[] }) => setConversationLabelsLocal(v.contactId, v.labels),
    onMutate: () => setLabelError(null),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['inbox'] });
    },
    onError: (e: Error) => setLabelError(e.message),
  });
  const query = { folder, search: debouncedSearch, filters, sortKey, sortDir, page, pageSize, accountId };
  const { data, isPending, isError, refetch } = useInboxQuery(query);

  const total = data?.total ?? 0;
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const activeCount = countActiveFilters(filters);
  const chips = filterChips(filters, accounts);

  // Changing what is listed starts again at page 1. Selections only last while the folder is the same.
  const changeFolder = (next: InboxFolderKey) => {
    setFolder(next);
    setPage(1);
    setSelected(new Map());
  };

  const toggleRow = (row: InboxRecord) => {
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(row.contactId)) next.delete(row.contactId);
      else next.set(row.contactId, row);
      return next;
    });
  };

  // Selects every row on the page, or clears them when they are all selected already.
  const togglePage = (pageRows: InboxRecord[], allSelected: boolean) => {
    setSelected((prev) => {
      const next = new Map(prev);
      for (const row of pageRows) {
        if (allSelected) next.delete(row.contactId);
        else next.set(row.contactId, row);
      }
      return next;
    });
  };

  const removeChip = (key: keyof InboxFilters | 'response' | 'property') => {
    setFilters((prev) => {
      if (key === 'response') return { ...prev, responseFrom: '', responseTo: '' };
      if (key === 'property') return { ...prev, propertyMatch: 'any', minProperties: 0 };
      if (key === 'states') return { ...prev, states: [] };
      if (key === 'accountIds') return { ...prev, accountIds: [] };
      if (key === 'includeLabels') return { ...prev, includeLabels: [] };
      if (key === 'excludeLabels') return { ...prev, excludeLabels: [] };
      if (key === 'areaCodes') return { ...prev, areaCodes: [] };
      return prev;
    });
    setPage(1);
  };

  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = INBOX_FOLDER_OPTIONS[(index + step + INBOX_FOLDER_OPTIONS.length) % INBOX_FOLDER_OPTIONS.length];
    changeFolder(next.key);
    document.getElementById(`inbox-tab-${next.key}`)?.focus();
  };

  // Exports the conversations selected in the table, or every conversation matching the current folder, search and filters.
  const runExport = async ({ columns }: { columns: string[] }) => {
    setExporting(true);
    setExportError(null);
    try {
      const records =
        selected.size > 0
          ? [...selected.values()]
          : await exportInbox({ folder, search: debouncedSearch, filters, sortKey, sortDir, accountId });
      const chosen = columns.map((key) => EXPORT_COLUMNS.find((c) => c.key === key)).filter((c): c is (typeof EXPORT_COLUMNS)[number] => !!c);
      const body = records.map((r) => chosen.map((c) => c.value(r)));
      const stamp = new Date().toISOString().slice(0, 10);
      downloadCsv(`Inbox_${folder}_${stamp}.csv`, toCsv(chosen.map((c) => c.label), body));
      setExportOpen(false);
    } catch (error) {
      setExportError(error instanceof Error ? error.message : 'Export failed.');
    } finally {
      setExporting(false);
    }
  };

  const columns: Column<InboxRecord>[] = [
    {
      key: 'name',
      header: 'Name',
      sortValue: (r) => r.name,
      cell: (r) => (
        <div>
          <div className="flex items-center gap-1.5">
            <span className="font-medium">{r.name || r.ownerName || 'No name'}</span>
            {showAccount && <AccountBadge name={accountName(r.accountId, accounts)} />}
          </div>
          <div className="text-xs tabular-nums text-muted-foreground">{formatPhone(r.phone)}</div>
        </div>
      ),
    },
    {
      key: 'conversation',
      header: 'Conversation',
      sortValue: (r) => r.lastMessage,
      className: 'max-w-md',
      cell: (r) => (
        <span className="line-clamp-2" title={r.lastMessage ?? undefined}>
          {r.lastMessage ?? <span className="text-muted-foreground">Not synced yet</span>}
        </span>
      ),
    },
    {
      key: 'date',
      header: 'Date',
      sortValue: (r) => r.lastMessageAt,
      className: 'whitespace-nowrap text-xs tabular-nums text-muted-foreground',
      cell: (r) =>
        r.lastMessageAt ? (
          <span className="flex flex-col leading-tight">
            <span>{formatDate(r.lastMessageAt)}</span>
            <span className="text-[11px] text-muted-foreground/80">{formatTime(r.lastMessageAt)}</span>
          </span>
        ) : (
          '—'
        ),
    },
    {
      key: 'labels',
      header: 'Labels',
      cell: (r) => (
        <LabelPicker
          label={r.name || r.phone || 'this conversation'}
          labels={r.labels}
          options={options.data?.labels ?? []}
          disabled={saveLabels.isPending}
          onChange={(next) => saveLabels.mutate({ contactId: r.contactId, labels: next })}
        />
      ),
    },
    {
      key: 'property',
      header: 'Property',
      cell: (r) =>
        r.propertyId ? (
          <span className="flex max-w-[16rem] flex-col gap-0.5">
            <span className="text-xs" title="Property address (not the owner's mailing address)">
              {fullPropertyAddress({ street: r.propertyAddress, city: r.propertyCity, state: r.propertyState, zip: r.propertyZip }) || (
                <span className="text-muted-foreground">No property address on file</span>
              )}
            </span>
            <Link to={`/properties/${r.propertyId}`} className="text-primary hover:underline" onClick={(e) => e.stopPropagation()}>
              Open property
            </Link>
            {r.propertyCount > 1 && (
              <Link
                to={`/properties?q=${encodeURIComponent(r.ownerName || '')}`}
                onClick={(e) => e.stopPropagation()}
                className="w-fit whitespace-nowrap rounded-full bg-accent px-2 py-0.5 text-[11px] font-medium hover:underline"
                title="Show all properties of this owner"
              >
                {r.propertyCount} properties
              </Link>
            )}
          </span>
        ) : (
          <span className="text-muted-foreground">Not matched</span>
        ),
    },
  ];

  const tableSort: SortState = { key: COLUMN_FOR_SORT[sortKey], dir: sortDir };

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumbs={[{ label: 'Command Center', to: '/dashboard' }, { label: 'Inbox' }]}
        title="Inbox"
        description={`SmarterContact conversations. Last synced ${data?.lastSynced ? formatDate(data.lastSynced) : 'never'}. Replies are sent in SmarterContact.`}
        actions={
          <div className="flex items-center gap-2">
            {syncNote && <span role="status" className="text-xs text-muted-foreground">{syncNote}</span>}
            <button type="button" className="btn-secondary h-9 px-3" disabled={syncNow.isPending} onClick={() => syncNow.mutate()}>
              {syncNow.isPending ? 'Syncing…' : 'Sync now'}
            </button>
          </div>
        }
      />

      <div role="tablist" aria-label="Inbox folders" className="flex gap-1 overflow-x-auto border-b border-border [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {INBOX_FOLDER_OPTIONS.map((f, index) => {
          const active = f.key === folder;
          return (
            <button
              key={f.key}
              id={`inbox-tab-${f.key}`}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onKeyDown={(e) => onTabKey(e, index)}
              onClick={() => changeFolder(f.key)}
              className={`-mb-px flex shrink-0 items-center gap-2 border-b-2 px-3 py-2 text-sm ${
                active ? 'border-primary font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              {f.label}
              <span className="rounded-full bg-accent px-2 py-0.5 text-xs tabular-nums text-accent-foreground">
                {counts.data ? formatCount(counts.data[f.key]) : '…'}
              </span>
            </button>
          );
        })}
      </div>

      <div className={openRow ? 'grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_400px]' : ''}>
      <section role="tabpanel" aria-labelledby={`inbox-tab-${folder}`} className="card min-w-0 space-y-4 p-4">
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex min-w-[14rem] flex-1 flex-col gap-1.5 text-xs font-medium text-muted-foreground">
            Search name or phone
            <input
              type="search"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Name or phone number"
              className="field"
            />
          </label>
          <button type="button" className="btn-secondary h-9 px-3" onClick={() => setFilterOpen(true)}>
            Filters{activeCount > 0 ? ` (${activeCount})` : ''}
          </button>
          <button type="button" className="btn-secondary h-9 px-3" disabled={exporting || (total === 0 && selected.size === 0)} onClick={() => setExportOpen(true)}>
            {exporting ? 'Exporting…' : selected.size > 0 ? `Export ${formatCount(selected.size)} selected` : `Export ${formatCount(total)} matching`}
          </button>
          {exportOpen && (
            <ExportDialog
              title="Export conversations"
              description={
                selected.size > 0
                  ? `Exports the ${formatCount(selected.size)} selected conversations.`
                  : `Exports the ${formatCount(total)} conversations matching the current folder, search and filters.`
              }
              columns={EXPORT_COLUMNS.map((c) => ({ key: c.key, label: c.label }))}
              busy={exporting}
              error={exportError}
              onClose={() => setExportOpen(false)}
              onExport={runExport}
            />
          )}
        </div>

        {(chips.length > 0 || search) && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {chips.map((chip) => (
              <button
                key={chip.key}
                type="button"
                onClick={() => removeChip(chip.key)}
                className="inline-flex items-center gap-1 rounded-full bg-accent px-2.5 py-1 font-medium text-accent-foreground hover:opacity-80"
              >
                {chip.label} <span aria-label={`Remove ${chip.label}`}>✕</span>
              </button>
            ))}
            <button
              type="button"
              className="text-primary hover:underline"
              onClick={() => {
                setFilters(EMPTY_INBOX_FILTERS);
                setSearch('');
                setPage(1);
              }}
            >
              Clear all
            </button>
          </div>
        )}

        {exportError && (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400">
            {exportError}
          </p>
        )}

        {isError ? (
          <ErrorState message="The inbox could not be loaded." onRetry={() => refetch()} />
        ) : !isPending && total === 0 ? (
          <EmptyState
            title={debouncedSearch || activeCount > 0 ? 'No conversations match' : 'No conversations in this folder'}
            description={
              debouncedSearch || activeCount > 0
                ? 'Try a different search, or clear a filter.'
                : 'Conversations appear here after the SmarterContact sync runs, which happens every minute.'
            }
          />
        ) : (
          <>
          {labelError && (
            <div role="alert" className="mx-4 mt-3 rounded-[12px] border border-red-300 bg-red-50 px-4 py-3 text-[13px] text-red-800 dark:bg-red-950 dark:text-red-200">
              Labels were not saved: {labelError}
            </div>
          )}
          <DataTable<InboxRecord>
            caption="Inbox conversations"
            columns={columns}
            rows={rows}
            rowKey={(r) => r.contactId}
            onRowClick={(r) => setOpenRow(r)}
            isLoading={isPending}
            empty={null}
            server={{
              total,
              page,
              pageSize,
              sort: tableSort,
              onPageChange: setPage,
              onPageSizeChange: (size) => {
                setPageSize(size);
                setPage(1);
              },
              onSortChange: (next) => {
                const key = SORT_COLUMN[next.key];
                if (!key) return;
                setSortKey(key);
                setSortDir(next.dir);
                setPage(1);
              },
            }}
            selection={{
              selected: new Set(selected.keys()),
              onToggle: toggleRow,
              onTogglePage: togglePage,
              label: (r) => `Select ${r.name || formatPhone(r.phone)}`,
              onClear: () => setSelected(new Map()),
            }}
          />
          </>
        )}
      </section>
      {openRow && <ConversationPanel key={openRow.contactId} row={openRow} onClose={() => setOpenRow(null)} />}
      </div>

      {filterOpen && (
        <InboxFilterDialog
          value={filters}
          labelOptions={options.data?.labels ?? []}
          areaCodeOptions={options.data?.areaCodes ?? []}
          stateOptions={stateOptions}
          accountOptions={accountId ? [] : accounts}
          onClose={() => setFilterOpen(false)}
          onApply={(next) => {
            setFilters(next);
            setPage(1);
            setFilterOpen(false);
          }}
        />
      )}
    </div>
  );
}
