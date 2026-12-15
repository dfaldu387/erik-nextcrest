export interface PageResult {
  data: unknown;
  error: { message: string } | null;
  count?: number | null;
}

export interface PagedRowsOptions {
  pageSize?: number;
  concurrency?: number;
}

/**
 * Reads every row of a query in pages. The first page asks for the exact total, so the remaining pages can be read
 * at the same time (up to `concurrency` at once) instead of one after another. If the server does not return a total,
 * the pages are read one after another until a short page comes back.
 */
export async function fetchAllPages<T>(
  query: (range: [number, number], withCount: boolean) => PromiseLike<PageResult>,
  label: string,
  { pageSize = 1000, concurrency = 8 }: PagedRowsOptions = {},
): Promise<T[]> {
  const fail = (message: string) => new Error(`${label}: ${message}`);
  const first = await query([0, pageSize - 1], true);
  if (first.error) throw fail(first.error.message);
  const rows = [...((first.data as T[] | null) ?? [])];
  if (rows.length < pageSize) return rows;

  if (typeof first.count !== 'number') {
    // No total from the server: fall back to reading the pages in turn.
    for (let from = pageSize; ; from += pageSize) {
      const page = await query([from, from + pageSize - 1], false);
      if (page.error) throw fail(page.error.message);
      const data = (page.data as T[] | null) ?? [];
      rows.push(...data);
      if (data.length < pageSize) return rows;
    }
  }

  const starts: number[] = [];
  for (let from = pageSize; from < first.count; from += pageSize) starts.push(from);
  for (let i = 0; i < starts.length; i += concurrency) {
    const batch = await Promise.all(starts.slice(i, i + concurrency).map((from) => query([from, from + pageSize - 1], false)));
    for (const page of batch) {
      if (page.error) throw fail(page.error.message);
      rows.push(...(((page.data as T[] | null) ?? [])));
    }
  }
  return rows;
}
