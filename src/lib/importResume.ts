// Deciding when an import has been interrupted, and what state it is left in.

/**
 * How long a batch may stay "processing" before it is called interrupted. An import saves progress to the batch as it
 * goes, but the batch has no "last activity" time, so age is what can be told. A large import takes minutes, so the limit
 * is generous. An import that is merely slow is safe to resume too: every step it repeats is idempotent.
 */
export const INTERRUPTED_AFTER_MS = 15 * 60_000;

export interface BatchState {
  id: string;
  status: 'processing' | 'completed' | 'completed_with_errors' | 'failed';
  created_at: string;
}

/**
 * True when the batch is still "processing" but nothing is working on it: it is older than INTERRUPTED_AFTER_MS and it is
 * not the batch this browser tab is saving right now (activeBatchId).
 */
export function isInterrupted(batch: BatchState, now: number, activeBatchId: string | null): boolean {
  if (batch.status !== 'processing') return false;
  if (batch.id === activeBatchId) return false;
  const started = Date.parse(batch.created_at);
  return Number.isFinite(started) && now - started > INTERRUPTED_AFTER_MS;
}

/** What an interrupted import is left with once it has been finished as far as it can be. */
export function finishedStatus(newRows: number, saved: number): 'completed' | 'completed_with_errors' | 'failed' {
  if (saved <= 0) return 'failed';
  return saved >= newRows ? 'completed' : 'completed_with_errors';
}
