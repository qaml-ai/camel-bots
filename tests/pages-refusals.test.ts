import assert from "node:assert/strict";
import { test } from "node:test";
import { Bots, recordPageRefusals } from "../src/api/bots.ts";
import { opsEvent } from "../src/ops/events.ts";
import { testDatabase } from "./storage-helpers.ts";

const problems = [
  { code: "unknown_part", part: "Meter", message: "private words", file: "ui/private.tsx", line: 9 },
  { code: "unknown_prop", part: "Field", prop: "Wrong", message: "private value" },
  { message: "plain problem" }, { code: "compute", message: "no part" }, { part: "Text", message: "no code" },
];

test("page refusals keep only code, part and prop with the bot, ignoring plain problems", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await recordPageRefusals(db, "refused-bot", problems);
  const { rows } = await db.query("select subject, detail from ops_events where kind = 'page_refused' order by detail->>'code'");
  assert.deepEqual(rows, [
    { subject: "refused-bot", detail: { code: "unknown_part", part: "Meter" } },
    { subject: "refused-bot", detail: { code: "unknown_prop", part: "Field", prop: "Wrong" } },
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /private|message|file|line/);
});

test("check and release record page refusals, while a check without a bot records nothing", async () => {
  const recorded: unknown[][] = [];
  const api = Object.create(Bots.prototype) as any;
  api.deps = { db: { query: async (_sql: string, values: unknown[]) => { recorded.push(values); return { rows: [] }; } } };
  api.bundle = async () => ({ ok: false, problems });
  api.botWarnings = async () => [];
  const draft = { files: {}, problems: [], ignored: [] };
  await api.checkDraft(draft);
  assert.equal(recorded.length, 0);
  await api.check("checked-bot", draft);
  assert.deepEqual(recorded.map(values => values.slice(0, 2)), [["page_refused", "checked-bot"], ["page_refused", "checked-bot"]]);
  recorded.length = 0;
  await assert.rejects(api.prepareRelease("released-bot", {}, {}), (error: any) => error.code === "draft_invalid");
  assert.deepEqual(recorded.map(values => values.slice(0, 2)), [["page_refused", "released-bot"], ["page_refused", "released-bot"]]);
});

test("a builder looping on page checks gets 60 events a minute and leaves room for other kinds", async t => {
  const now = Date.now() + 120_000;
  t.mock.method(Date, "now", () => now);
  const kinds: string[] = [];
  const db = { query: async (_sql: string, values: unknown[]) => { kinds.push(values[0] as string); return { rows: [] }; } } as any;
  await recordPageRefusals(db, "loop", Array.from({ length: 100 }, () => problems[0]));
  assert.equal(kinds.length, 60);
  await opsEvent(db, "http_5xx", null);
  assert.equal(kinds.at(-1), "http_5xx");
});
