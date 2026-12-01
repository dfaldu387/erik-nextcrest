// Helpers for listing Land Portal's skip-trace jobs in the app. Pure functions.

// Land Portal's list has no file name field. It appears only in the download link's path, for example
// ".../AL%20Baldwin%2007_26%2010YR_traced_data.csv?X-Amz-...". This returns "AL Baldwin 07_26 10YR", or null with no link.
export function fileNameFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const last = path.split('/').filter(Boolean).pop();
  if (!last) return null;
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    // keep the raw segment
  }
  const cleaned = name.replace(/\.(csv|xlsx)$/i, '').replace(/_traced_data$/i, '').trim();
  return cleaned || null;
}

export type JobLoadState = 'loaded' | 'handled' | 'waiting' | 'not_ready';

// Where a Land Portal job stands in our database.
//   loaded     its results are saved (owners > 0)
//   handled    the sync read it, but nothing could be matched to an owner (or it was skipped)
//   waiting    completed at Land Portal and not loaded yet; the next scheduled run takes it
//   not_ready  still running, paused, stopped or failed at Land Portal
export function jobLoadState(status: string, ownersLoaded: number, syncStatus: 'loaded' | 'skipped' | 'failed' | undefined): JobLoadState {
  if (ownersLoaded > 0) return 'loaded';
  if (status !== 'completed') return 'not_ready';
  if (syncStatus === 'loaded' || syncStatus === 'skipped') return 'handled';
  return 'waiting';
}
