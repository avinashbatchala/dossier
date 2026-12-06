/**
 * How many items one query asks about. A filter with a part per posting
 * takes two values for each (its source and id), three with the job agent's
 * dedupe key, and SQLite refuses a query with more than 999 (public 174).
 */
const BATCH = 250;

/** Runs `query` on `items` a batch at a time, one after another, and joins the rows each read. */
export async function inBatches<T, R>(items: readonly T[], query: (batch: T[]) => Promise<R[]>): Promise<R[]> {
  const rows: R[] = [];
  for (let start = 0; start < items.length; start += BATCH) rows.push(...(await query(items.slice(start, start + BATCH))));
  return rows;
}
