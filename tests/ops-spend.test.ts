// camelBots' spend (src/ops/spend.ts, the ops tool `spend`) on a real node: Postgres, Discord faked at its REST boundary,
// camelRun at its HTTP API. camel-builder's spend is read from its daily spend limit as messages come and by the watcher
// before the next day resets it, each day once; camelRun's meter is kept per day; the days before are rebuilt from
// camel-builder's history; and the tool splits each day's total by what it went to, each dollar once, the rest "other".
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { CamelRun, CamelRunError } from "../src/app/camelrun.ts";
import { CHAT_PATH, userAgentKey } from "../src/api/builder.ts";
import { refreshExternal } from "../src/ops/watcher.ts";
import { SPEND_BACKFILL_KEY, USAGE_KEY, backfillBuilderSpend, backfillUsage, captureBuilderSpend, recordBuilderSpend, spendReport } from "../src/ops/spend.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const publicUrl = "https://bots.example";
// Miguel is the team's (OPS_MCP_USERS); Eve isn't.
const MIGUEL = { id: "300000000000000031", username: "miguel", global_name: "Miguel", avatar: null };
const EVE = { id: "300000000000000032", username: "eve", global_name: "Eve", avatar: null };
const PEOPLE: Record<string, typeof MIGUEL> = { miguel: MIGUEL, eve: EVE };

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new V8Exec({ prespawn: 0 });
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const who = (new URLSearchParams(String(req.body)).get("code") ?? "").split(":")[0];
    return { body: { access_token: `token-${who}`, refresh_token: `refresh-${who}`, expires_in: 3600 } };
  }
  const who = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
  if (req.path === "/users/@me" && who && PEOPLE[who]) return { body: PEOPLE[who] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "ops-spend-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  ops: { watch: false, mcpUsers: [MIGUEL.id] },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});
const base = node.url;
const operator = new CamelRun({ url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch });
const read = (agent: string, signal?: AbortSignal) => operator.agentSpent(agent, signal);

const signIn = async (who: string) => {
  const state = new URL((await fetch(`${base}/auth/discord`, { redirect: "manual" })).headers.get("location")!).searchParams.get("state")!;
  return (await fetch(`${base}/auth/discord/callback?code=${who}:${state}&state=${state}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0];
};
const miguel = await signIn("miguel");
const eve = await signIn("eve");
const post = (cookie: string, path: string, json?: unknown) => fetch(`${base}${path}`, {
  method: "POST", headers: { cookie, "x-requested-with": "fetch", origin: publicUrl, ...(json !== undefined ? { "content-type": "application/json" } : {}) },
  ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
});
const send = async (cookie: string, text: string) => {
  const response = await post(cookie, CHAT_PATH, { action: "send", text, clientId: `client-${randomBytes(6).toString("hex")}` });
  assert.equal(response.status, 200, await response.clone().text());
};
assert.ok((await post(eve, "/api/builder/session")).ok);
const eveAgent = () => camelRun.agent(userAgentKey(publicUrl, EVE.id))!;

/** Resolve once `predicate` holds, asking again every 20 ms (fails after `timeoutMs`). */
const eventually = async (predicate: () => Promise<boolean>, timeoutMs = 5000) => {
  for (const deadline = Date.now() + timeoutMs; !(await predicate()); await new Promise(resolve => setTimeout(resolve, 20))) {
    if (Date.now() > deadline) throw new Error("timed out");
  }
};
/** The UTC day `n` days back (YYYY-MM-DD), and the same in SQL. */
const dayAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const sqlDay = (n: number) => `((now() at time zone 'utc')::date - ${n})`;
/** builder_spend_daily's rows of `owner`, oldest first. */
const spendRows = async (owner: string) => (await db.query(
  "select to_char(day, 'YYYY-MM-DD') as day, usd::float8 as usd, source, closed from builder_spend_daily where owner = $1 order by day, agent", [owner])).rows;

test("camel-builder's spend is read as each message comes, and again before the next day's first message resets it: each day once, its highest reading", async () => {
  // The day's first message sets the limit afresh (counting from zero): nothing spent yet, nothing kept.
  await send(eve, "a dice bot");
  assert.deepEqual(eveAgent().spendLimit, { usd: 50, spent: 0 });
  // Its turn spent 30 cents: the next message reads it, and keeps it without being held up by the write.
  eveAgent().spendLimit!.spent = 0.3;
  await send(eve, "with a /roll command");
  await eventually(async () => (await spendRows(EVE.id)).length === 1);
  assert.deepEqual(await spendRows(EVE.id), [{ day: dayAgo(0), usd: 0.3, source: "limit", closed: false }]);

  // She is writing now: the watcher reads today's too (the turn that message started spent 20 cents more).
  eveAgent().spendLimit!.spent = 0.5;
  assert.deepEqual(await captureBuilderSpend(db, read, { delayMs: 0 }), { closed: 0, read: 1, failed: 0 });
  assert.deepEqual(await spendRows(EVE.id), [{ day: dayAgo(0), usd: 0.5, source: "limit", closed: false }]);

  // As if that was yesterday: her last turn before midnight spent 30 cents more, and nothing has reset it yet. The
  // watcher reads it once the day is over, and closes the day.
  await db.query(`update builder_agents set spend_day = spend_day - 1 where owner = $1`, [EVE.id]);
  await db.query(`update builder_spend_daily set day = day - 1 where owner = $1`, [EVE.id]);
  eveAgent().spendLimit!.spent = 0.8;
  assert.deepEqual(await captureBuilderSpend(db, read, { delayMs: 0 }), { closed: 1, read: 1, failed: 0 });
  assert.deepEqual(await spendRows(EVE.id), [{ day: dayAgo(1), usd: 0.8, source: "limit", closed: true }]);
  // Closed, it isn't read again; a lower reading never lowers a day (a day's total only grows).
  assert.deepEqual(await captureBuilderSpend(db, read, { delayMs: 0 }), { closed: 0, read: 0, failed: 0 });
  await recordBuilderSpend(db, EVE.id, eveAgent().id, dayAgo(1), 0.2);
  assert.equal((await spendRows(EVE.id))[0].usd, 0.8);

  // Today's first message resets her limit: a reading of yesterday taken after that counts for nothing, and today starts
  // from what today's limit counts.
  await send(eve, "and a /coin command");
  assert.equal(eveAgent().spendLimit!.spent, 0);
  await recordBuilderSpend(db, EVE.id, eveAgent().id, dayAgo(1), 5);
  eveAgent().spendLimit!.spent = 0.25;
  await captureBuilderSpend(db, read, { delayMs: 0 });
  assert.deepEqual(await spendRows(EVE.id), [
    { day: dayAgo(1), usd: 0.8, source: "limit", closed: true },
    { day: dayAgo(0), usd: 0.25, source: "limit", closed: false },
  ]);
  // A budget changed mid-day sets the limit again (counting from zero): what it counted before is kept in the day's.
  await db.query("update builder_agents set spend_usd = 1 where owner = $1", [EVE.id]);
  await send(eve, "and a /flip command");
  assert.equal(Number((await db.query("select spend_before from builder_agents where owner = $1", [EVE.id])).rows[0].spend_before), 0.25);
  eveAgent().spendLimit!.spent = 0.1;
  await send(eve, "thanks");
  await eventually(async () => (await spendRows(EVE.id))[1].usd === 0.35);
});

test("a chat across midnight keeps its last minutes on the day before: the new day's first message reads the limit before resetting it; a read that fails is skipped, never the message", async () => {
  // As if Eve's limit was set yesterday (10 cents under an earlier limit), read at 23:55 as a message came (60 cents),
  // and her turns until 00:01 brought it to 90 cents: nothing has read those since.
  await db.query("delete from builder_spend_daily where owner = $1", [EVE.id]);
  await db.query("update builder_agents set spend_day = spend_day - 1, spend_before = 0.1 where owner = $1", [EVE.id]);
  await recordBuilderSpend(db, EVE.id, eveAgent().id, dayAgo(1), 0.6);
  eveAgent().spendLimit!.spent = 0.9;
  await send(eve, "at 00:01, one more thing");
  assert.deepEqual(await spendRows(EVE.id), [{ day: dayAgo(1), usd: 1, source: "limit", closed: true }]);
  // Then reset for today, counting from zero.
  assert.equal(eveAgent().spendLimit!.spent, 0);
  assert.equal((await db.query("select to_char(spend_day, 'YYYY-MM-DD') as day from builder_agents where owner = $1", [EVE.id])).rows[0].day, dayAgo(0));

  // camelRun fails that read: the message goes on, the limit is still reset, and the day before's reading stands.
  await db.query("update builder_agents set spend_day = spend_day - 1 where owner = $1", [EVE.id]);
  eveAgent().spendLimit!.spent = 0.4;
  camelRun.fail("GET", new RegExp(`^/v1/agents/${eveAgent().id.replace(/[^\w-]/g, "\\$&")}$`));
  const logged: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.join(" "));
  try {
    await send(eve, "and another");
  } finally {
    console.error = error;
    camelRun.heal();
  }
  assert.ok(eveAgent().prompts.some(prompt => prompt.text === "and another"));
  assert.equal(eveAgent().spendLimit!.spent, 0);
  assert.match(logged.join("\n"), /builder_spend_close_skipped/);
  assert.deepEqual(await spendRows(EVE.id), [{ day: dayAgo(1), usd: 1, source: "limit", closed: true }]);
});

test("the watcher's reads: a blip closes nothing; an agent camelRun no longer has closes its day unread; a 429 or 5xx ends the round; a refusal closes the day after 3 days", async () => {
  // Bea's agent is gone (after a network blip); Cid's read is refused (403) on a day 5 days old; Dee's camelRun is busy
  // (503), then answers. (Eve isn't writing now.)
  await db.query("delete from builder_sends");
  for (const [id, name] of [["300000000000000041", "Bea"], ["300000000000000042", "Cid"], ["300000000000000043", "Dee"]]) {
    await db.query("insert into users (id, name) values ($1, $2)", [id, name]);
  }
  await db.query(`insert into builder_agents (owner, agent, setup, spend_day, spend_agent, spend_before) values
    ('300000000000000041', 'agent-bea', '[]', ${sqlDay(1)}, 'agent-bea', 0.1),
    ('300000000000000042', 'agent-cid', '[]', ${sqlDay(5)}, 'agent-cid', 0.2),
    ('300000000000000043', 'agent-dee', '[]', ${sqlDay(1)}, 'agent-dee', 0)`);
  await db.query("insert into builder_spend_daily (owner, day, agent, usd, source) values ('300000000000000043', $1, 'agent-dee', 0.4, 'limit')", [dayAgo(1)]);
  let dee: "busy" | "ok" = "busy";
  let bea: "blip" | "gone" = "blip";
  const reading = async (agent: string) => {
    if (agent === "agent-bea") { if (bea === "blip") throw new TypeError("fetch failed"); return null; }
    if (agent === "agent-cid") throw new CamelRunError(403, "forbidden");
    if (agent === "agent-dee") { if (dee === "busy") throw new CamelRunError(503, "busy"); return 0.6; }
    return read(agent);
  };
  const error = console.error;
  console.error = () => {};
  try {
    // A network blip (no status: a timeout reads the same) ends the round and closes nothing: never a day at $0.
    assert.deepEqual(await captureBuilderSpend(db, reading, { delayMs: 0 }), { closed: 0, read: 0, failed: 1 });
    for (const owner of ["300000000000000041", "300000000000000042"]) assert.deepEqual(await spendRows(owner), []);
    // Most recent first: Bea closed unread (what her earlier limit counted), Dee's 503 ends the round before Cid.
    bea = "gone";
    assert.deepEqual(await captureBuilderSpend(db, reading, { delayMs: 0 }), { closed: 1, read: 0, failed: 1 });
    assert.deepEqual(await spendRows("300000000000000041"), [{ day: dayAgo(1), usd: 0.1, source: "unread", closed: true }]);
    assert.deepEqual(await spendRows("300000000000000043"), [{ day: dayAgo(1), usd: 0.4, source: "limit", closed: false }]);
    assert.deepEqual(await spendRows("300000000000000042"), []);
    // The next round: Dee's read (her 60 cents), and Cid's day, refused and 5 days old, closed unread.
    dee = "ok";
    assert.deepEqual(await captureBuilderSpend(db, reading, { delayMs: 0 }), { closed: 2, read: 1, failed: 1 });
    assert.deepEqual(await spendRows("300000000000000043"), [{ day: dayAgo(1), usd: 0.6, source: "limit", closed: true }]);
    assert.deepEqual(await spendRows("300000000000000042"), [{ day: dayAgo(5), usd: 0.2, source: "unread", closed: true }]);
    // A reading after an unread close replaces it; an unread close never lowers a reading.
    await recordBuilderSpend(db, "300000000000000043", "agent-dee", dayAgo(1), 0, { closed: true, read: false });
    assert.equal((await spendRows("300000000000000043"))[0].usd, 0.6);
    // A drain stops it between reads.
    await db.query("update builder_spend_daily set closed = false where owner in ('300000000000000041', '300000000000000043')");
    const drain = new AbortController();
    drain.abort();
    assert.deepEqual(await captureBuilderSpend(db, reading, { delayMs: 0, signal: drain.signal }), { closed: 0, read: 0, failed: 0 });
  } finally {
    console.error = error;
  }
});

test("a failing spend write never fails the message: it goes to camel-builder, and the failure is logged", async () => {
  const logged: string[] = [];
  const error = console.error;
  await db.query("alter table builder_spend_daily add constraint refuse_all check (false) not valid");
  console.error = (...args: unknown[]) => void logged.push(args.join(" "));
  try {
    eveAgent().spendLimit!.spent = 0.2;
    await send(eve, "written or not");
    assert.ok(eveAgent().prompts.some(prompt => prompt.text === "written or not"));
    await eventually(async () => logged.some(line => /builder_spend_record_failed/.test(line)));
  } finally {
    console.error = error;
    await db.query("alter table builder_spend_daily drop constraint refuse_all");
  }
});

test("camelRun's meter: the month so far each round, the cap's reading first and on its own; a year once, apart; real days only, rows met twice summed", async () => {
  await db.query("delete from ops_state where key in ($1, 'camelrun_spend')", [USAGE_KEY]);
  const now = new Date("2026-10-12T12:00:00Z");
  const asked: number[] = [];
  const year = [
    { day: "2026-09-30", model: "anthropic/claude-sonnet-5", kind: "turn", cost: 4, platformCost: 4, responses: 10, input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 },
    { day: "2026-10-11", model: "anthropic/claude-sonnet-5", kind: "turn", cost: 2.5, platformCost: 2.5, responses: 5, input: 500, output: 50, cacheRead: 10, cacheWrite: 5 },
  ];
  let month = [
    { day: "2026-10-11", model: "anthropic/claude-sonnet-5", kind: "turn", cost: 2.5, platformCost: 2.5, responses: 5, input: 500, output: 50, cacheRead: 10, cacheWrite: 5 },
    { day: "2026-10-11", model: "openai/gpt-transcribe", kind: "transcription", cost: 0.25, responses: 2 },
    // The same day, model and kind twice: summed.
    { day: "2026-10-12", model: "anthropic/claude-sonnet-5", kind: "turn", cost: 0.6, responses: 1 },
    { day: "2026-10-12", model: "anthropic/claude-sonnet-5", kind: "turn", cost: 0.4, responses: 1 },
    // Not a real day: left out (Postgres would refuse it, and the whole write with it).
    { day: "2026-02-30", model: "anthropic/claude-sonnet-5", kind: "turn", cost: 9, responses: 1 },
  ];
  const usage = async (days: number) => { asked.push(days); return days > 31 ? year : month; };
  const reads = { usage, capUsd: 1000 };
  await refreshExternal(db, reads, now);
  const kept = async () => (await db.query("select to_char(day, 'YYYY-MM-DD') as day, model, kind, cost::float8 as cost, responses::int as responses from camelrun_usage_daily order by day, model")).rows;
  const state = async (key: string) => JSON.parse((await db.query("select value from ops_state where key = $1", [key])).rows[0].value);
  // Each round: the month so far (yesterday at least). The month's spend: October's days.
  assert.deepEqual(asked, [12]);
  assert.deepEqual(await state("camelrun_spend"), { month: "2026-10", spentUsd: 3.75, capUsd: 1000, at: now.toISOString() });
  assert.deepEqual((await kept()).map(row => [row.day, row.kind, row.cost, row.responses]), [["2026-10-11", "turn", 2.5, 5], ["2026-10-11", "transcription", 0.25, 2], ["2026-10-12", "turn", 1, 2]]);
  assert.equal((await state(USAGE_KEY)).from, "2026-10-01");

  // Once, apart (the watcher's background reads, a long read of its own): a year back; then never again.
  assert.equal(await backfillUsage(db, usage, now), true);
  assert.deepEqual(asked, [12, 365]);
  assert.equal((await state(USAGE_KEY)).from, "2025-10-13");
  assert.equal((await kept())[0].day, "2026-09-30");
  assert.equal(await backfillUsage(db, usage, now), false);
  assert.deepEqual(asked, [12, 365]);

  // Today's row grows, and is replaced; on the 1st, yesterday is read too.
  month = [{ day: "2026-10-12", model: "anthropic/claude-sonnet-5", kind: "turn", cost: 1.5, responses: 3 }];
  await refreshExternal(db, reads, now);
  assert.deepEqual((await kept()).at(-1), { day: "2026-10-12", model: "anthropic/claude-sonnet-5", kind: "turn", cost: 1.5, responses: 3 });
  await refreshExternal(db, reads, new Date("2026-11-01T00:10:00Z"));
  assert.equal(asked.at(-1), 2);

  // The cap's reading never waits on the new tables: keeping the rows fails, the month's spend is still read.
  const error = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => void logged.push(args.join(" "));
  await db.query("alter table camelrun_usage_daily add constraint refuse_all check (false) not valid");
  month = [{ day: "2026-10-12", model: "anthropic/claude-sonnet-5", kind: "turn", cost: 7, responses: 4 }];
  try { await refreshExternal(db, reads, now); }
  finally {
    console.error = error;
    await db.query("alter table camelrun_usage_daily drop constraint refuse_all");
  }
  assert.equal((await state("camelrun_spend")).spentUsd, 7);
  assert.match(logged.join("\n"), /ops_camelrun_usage_failed/);
  assert.equal((await kept()).at(-1).cost, 1.5);
  // A failed read keeps what was read.
  console.error = () => {};
  try { await refreshExternal(db, { usage: async () => { throw new Error("camelRun down"); } }, now); }
  finally { console.error = error; }
  assert.equal((await state("camelrun_spend")).spentUsd, 7);
  await db.query("delete from camelrun_usage_daily");
  await db.query("delete from ops_state where key in ($1, 'camelrun_spend')", [USAGE_KEY]);
});

test("camel-builder's days before they were read are rebuilt from its history: each priced response by its UTC day, a worker's by the day it reported, never over a day read or its counter's own", async () => {
  const ZOE = "300000000000000051";
  await db.query("insert into users (id, name) values ($1, 'Zoe')", [ZOE]);
  await db.query(`insert into builder_agents (owner, agent, setup, spend_day, spend_agent) values ($1, 'agent-zoe', '[]', ${sqlDay(2)}, 'agent-zoe')`, [ZOE]);
  // Day 5 was read from her counter (her last day before this release): it stays. Her counter's own day was closed with
  // no reading (camelRun said her agent was gone): history fills it in.
  await db.query("insert into builder_spend_daily (owner, day, agent, usd, source, closed) values ($1, $2, 'agent-zoe', 0.9, 'limit', true), ($1, $3, 'agent-zoe', 0, 'unread', true)",
    [ZOE, dayAgo(5), dayAgo(2)]);
  const at = (days: number, hour = 12) => Date.parse(`${dayAgo(days)}T${String(hour).padStart(2, "0")}:00:00Z`);
  const PRIVATE = "PRIVATE-PROMPT-TEXT";
  const history = [
    { role: "user", content: [{ type: "text", text: PRIVATE }], timestamp: at(5, 9) },
    { role: "assistant", content: [{ type: "text", text: PRIVATE }], usage: { cost: { total: 0.3 } }, timestamp: at(5, 10) },
    { role: "user", content: [{ type: "text", text: "next" }], timestamp: at(4, 9) },
    { role: "assistant", content: [], usage: { cost: { total: 0.1 } }, timestamp: at(4, 10) },
    { role: "assistant", content: [], usage: { cost: { total: 0.05 } }, timestamp: at(4, 11) },
    // An answer with no usage (an error) costs nothing; a worker's report says what it spent, with its images.
    { role: "assistant", content: [], stopReason: "error", timestamp: at(4, 12) },
    { role: "user", content: [{ type: "text", text: "done" }], source: { kind: "agent", agentId: "bot-worker-x", name: "bot-dice" }, metadata: { status: "completed", usage: { costUsd: 0.2, imageCostUsd: 0.01 } }, timestamp: at(3, 23) },
    // Her counter's day (read by the watcher) and today: never from history.
    { role: "assistant", content: [], usage: { cost: { total: 0.07 } }, timestamp: at(2, 8) },
    { role: "assistant", content: [], usage: { cost: { total: 0.04 } }, timestamp: Date.now() - 1000 },
  ];
  const histories: Pick<CamelRun, "history"> = {
    async history(agent, limit, _signal, before) {
      const messages = agent === "agent-zoe" ? history : [];
      // Paged as camelRun does: the newest `limit`, then the ones before.
      const end = before ?? messages.length, start = Math.max(0, end - limit);
      return { entries: messages.slice(start, end).map((message, offset) => ({ index: start + offset, message })), next: start > 0 ? start : null, total: messages.length };
    },
  };
  const log = console.log;
  const logged: string[] = [];
  console.log = (...args: unknown[]) => void logged.push(args.join(" "));
  try {
    const result = await backfillBuilderSpend(db, histories, { delayMs: 0, pageDelayMs: 0, pageSize: 3, node: "ops-spend-node" });
    assert.ok(result.state === "ran", JSON.stringify(result));
    assert.deepEqual({ ...result.counts, users: 0, pages: 0 }, { users: 0, days: 3, messages: 4, usd: 0.43, pages: 0, truncated: 0 });
    assert.deepEqual(await spendRows(ZOE), [
      { day: dayAgo(5), usd: 0.9, source: "limit", closed: true },
      { day: dayAgo(4), usd: 0.15, source: "history", closed: true },
      { day: dayAgo(3), usd: 0.21, source: "history", closed: true },
      { day: dayAgo(2), usd: 0.07, source: "history", closed: true },
    ]);
    // Once over, never again.
    assert.deepEqual(await backfillBuilderSpend(db, histories, { delayMs: 0 }), { state: "done" });
    const { rows: [event] } = await db.query("select detail from ops_events where kind = 'builder_spend_backfill'");
    assert.deepEqual({ ...event.detail, users: 0, pages: 0 }, { users: 0, days: 3, messages: 4, usd: 0.43, pages: 0, truncated: 0, gaveUp: 0 });
    // A reading of the counter replaces a rebuilt day, lower or not; an unread close never does.
    await db.query(`update builder_agents set spend_day = ${sqlDay(4)} where owner = $1`, [ZOE]);
    await recordBuilderSpend(db, ZOE, "agent-zoe", dayAgo(4), 0, { closed: true, read: false });
    assert.deepEqual((await spendRows(ZOE))[1], { day: dayAgo(4), usd: 0.15, source: "history", closed: true });
    await recordBuilderSpend(db, ZOE, "agent-zoe", dayAgo(4), 0.12, { closed: true });
    assert.deepEqual((await spendRows(ZOE))[1], { day: dayAgo(4), usd: 0.12, source: "limit", closed: true });
  } finally {
    console.log = log;
  }
  // Nothing anyone wrote is kept, nor logged.
  const { rows: kept } = await db.query("select t::text as row from builder_spend_daily t");
  assert.ok(!kept.some(row => row.row.includes(PRIVATE)));
  assert.ok(!logged.join("\n").includes(PRIVATE));
  assert.ok((await db.query("select value from ops_state where key = $1", [SPEND_BACKFILL_KEY])).rows[0].value.includes("done"));
});

test("spend: each dollar in one kind and the rest other (never below 0: over says so), unknown before the meter; the team apart unless asked; who and which bots; the month against the cap", async () => {
  await db.query("truncate builder_spend_daily, builder_preview_spend, bot_ai_spend, profiler_spend_daily, camelrun_usage_daily, builder_daily, bot_events");
  // camelRun's meter, read back to 3 days ago: before it, a day's total is unknown.
  await db.query(`insert into ops_state (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value`, [USAGE_KEY, JSON.stringify({ from: dayAgo(3), at: new Date().toISOString() })]);
  await db.query(`insert into ops_state (key, value) values ('camelrun_spend', $1) on conflict (key) do update set value = excluded.value`,
    [JSON.stringify({ month: new Date().toISOString().slice(0, 7), spentUsd: 12.34, capUsd: 1000, at: new Date().toISOString() })]);
  await db.query(`insert into camelrun_usage_daily (day, model, kind, cost) values
    (${sqlDay(3)}, 'anthropic/claude-sonnet-5', 'turn', 1.5), (${sqlDay(3)}, 'openai/gpt-6-luna', 'turn', 0.5),
    (${sqlDay(2)}, 'anthropic/claude-sonnet-5', 'turn', 1), (${sqlDay(1)}, 'anthropic/claude-sonnet-5', 'turn', 0.4), (${sqlDay(0)}, 'anthropic/claude-sonnet-5', 'turn', 3)`);
  // Eve's camel-builder (day 4 rebuilt from history, before the meter; day 3 on two agents, her first gone mid-day: they
  // add up), previews, and her bot's AI; Miguel's, the team's; a bot deleted since, whose spend stays; the profiler.
  await db.query(`insert into builder_spend_daily (owner, day, agent, usd, source) values ($1, ${sqlDay(4)}, 'a1', 0.4, 'history'), ($1, ${sqlDay(3)}, 'a1', 0.3, 'limit'),
    ($1, ${sqlDay(3)}, 'a2', 0.2, 'limit'), ($1, ${sqlDay(1)}, 'a2', 0.3, 'limit'), ($2, ${sqlDay(3)}, 'm1', 0.2, 'limit')`, [EVE.id, MIGUEL.id]);
  await db.query(`insert into builder_preview_spend (owner, day, usd) values ($1, ${sqlDay(3)}, 0.1), ($2, ${sqlDay(2)}, 0.05)`, [EVE.id, MIGUEL.id]);
  await db.query("insert into discord_bots (bot, name) values ('b0000000000000e01', 'mochi'), ('b0000000000000a01', 'teambot') on conflict do nothing");
  await db.query("insert into app_bots (bot, owner) values ('b0000000000000e01', $1), ('b0000000000000a01', $2) on conflict do nothing", [EVE.id, MIGUEL.id]);
  await db.query(`insert into bot_ai_spend (bot, day, usd) values ('b0000000000000e01', ${sqlDay(3)}, 0.3), ('b0000000000000e01', ${sqlDay(2)}, 0.25),
    ('b0000000000000a01', ${sqlDay(2)}, 0.1), ('b00000000000gone1', ${sqlDay(1)}, 0.2)`);
  await db.query(`insert into profiler_spend_daily (day, usd) values (${sqlDay(2)}, 0.02)`);
  // Who built and which bots were used in the window.
  await db.query(`insert into builder_daily (owner, day, source, messages) values ($1, ${sqlDay(1)}, 'web', 2), ($2, ${sqlDay(1)}, 'web', 1)`, [EVE.id, MIGUEL.id]);
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, at) values
    ('b0000000000000e01', 1, 'command', true, 5, 'n', now() - interval '1 day'), ('b0000000000000a01', 1, 'command', true, 5, 'n', now() - interval '1 day'),
    -- The deleted bot's AI at work (an agent's turn): in use too, as its AI spend is.
    ('b00000000000gone1', 1, 'agent', true, 5, 'n', now() - interval '1 day')`);

  const report = await spendReport(db, [MIGUEL.id], 7);
  const pick = (row: any) => [row.day, row.camelrun_usd, row.builder_usd, row.previews_usd, row.bots_usd, row.profiler_usd, row.team_usd, row.other_usd, row.over_usd];
  assert.deepEqual(report.rows.map(pick), [
    [dayAgo(6), null, 0, 0, 0, 0, 0, null, 0],
    [dayAgo(5), null, 0, 0, 0, 0, 0, null, 0],
    [dayAgo(4), null, 0.4, 0, 0, 0, 0, null, 0],
    // $2 in all: Eve's builder, previews and bot, and Miguel's 20 cents apart, as the team's; 90 cents we can't attribute.
    [dayAgo(3), 2, 0.5, 0.1, 0.3, 0, 0.2, 0.9, 0],
    [dayAgo(2), 1, 0, 0, 0.25, 0.02, 0.15, 0.58, 0],
    // Our records counted 10 cents more than camelRun's meter: other is 0, and over says so.
    [dayAgo(1), 0.4, 0.3, 0, 0.2, 0, 0, 0, 0.1],
    [dayAgo(0), 3, 0, 0, 0, 0, 0, 3, 0],
  ]);
  // Each dollar once: a known day's parts and other, less over, are its total.
  for (const row of report.rows.filter(entry => entry.camelrun_usd !== null)) {
    const parts = row.builder_usd + row.previews_usd + row.bots_usd + row.profiler_usd + row.team_usd + row.other_usd! - row.over_usd;
    assert.ok(Math.abs(parts - row.camelrun_usd!) < 1e-9, `${row.day}: ${parts} of ${row.camelrun_usd}`);
  }
  assert.deepEqual(report.people, [{ id: EVE.id, name: "Eve", team: false, builder_usd: 1.2, previews_usd: 0.1, bots_usd: 0.55, total_usd: 1.85 }]);
  assert.deepEqual(report.bots, [
    { id: "b0000000000000e01", name: "mochi", owner: "Eve", owner_id: EVE.id, team: false, deleted: false, usd: 0.55, days: 2 },
    { id: "b00000000000gone1", name: null, owner: null, owner_id: null, team: false, deleted: true, usd: 0.2, days: 1 },
  ]);
  const { summary } = report;
  assert.deepEqual(summary.window, {
    days: 7, camelrun_usd: 6.4, camelrun_days: 4, builder_usd: 1.2, previews_usd: 0.1, bots_usd: 0.75, profiler_usd: 0.02, team_usd: 0.35, other_usd: 4.48, over_usd: 0.1,
  });
  assert.deepEqual([summary.active_builders, summary.per_active_builder_usd, summary.bots_used, summary.per_bot_used_usd], [1, 1.3, 2, 0.375]);
  // The month: camelRun's reading against its cap, at the 3 full days the meter knows ($1.40 / 3 a day... $3.40 / 3).
  assert.deepEqual([summary.month_spent_usd, summary.cap_usd, summary.cap_share, summary.rate_days, summary.daily_rate_usd], [12.34, 1000, 0.0123, 3, 1.1333]);
  assert.ok(Math.abs(summary.projected_month_usd! - (12.34 + (3.4 / 3) * summary.days_left)) < 0.01, String(summary.projected_month_usd));
  assert.deepEqual([summary.camelrun_known_from, summary.builder_read_from, summary.builder_rebuilt_from, summary.builder_rebuilt, summary.team_included],
    [dayAgo(3), (await db.query("select value from ops_state where key = 'spend_capture_from'")).rows[0].value, dayAgo(4), "done", false]);

  // The team counted in: Miguel's in camel-builder, previews and bots, and listed; the days' totals the same.
  const all = await spendReport(db, [MIGUEL.id], 7, true);
  assert.deepEqual(all.rows.map(pick).slice(3, 5), [[dayAgo(3), 2, 0.7, 0.1, 0.3, 0, 0, 0.9, 0], [dayAgo(2), 1, 0, 0.05, 0.35, 0.02, 0, 0.58, 0]]);
  assert.deepEqual(all.people.map(person => [person.name, person.team, person.total_usd]), [["Eve", false, 1.85], ["Miguel", true, 0.35]]);
  assert.deepEqual(all.bots.map(bot => [bot.name, bot.team, bot.usd]), [["mochi", false, 0.55], [null, false, 0.2], ["teambot", true, 0.1]]);
  assert.deepEqual([all.summary.active_builders, all.summary.bots_used, all.summary.window.team_usd, all.summary.team_included], [2, 3, 0, true]);

  // The same over GET /api/ops/spend, for the team's session: `team` from the query, its limits.
  const get = (path: string) => fetch(`${base}${path}`, { headers: { cookie: miguel } });
  const viaPage = await (await get("/api/ops/spend?days=7&team=true")).json();
  assert.deepEqual(viaPage.rows, all.rows);
  assert.deepEqual(viaPage.people, all.people);
  assert.equal(viaPage.summary.team_included, true);
  assert.equal((await (await get("/api/ops/spend?days=7")).json()).summary.team_included, false);
  for (const bad of ["/api/ops/spend?days=91", "/api/ops/spend?days=0", "/api/ops/spend?team=yes"]) assert.equal((await get(bad)).status, 400, bad);
  assert.equal((await fetch(`${base}/api/ops/spend`, { headers: { cookie: eve } })).status, 403);
});

test("spend before anything was read: every day unknown, nothing attributed, no projection", async () => {
  await db.query("truncate builder_spend_daily, builder_preview_spend, bot_ai_spend, profiler_spend_daily, camelrun_usage_daily");
  await db.query("delete from ops_state where key in ($1, 'camelrun_spend', $2)", [USAGE_KEY, SPEND_BACKFILL_KEY]);
  const report = await spendReport(db, [MIGUEL.id], 30);
  assert.equal(report.rows.length, 30);
  assert.equal(report.rows.at(-1)!.day, dayAgo(0));
  assert.ok(report.rows.every(row => row.camelrun_usd === null && row.other_usd === null && row.builder_usd === 0));
  assert.deepEqual([report.people, report.bots], [[], []]);
  const { summary } = report;
  assert.deepEqual([summary.month_spent_usd, summary.cap_usd, summary.daily_rate_usd, summary.projected_month_usd, summary.camelrun_known_from, summary.builder_rebuilt],
    [null, null, null, null, null, "not_started"]);
});
