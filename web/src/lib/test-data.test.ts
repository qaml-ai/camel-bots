import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { askTestData, testDataKey, testDataQueryKey } from "./test-data";

// As the Test Data dialog reads (pages/bot/preview/test-data.tsx), with main.tsx's 15-second stale time: the tables, and
// the rows of the statement shown. The fake bot's data changes between reads, as a preview would change it.
function dialog() {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 15_000, retry: false, refetchOnWindowFocus: false } } });
  let count = 0;
  const reads = { tables: 0, rows: [] as string[] };
  const tables = new QueryObserver(client, { queryKey: testDataKey("b1"), queryFn: async () => (reads.tables++, { rows: count }) });
  tables.subscribe(() => {});
  let shown: string | null = null;
  const rowsOptions = (sql: string | null) => ({ queryKey: testDataQueryKey("b1", sql), queryFn: async () => (reads.rows.push(sql!), { count }), enabled: !!sql });
  const rows = new QueryObserver(client, rowsOptions(null));
  rows.subscribe(() => {});
  const show = async (sql: string) => {
    const asked = askTestData(client, "b1", sql, shown);
    if (!asked) return null;
    shown = asked;
    rows.setOptions(rowsOptions(asked));
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    return rows.getCurrentResult().data;
  };
  return { client, reads, show, changeData: (to: number) => (count = to), tablesResult: () => tables.getCurrentResult().data };
}

it("Run reads the same statement again, and the tables' counts with it (#214)", async () => {
  const { reads, show, changeData, tablesResult } = dialog();
  expect(await show("select count(*) from winners")).toEqual({ count: 0 });
  changeData(1);
  // The same text, and text that trims to it: each Run is a new read, within the stale time.
  expect(await show("select count(*) from winners")).toEqual({ count: 1 });
  changeData(2);
  expect(await show("  select count(*) from winners\n")).toEqual({ count: 2 });
  expect(reads.rows).toEqual(Array(3).fill("select count(*) from winners"));
  expect(tablesResult()).toEqual({ rows: 2 });
});

it("a statement asked before reads again when asked again, not from the cache", async () => {
  const { reads, show, changeData } = dialog();
  await show('select * from "giveaways" limit 50');
  await show("select 1");
  changeData(5);
  expect(await show('select * from "giveaways" limit 50')).toEqual({ count: 5 });
  expect(reads.rows).toEqual(['select * from "giveaways" limit 50', "select 1", 'select * from "giveaways" limit 50']);
});

it("blank text asks nothing", async () => {
  const { client, reads, show } = dialog();
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));
  const tables = reads.tables;
  expect(await show("  \n")).toBeNull();
  expect(reads.tables).toBe(tables);
  expect(reads.rows).toEqual([]);
});
