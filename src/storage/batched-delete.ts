import type pg from "pg";

/** Rows one prune statement removes at most: one invocation never holds long locks or runs one huge statement. */
export const PRUNE_BATCH = 5_000;
/** How long one prune loops before the rest waits for the next run. */
export const PRUNE_BUDGET_MS = 20_000;

/**
 * Removes rows of `table` matching `where` in statements of at most `batch` rows, looping until none are left or
 * `budgetMs` has passed (the rest goes next run). `where` names the table `s`; `$1…` are `params`. Returns the count.
 */
export async function deleteBatched(
  db: Pick<pg.Pool, "query">,
  table: string,
  where: string,
  params: unknown[] = [],
  options: { batch?: number; budgetMs?: number } = {},
): Promise<number> {
  const batch = options.batch ?? PRUNE_BATCH;
  const deadline = Date.now() + (options.budgetMs ?? PRUNE_BUDGET_MS);
  const limit = `$${params.length + 1}`;
  let total = 0;
  for (;;) {
    const { rowCount } = await db.query(
      `delete from ${table} t where t.ctid in (select s.ctid from ${table} s where ${where} limit ${limit})`,
      [...params, batch],
    );
    const n = rowCount ?? 0;
    total += n;
    if (n < batch || Date.now() >= deadline) return total;
  }
}
