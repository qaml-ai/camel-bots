// The node's parts on their own: cron, the outbound policy (against local servers), and schedules in Postgres.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CamelRunAi } from "../src/app/ai.ts";
import { commitReason } from "../src/app/dispatcher.ts";
import { nextCron, parseCron } from "../src/app/cron.ts";
import { Outbound } from "../src/app/outbound.ts";
import { migrate } from "../src/db.ts";
import { Schedules } from "../src/app/schedules.ts";
import { testDatabase } from "./storage-helpers.ts";

const at = (iso: string) => new Date(iso);
const next = (spec: string, after: string) => nextCron(parseCron(spec), at(after)).toISOString();

test("cron: fields, lists, ranges, steps and the either-day rule, in UTC", () => {
  assert.equal(next("0 9 * * *", "2026-10-07T08:59:30Z"), "2026-10-07T09:00:00.000Z");
  assert.equal(next("0 9 * * *", "2026-10-07T09:00:00Z"), "2026-10-08T09:00:00.000Z");
  assert.equal(next("*/15 * * * *", "2026-10-07T10:07:00Z"), "2026-10-07T10:15:00.000Z");
  assert.equal(next("30 8-10/2 * * 1-5", "2026-10-09T11:00:00Z"), "2026-10-12T08:30:00.000Z");
  assert.equal(next("0 0 29 2 *", "2026-03-01T00:00:00Z"), "2028-02-29T00:00:00.000Z");
  // Both day fields restricted: the 13th or a Friday, whichever comes first.
  assert.equal(next("0 12 13 * 5", "2026-10-07T00:00:00Z"), "2026-10-09T12:00:00.000Z");
  assert.equal(next("0 0 * * 7", "2026-10-07T00:00:00Z"), "2026-10-11T00:00:00.000Z");
  for (const bad of ["* * * *", "60 * * * *", "* * 0 * *", "a * * * *", "5-1 * * * *", "*/0 * * * *"]) assert.throws(() => parseCron(bad), /cron/i);
  assert.throws(() => nextCron(parseCron("0 0 31 2 *"), at("2026-01-01T00:00:00Z")), /never runs/);
});

async function serve(handler: Parameters<typeof createServer>[1]) {
  const server: Server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, close: () => { server.closeAllConnections(); server.close(); } };
}

test("outbound: https only, no credentials, no private, loopback, link-local or metadata addresses, literal or resolved", async () => {
  const outbound = new Outbound({ resolve: async host => host === "rebind.example" ? [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }] : [{ address: "169.254.169.254", family: 4 }] });
  const refused = async (url: string, pattern: RegExp) => assert.rejects(outbound.fetch("bot", url), pattern);
  await refused("http://example.com/", /Only https/);
  await refused("ftp://example.com/", /Only https/);
  await refused("https://user:pw@example.com/", /credentials/);
  await refused("https://127.0.0.1/", /127\.0\.0\.1 is a private/);
  await refused("https://169.254.169.254/latest/meta-data/", /private, local or reserved/);
  await refused("https://[::ffff:127.0.0.1]/", /private, local or reserved/);
  await refused("https://[fd00:ec2::254]/", /private, local or reserved/);
  await refused("https://2130706433/", /private, local or reserved/);
  await refused("https://metadata.internal/", /resolves to 169\.254\.169\.254/);
  // One internal address among a name's addresses blocks it.
  await refused("https://rebind.example/", /resolves to 10\.0\.0\.5/);
  await assert.rejects(outbound.fetch("bot", "https://example.com/", { method: "CONNECT" }), /fetch takes/);
});

