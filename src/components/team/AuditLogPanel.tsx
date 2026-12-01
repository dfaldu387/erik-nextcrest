import { useQuery } from '@tanstack/react-query';
import { EmptyState, ErrorState } from '@/components/ui/States';
import { formatTime } from '@/lib/format';
import { type AuditLogRow, listAuditLog } from '@/services/nextcrestData';

const ACTION_LABEL: Record<string, string> = {
  'import.started': 'Started an import',
  'import.completed': 'Finished an import',
  'import.completed_with_errors': 'Finished an import with errors',
  'import.failed': 'An import failed',
  'import.discarded': 'Discarded an import',
  'property.merged': 'Merged two properties',
  'user.role_changed': "Changed a person's role",
  'permission.changed': 'Changed a role permission',
  'marketing.imported': 'Uploaded marketing history',
  'export.csv': 'Downloaded a file',
  'export.exclusion': 'Exported a SmarterContact file',
  'skiptrace.ordered': 'Ordered a skip trace',
  'skiptrace.imported': 'Imported a skip-trace file',
  'skiptrace.synced': 'Loaded skip-trace results automatically',
};

// The facts that matter for a row, in one short line.
function summary(row: AuditLogRow): string {
  const a = row.after ?? {};
  const b = row.before ?? {};
  const bits: string[] = [];
  const add = (label: string, value: unknown) => {
    if (value !== undefined && value !== null && value !== '') bits.push(`${label} ${String(value)}`);
  };
  if (a.filename) bits.push(String(a.filename));
  add('platform', a.platform);
  add('owners', a.owners);
  add('rows', a.rows ?? a.total_rows);
  if (row.action === 'user.role_changed') bits.push(`${String(b.role ?? '?')} → ${String(a.role ?? '?')}`);
  if (row.action === 'permission.changed') bits.push(`${row.entityId ?? ''}: ${String(b.access ?? 'none')} → ${String(a.access ?? '?')}`);
  if (a.test_mode === true) bits.push('test run');
  return bits.join(' · ');
}

// The audit trail: who did what and when. Written by the database, so it cannot be skipped or edited. Admins and owners only.
export function AuditLogPanel() {
  const log = useQuery({ queryKey: ['audit-log'], queryFn: () => listAuditLog(100), staleTime: 30_000 });
  return (
    <section className="card p-5" aria-labelledby="audit-heading">
      <h2 id="audit-heading" className="text-base font-semibold">
        Audit log
      </h2>
      <p className="mb-4 text-xs text-muted-foreground">Imports, exports, merges, role changes, marketing uploads and skip-trace orders. Entries cannot be edited or deleted.</p>
      {log.isPending ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : log.isError ? (
        <ErrorState message="The audit log could not be loaded." onRetry={() => log.refetch()} />
      ) : log.data.length === 0 ? (
        <EmptyState title="Nothing logged yet" description="Actions are recorded from now on." />
      ) : (
        <ul className="divide-y divide-border">
          {log.data.map((row) => (
            <li key={row.id} className="flex flex-wrap items-start justify-between gap-2 py-2.5 text-sm">
              <div className="min-w-0">
                <p>
                  <span className="font-medium">{row.user}</span> <span className="text-muted-foreground">{ACTION_LABEL[row.action] ?? row.action}</span>
                </p>
                {summary(row) && <p className="truncate text-xs text-muted-foreground">{summary(row)}</p>}
              </div>
              <time className="shrink-0 text-xs text-muted-foreground" dateTime={row.at}>
                {formatTime(row.at)}
              </time>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
