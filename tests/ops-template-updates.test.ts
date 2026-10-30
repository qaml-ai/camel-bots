import { test } from "node:test";
import assert from "node:assert/strict";
import type { Db } from "../src/db.ts";
import type { TemplateUpdates } from "../src/templates/update.ts";
import { templateUpdatesReport, type TemplateUpdatesPage } from "../src/ops/template-updates-report.ts";

const row = (bot: string, wouldDo: "apply" | "notice", reasonCode: string): TemplateUpdatesPage["bots"][number] => ({
  bot, name: bot, state: wouldDo === "apply" ? "ready" : "blocked", reasonCode, reason: reasonCode,
  pending: [], files: [], wouldDo, why: reasonCode,
});

test("the CLI report reads all pages and combines bot lines, actions and repeated reasons for text and JSON", async () => {
  const pages: TemplateUpdatesPage[] = [
    { enabled: false, templatesVersion: 5, bots: [row("a", "apply", "ready"), row("b", "notice", "edited")], next: "b",
      totals: { byWouldDo: { apply: 1, notice: 1, nothing: 0 }, byReason: { ready: 1, edited: 1 } } },
    { enabled: false, templatesVersion: 5, bots: [row("c", "notice", "edited")], next: null,
      totals: { byWouldDo: { apply: 0, notice: 1, nothing: 0 }, byReason: { edited: 1 } } },
  ];
  const paths: string[] = [];
  const result = await templateUpdatesReport(async path => { paths.push(path); return pages[paths.length - 1]; });
  assert.deepEqual(paths, ["template-updates", "template-updates?after=b"]);
  assert.deepEqual(result.bots.map(bot => bot.bot), ["a", "b", "c"]);
  assert.deepEqual(result.totals, { byWouldDo: { apply: 1, notice: 2, nothing: 0 }, byReason: { ready: 1, edited: 2 } });
  assert.equal(result.enabled, false);
  assert.equal(result.templatesVersion, 5);
  assert.equal(result.next, null);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test("the CLI report keeps --bot on every page and encodes the filter and cursor", async () => {
  const paths: string[] = [], bot = "bot/with & spaces";
  const result = await templateUpdatesReport(async path => {
    paths.push(path);
    return { enabled: true, templatesVersion: 5, bots: [], next: paths.length === 1 ? "id/? &" : null,
      totals: { byWouldDo: { apply: 0, notice: 0, nothing: 0 }, byReason: {} } };
  }, bot);
  assert.equal(paths.length, 2);
  assert.equal(new URL(`https://bots.example/${paths[0]}`).searchParams.get("bot"), bot);
  const next = new URL(`https://bots.example/${paths[1]}`).searchParams;
  assert.equal(next.get("bot"), bot);
  assert.equal(next.get("after"), "id/? &");
  assert.deepEqual(result.bots, []);
  assert.equal(result.next, null);
});

test("the ops route forwards paging and filters, defaults to fifty, caps at two hundred and rejects invalid limits", async t => {
  const { opsHandler } = await import("../src/ops/api.ts");
  const dryRun = t.mock.fn(async (_options?: Parameters<TemplateUpdates["dryRun"]>[0]) => ({ bots: [], next: null }));
  const handler = opsHandler({
    db: { query: () => { throw new Error("Unexpected database access"); } } as unknown as Db,
    token: "test-ops", templateUpdates: { enabled: false, templatesVersion: 5, dryRun } as unknown as TemplateUpdates,
  });
  const request = async (query: string) => {
    const response = await handler(new Request(`https://bots.example/ops/template-updates${query}`, { headers: { authorization: "Bearer test-ops" } }));
    return response!;
  };
  assert.equal((await request("")).status, 200);
  assert.deepEqual(dryRun.mock.calls.at(-1)!.arguments[0], { assumeEnabled: true, limit: 50 });
  assert.equal((await request("?limit=2&after=a&bot=c")).status, 200);
  assert.deepEqual(dryRun.mock.calls.at(-1)!.arguments[0], { assumeEnabled: true, limit: 2, after: "a", bot: "c" });
  const capped = await request("?limit=201");
  assert.equal(capped.status, 200);
  assert.deepEqual(dryRun.mock.calls.at(-1)!.arguments[0], { assumeEnabled: true, limit: 200 });
  assert.deepEqual(await capped.json(), { enabled: false, templatesVersion: 5, bots: [],
    totals: { byWouldDo: { apply: 0, notice: 0, nothing: 0 }, byReason: {} }, next: null });
  const calls = dryRun.mock.callCount();
  for (const value of ["", "0", "-1", "1.5", "abc", "Infinity"]) {
    const response = await request(`?limit=${value}`);
    assert.equal(response.status, 400, value);
    assert.deepEqual(await response.json(), { error: "limit must be a positive integer" });
  }
  assert.equal(dryRun.mock.callCount(), calls, "invalid limits never start snapshot reads");
});
