// Timing of the import stages, written to the browser console as "[import timing] ...", so a slow import can be traced to
// the stage behind it. Only measures; it never changes what the import does.

/** Runs `work`, logs how long it took, and returns its result. Logs the time also when `work` throws. */
export async function timed<T>(stage: string, work: () => Promise<T> | T, detail?: () => string): Promise<T> {
  const began = performance.now();
  try {
    return await work();
  } finally {
    const ms = Math.round(performance.now() - began);
    let extra = '';
    try {
      extra = detail ? ` (${detail()})` : '';
    } catch {
      // The detail is only a label; a failure to build it must not hide the real result or error.
    }
    console.info(`[import timing] ${stage}: ${ms} ms${extra}`);
  }
}

/** "12,345 rows/s", or an empty string when the time is too short to give a meaningful rate. */
export function ratePerSecond(rows: number, ms: number): string {
  if (ms < 50 || rows <= 0) return '';
  return `${Math.round((rows / ms) * 1000).toLocaleString('en-US')} rows/s`;
}
