import type { QueryClient } from "@tanstack/react-query";

/** The query keys of a bot's test data: its tables, and each SELECT's rows under it. */
export const testDataKey = (botId: string) => ["bots", botId, "preview", "data"] as const;
export const testDataQueryKey = (botId: string, sql: string | null) => [...testDataKey(botId), sql] as const;

/**
 * Run (or a table's button) asks for `sql` while `shown` is on screen: everything read so far is out of date, since a
 * preview may have changed it. The tables' counts read again now, and so does the statement when it is the one shown;
 * any other statement, cached or not, reads when the dialog shows it. Returns the statement to show, or null for
 * blank text.
 */
export function askTestData(client: QueryClient, botId: string, sql: string, shown: string | null): string | null {
  const statement = sql.trim();
  if (!statement) return null;
  // Marked stale without refetching the shown statement's rows, which a different statement replaces on screen.
  void client.invalidateQueries({ queryKey: testDataKey(botId), refetchType: "none" });
  void client.refetchQueries({ queryKey: testDataKey(botId), exact: true, type: "active" });
  if (statement === shown) void client.refetchQueries({ queryKey: testDataQueryKey(botId, statement), exact: true, type: "active" });
  return statement;
}
