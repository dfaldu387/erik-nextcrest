import { useQuery } from '@tanstack/react-query';
import { type Column, DataTable } from '@/components/ui/DataTable';
import { EmptyState, ErrorState } from '@/components/ui/States';
import { formatCount, formatTime } from '@/lib/format';
import { listUploadHistory, type UploadHistoryRow, type UploadKind } from '@/services/nextcrestData';

const KIND_LABEL: Record<UploadKind, string> = {
  property_import: 'Property purchase',
  smartercontact_history: 'SmarterContact history',
  marketing_platform: 'Other-platform marketing',
  skip_trace_file: 'Skip-trace file',
};

const COLUMNS: Column<UploadHistoryRow>[] = [
  {
    key: 'when',
    header: 'Uploaded',
    cell: (u) => <span className="whitespace-nowrap text-xs">{formatTime(u.createdAt)}</span>,
    sortValue: (u) => u.createdAt,
  },
  {
    key: 'kind',
    header: 'Kind',
    cell: (u) => <span className="whitespace-nowrap">{KIND_LABEL[u.kind] ?? u.kind}</span>,
    sortValue: (u) => u.kind,
    searchValue: (u) => KIND_LABEL[u.kind] ?? u.kind,
  },
  {
    key: 'file',
    header: 'File',
    cell: (u) => <span className="font-mono text-xs">{u.filename}</span>,
    sortValue: (u) => u.filename,
    searchValue: (u) => u.filename,
  },
  {
    key: 'source',
    header: 'Source',
    cell: (u) => <span>{u.source}</span>,
    sortValue: (u) => u.source,
    searchValue: (u) => u.source,
    hideBelow: 'md',
  },
  {
    key: 'tags',
    header: 'Tags',
    cell: (u) => <span className="text-xs text-muted-foreground">{u.tags.join(', ') || '—'}</span>,
    searchValue: (u) => u.tags.join(' '),
    hideBelow: 'md',
  },
  {
    key: 'rows',
    header: 'Rows',
    cell: (u) => <span className="tabular-nums">{formatCount(u.rowsTotal)}</span>,
    sortValue: (u) => u.rowsTotal,
  },
  {
    key: 'saved',
    header: 'Saved or matched',
    cell: (u) => <span className="tabular-nums">{formatCount(u.rowsSaved)}</span>,
    sortValue: (u) => u.rowsSaved,
    hideBelow: 'md',
  },
  {
    key: 'by',
    header: 'By',
    cell: (u) => <span className="text-xs text-muted-foreground">{u.user}</span>,
    sortValue: (u) => u.user,
    hideBelow: 'lg',
  },
];

// Every file ever saved, of every kind, in one list: where it came from, its tags, when and by whom.
export function UploadLog() {
  const uploads = useQuery({ queryKey: ['upload-history'], queryFn: () => listUploadHistory(), staleTime: 30_000 });
  return (
    <section aria-labelledby="upload-log-heading" className="card space-y-3 p-5">
      <div>
        <h2 id="upload-log-heading" className="text-base font-semibold">
          All uploads
        </h2>
        <p className="text-xs text-muted-foreground">Property purchases, SmarterContact history, other-platform marketing history and skip-trace files, in one list.</p>
      </div>
      {uploads.isError ? (
        <ErrorState message="The upload log could not be loaded." onRetry={() => uploads.refetch()} />
      ) : (
        <DataTable<UploadHistoryRow>
          caption="All uploads"
          isLoading={uploads.isPending}
          rows={uploads.data ?? []}
          rowKey={(u) => `${u.kind}:${u.refId}`}
          columns={COLUMNS}
          defaultSort={{ key: 'when', dir: 'desc' }}
          defaultPageSize={10}
          searchPlaceholder="Search file, source or tag"
          empty={<EmptyState title="No uploads yet" description="Every file you save appears here." />}
        />
      )}
    </section>
  );
}