test("outbound: connects to the address it checked, caps time, size and rate, and follows no redirects", async () => {
  const server = await serve((req, res) => {
    if (req.url === "/big") return res.end("x".repeat(2 * 1024 * 1024));
    if (req.url === "/slow") return;
    if (req.url === "/redirect") return res.writeHead(302, { location: "http://10.0.0.1/" }).end();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ host: req.headers.host, method: req.method }));
  });
  try {
    let lookups = 0;
    // The name resolves to the test server only on the first lookup: a second one (a connection resolving it again)
    // would get an internal address. The connection uses the first.
    const outbound = new Outbound({
      allowHttp: true, allow: ["127.0.0.1/32"], timeoutMs: 300, perMinute: 5,
      resolve: async () => lookups++ === 0 ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "10.9.9.9", family: 4 }],
    });
    const ok = await outbound.fetch("bot", `http://api.example:${server.port}/`, { method: "POST", body: "{}" });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body), { host: `api.example:${server.port}`, method: "POST" });
    assert.equal(lookups, 1);
    const direct = new Outbound({ allowHttp: true, allow: ["127.0.0.1/32"], timeoutMs: 300, perMinute: 3 });
    const base = `http://127.0.0.1:${server.port}`;
    assert.equal((await direct.fetch("bot", `${base}/redirect`)).status, 302);
    await assert.rejects(direct.fetch("bot", `${base}/big`), /over 1048576 bytes/);
    await assert.rejects(direct.fetch("bot", `${base}/slow`), /within 300 ms/);
    await assert.rejects(direct.fetch("bot", `${base}/`), /3 requests a minute/);
    // The rate is per bot.
    assert.equal((await direct.fetch("other", `${base}/`)).status, 200);
  } finally { server.close(); }
});

test("schedules: manifest ones sync on release, bots set their own, and due ones are claimed once", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  const schedules = new Schedules(db);
  const rows = async () => (await db.query("select name, source, cron, interval_ms from bot_schedules where bot = 'b' order by name")).rows
    .map(row => [row.name, row.source, row.cron ?? Number(row.interval_ms)]);

  await schedules.sync("b", { schedules: [{ name: "daily", every: "0 9 * * *" }, { name: "often", every: 60_000 }] });
  const daily = (await db.query("select next_at from bot_schedules where name = 'daily'")).rows[0].next_at;
  await schedules.every("b", "mine", 120_000);
  await assert.rejects(schedules.every("b", "daily", 60_000), /manifest/);
  await assert.rejects(schedules.every("b", "fast", 1_000), /every 60000/);
  await assert.rejects(schedules.every("b", "bad", "* *"), /five fields/);
  await assert.rejects(schedules.cancel("b", "daily"), /manifest/);
  // A release without "often" stops it; "daily" is unchanged, so it keeps its next time.
  await schedules.sync("b", { schedules: [{ name: "daily", every: "0 9 * * *" }] });
  assert.deepEqual(await rows(), [["daily", "manifest", "0 9 * * *"], ["mine", "dynamic", 120_000]]);
  assert.deepEqual((await db.query("select next_at from bot_schedules where name = 'daily'")).rows[0].next_at, daily);
  for (let i = 0; i < 24; i++) await schedules.every("b", `s${i}`, 60_000);
  await assert.rejects(schedules.every("b", "one-too-many", 60_000), /at most 25/);
  await schedules.cancel("b", "s0");
  await schedules.every("b", "one-too-many", 60_000);

  // Two nodes claiming at once share the due schedules between them, each once, and move them to their next time.
  await db.query("update bot_schedules set next_at = now() - interval '1 second'");
  const [first, second] = await Promise.all([schedules.claimDue(10), schedules.claimDue(10)]);
  const claimed = [...first, ...second].map(event => event.name);
  assert.equal(claimed.length, 20);
  assert.equal(new Set(claimed).size, 20);
  const third = await schedules.claimDue(100);
  assert.equal(third.length, 6);
  assert.deepEqual(await schedules.claimDue(100), []);
  assert.ok(third.every(event => event.kind === "schedule" && event.bot === "b" && event.channel === null));
});

