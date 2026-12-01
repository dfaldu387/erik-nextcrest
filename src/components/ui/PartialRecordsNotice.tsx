import { formatCount } from '@/lib/format';

// Shown on a page that displays records while the full list is still loading in chunks.
export function PartialRecordsNotice({ loaded }: { loaded: number }) {
  return (
    <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
      Still loading records: {formatCount(loaded)} so far. These figures update as more arrive.
    </p>
  );
}
