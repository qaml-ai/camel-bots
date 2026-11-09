/** One scan and aggregation of stores. Preview generations stay separate and never join the live bot. */
export const STORAGE_TOTALS_SQL = `
  select regexp_replace(bot, '--g[0-9]+$', '') as bot,
    sum(bytes)::bigint as bytes, max(bytes)::bigint as largest
  from bot_snapshots group by 1`;