test("ai: stateless runs (agents.run) without js_exec, JSON mode, and a daily spend cap per bot", async () => {
  // camelRun's /v1/runs as the SDK uses it: a create that waits, and, for a run still going, a get that waits more.
  const runs: Array<{ body: any; key: string | undefined; auth: string | undefined }> = [];
  const finished = (id: string, output: unknown) => ({ id, status: "completed", text: "{\"mood\":\"good\"}", output, error: null, usage: { costUsd: 0.35 }, toolCalls: [], toolErrors: [], sourceErrors: [], files: [], expiresAt: null });
  const server = await serve(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && /^\/v1\/runs\/run_\d+\?wait=/.test(req.url!)) return res.end(JSON.stringify(finished(req.url!.split("/")[3].split("?")[0], undefined)));
    const body = JSON.parse(text);
    runs.push({ body, key: req.headers["idempotency-key"] as string | undefined, auth: req.headers.authorization });
    const id = `run_${runs.length}`;
    res.end(JSON.stringify(body.input === "slow" ? { ...finished(id, undefined), status: "running", text: "", usage: null } : finished(id, body.output ? { mood: "good" } : undefined)));
  });
  try {
    const { pool } = await testDatabase();
    const db = pool();
    await migrate(db);
    const ai = new CamelRunAi({ db, url: `http://127.0.0.1:${server.port}`, apiKey: "k", dailyUsd: 1 });
    assert.deepEqual(await ai.run("b", { prompt: "how are you?", json: true, system: "Be brief" }), { text: "{\"mood\":\"good\"}", json: { mood: "good" } });
    assert.deepEqual(runs[0].body, {
      input: "how are you?", codeMode: false, spendLimit: { usd: 1 }, runLimits: { maxSeconds: 25 }, systemPrompt: "Be brief",
      output: { schema: { type: "object", additionalProperties: true } }, wait: true,
    });
    assert.equal(runs[0].auth, "Bearer k");
    assert.ok(runs[0].key);
    // The second run gets what is left of the day's budget, and one still running when its create answers is waited for.
    await ai.run("b", { messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }, { role: "user", content: "again" }] });
    assert.equal(runs[1].body.spendLimit.usd, 0.65);
    assert.equal(runs[1].body.input, "User: hi\n\nAssistant: hello\n\nUser: again");
    assert.deepEqual(await ai.run("b", { prompt: "slow" }), { text: "{\"mood\":\"good\"}" });
    assert.equal(runs[2].body.spendLimit.usd, 0.3);
    // Over the cap now: the next is refused before any run.
    await assert.rejects(ai.run("b", { prompt: "more" }), /used today's AI budget/);
    assert.equal(runs.length, 3);
    // Another bot has its own.
    await ai.run("c", { prompt: "hi" });
  } finally { server.close(); }
});

test("ai: a spend limit says which: the bot's daily budget, or camelRun's own (the tenant's monthly cap)", async () => {
  // Each create answers the next scripted response: a run stopped at a spend limit having spent `cost`, or a 402.
  const replies: Array<{ status: number; body: unknown }> = [];
  const stopped = (cost: number) => ({ status: 200, body: { id: "run_x", status: "failed", text: "", error: { code: "spend_limit", message: "The run reached its spend limit" }, usage: { costUsd: cost }, toolCalls: [], toolErrors: [], sourceErrors: [], files: [], expiresAt: null } });
  const server = await serve(async (req, res) => {
    for await (const _ of req);
    const reply = replies.shift()!;
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  const errors = console.error;
  console.error = () => {};
  try {
    const { pool } = await testDatabase();
    const db = pool();
    await migrate(db);
    const ai = new CamelRunAi({ db, url: `http://127.0.0.1:${server.port}`, apiKey: "k", dailyUsd: 1 });
    // Stopped having spent its whole budget: the bot's daily one.
    replies.push(stopped(1));
    await assert.rejects(ai.run("d", { prompt: "hi" }), /used today's AI budget/);
    // Stopped well short of it: the service's.
    replies.push(stopped(0.01));
    await assert.rejects(ai.run("s", { prompt: "hi" }), (e: Error) => /AI service's spending limit/.test(e.message) && !/today/.test(e.message));
    // Refused outright (402: the tenant at its cap): the service's.
    replies.push({ status: 402, body: { error: { code: "payment_required", message: "This tenant has reached its monthly spend limit of $1000.00" } } });
    await assert.rejects(ai.run("t", { prompt: "hi" }), /AI service's spending limit/);
  } finally { console.error = errors; server.close(); }
});

test("a failed commit's reason: what the bot's writes ran into is code, losing the bot is host", () => {
  const failed = (code?: string) => Object.assign(new Error("x"), code ? { code } : {});
  assert.deepEqual(["quota", "timeout", "refused", "ERR_SQLITE_ERROR", "lost_claim", undefined].map(code => commitReason(failed(code))), ["code", "code", "code", "code", "host", "host"]);
});
