// camelRun's end-user credits (src/app/credits.ts), with camelRun faked at its HTTP API (tests/camelrun.ts, which keeps
// end users' allowances, holds and ledger as camelRun does): ctx.ai and images (each call naming its end user and
// bucket, concurrent calls refused at the line); the settings a node gives camelRun, and an operator's off kept off;
// and on a node, camel-builder's agent, its messages refused once the day is used, its budget, and the operator's
// budget view.
import { test, after } from "node:test";
import type { EndUser } from "@camelai/run";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { AiCallStats, CamelRunAi, DECIDE_TOO_SLOW, DECIDE_UNAVAILABLE, HEAL_BUDGET_USED } from "../src/app/ai.ts";
import { EndUserCredits, creditResumed, decideBucket, guestBucket, bucketOfAgent, bucketSpent, refusedAtStart, creditRefused, creditStopped } from "../src/app/credits.ts";
import { BotAgents, dailyLimit } from "../src/app/agents.ts";
import { startCredits } from "../src/app/node.ts";
import { turnEnd } from "../src/app/turns.ts";
import { detect } from "../src/ops/watcher.ts";
import type { Versions } from "../src/app/versions.ts";
import type { BotEvent, BotManifest, DecisionQuestion } from "../src/types.ts";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { CHAT_PATH, userAgentKey } from "../src/api/builder.ts";
import { captureBuilderSpend, creditBuilderSpent } from "../src/ops/spend.ts";
import { migrate } from "../src/db.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const camelRun = await fakeCamelRun();
const { pool } = await testDatabase();
const db = pool();
await migrate(db);
after(() => camelRun.close());

const creditsOf = (options: Partial<ConstructorParameters<typeof EndUserCredits>[0]> = {}) =>
  new EndUserCredits({ db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, builderDailyUsd: 10, botDailyUsd: 1, triageDailyUsd: 10, ...options });
const spent = async (bot: string) => Number((await db.query("select usd from bot_ai_spend where bot = $1 and day = (now() at time zone 'utc')::date", [bot])).rows[0]?.usd ?? 0);
const decideSpent = async (bot: string) => Number((await db.query("select decide_usd from bot_ai_spend where bot = $1 and day = (now() at time zone 'utc')::date", [bot])).rows[0]?.decide_usd ?? 0);
const quiet = async <T>(work: () => Promise<T>): Promise<T> => {
  const errors = console.error;
  console.error = () => {};
  try { return await work(); } finally { console.error = errors; }
};

test("decide allowances are independent of owner overrides and cannot spend paid balance", () => {
  assert.equal(creditsOf().allowances()["decide:*"], 250_000);
  assert.equal(creditsOf({ decideDailyUsd: 0.4 }).allowances()["decide:*"], 400_000);
  assert.equal(creditsOf({ decideDailyUsd: 0 }).allowances()["decide:*"], 0);
  assert.equal(creditsOf({ paid: true }).paidSettings().bucketLimits["decide:*"], 0);
  assert.equal(decideBucket("Camel_12-bot"), "decide:Camel_12-bot");
  assert.equal(decideBucket("b".repeat(93)).length, 100);
  const long = "b".repeat(128);
  assert.match(decideBucket(long), /^decide:sha256:[a-f0-9]{64}$/);
  assert.equal(decideBucket(long), decideBucket(long));
  assert.notEqual(decideBucket(long), decideBucket(long.slice(0, -1)));
});

test("a node's settings: the allowances from config, people's own bots' budgets, and an operator's off left off", async () => {
  await db.query("insert into users (id, name, ai_daily_usd) values ('rich', 'Rich', 5), ('plain', 'Plain', null)");
  const credits = creditsOf({ builderDailyUsd: 50 });
  await credits.configure();
  assert.deepEqual([camelRun.credits.settings.enabled, camelRun.credits.settings.allowances], [true, { builder: 50_000_000, "bot:*": 1_000_000, "decide:*": 250_000, "guest:*": 1_000_000, triage: 10_000_000, heal: 20_000_000, "*": 0 }]);
  assert.deepEqual(camelRun.endUser("rich").allowances, { "bot:*": 5_000_000 });
  assert.deepEqual(camelRun.endUser("plain").allowances, {});
  // Given back everyone's (scripts/ops.ts budget <user> default).
  await db.query("update users set ai_daily_usd=null where id='rich'");
  await credits.applyAllowances("rich");
  assert.deepEqual(camelRun.endUser("rich").allowances, {});

  // The rollback: an operator turned the tenant's metering off. A node starting keeps it off, its allowances brought
  // up to date all the same.
  camelRun.credits.settings.enabled = false;
  assert.deepEqual(await quiet(() => creditsOf({ builderDailyUsd: 20 }).configure()), { paused: true });
  assert.deepEqual([camelRun.credits.settings.enabled, camelRun.credits.settings.allowances.builder], [false, 20_000_000]);
  // Turned back on there, it stays on.
  camelRun.credits.settings.enabled = true;
  assert.deepEqual(await creditsOf().configure(), { paused: false });
  assert.equal(camelRun.credits.settings.enabled, true);
  await db.query("delete from users where id in ('rich', 'plain')");
});

test("ctx.ai: the owner's bot bucket, camelRun's day; two calls at once are refused at the line", async () => {
  await creditsOf().configure();
  await db.query("insert into users (id, name) values ('ana', 'Ana')");
  await db.query("insert into app_bots (bot, owner) values ('on-bot', 'ana'), ('other-bot', 'ana')");
  // bot_ai_spend says the day is used: it is only the dashboard's record.
  await db.query("insert into bot_ai_spend (bot, day, usd) values ('on-bot', (now() at time zone 'utc')::date, 5)");
  camelRun.settings.runCostUsd = 0.6;
  camelRun.credits.runMs = 100;
  const ai = new CamelRunAi({ db, url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1, previewDailyUsd: 10 });

  // Two at once: the first holds its $0.60 of the bot's $1, the second what is left ($0.40), and is cut there.
  const both = await quiet(() => Promise.allSettled([ai.run("on-bot", { prompt: "one" }), ai.run("on-bot", { prompt: "two" })]));
  const [first, second] = camelRun.runs.slice(-2);
  for (const body of [first, second]) assert.deepEqual([body.subject, body.bucket, body.spendLimit], ["ana", "bot:on-bot", undefined]);
  assert.deepEqual(both.map(result => result.status).sort(), ["fulfilled", "rejected"]);
  const refused = both.find(result => result.status === "rejected") as PromiseRejectedResult;
  assert.equal(refused.reason.limit, "day");
  assert.match(refused.reason.message, /^This bot has used today's AI budget; it resets at midnight UTC$/);
  const day = () => camelRun.endUser("ana").spent["bot:on-bot"];
  assert.equal(day(), 1_000_000, "charged to the line, never past it");
  // Recorded for the dashboard all the same.
  assert.equal(await spent("on-bot"), 6);

  // Used up: the next is refused before it runs (402 END_USER_CREDIT), with the same words, and not tried on another model.
  // (Asked of camelRun: the bot's mark from the refusal above taken off, as a change of Ana's credit would.)
  await creditResumed(db, "ana");
  const fallback = new CamelRunAi({ db, url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1, fallbackModel: "other/model" });
  const asked = camelRun.runs.length;
  await assert.rejects(quiet(() => fallback.run("on-bot", { prompt: "more" })), /This bot has used today's AI budget/);
  assert.equal(camelRun.runs.length, asked + 1);
  // Another bot of the same owner has its own day.
  camelRun.credits.runMs = 0;
  assert.deepEqual(await ai.run("other-bot", { prompt: "hi" }), { text: "answered: hi" });
  assert.equal(camelRun.endUser("ana").spent["bot:other-bot"], 600_000);

  // Images: the bucket named, and refused in the same words once the day is used.
  const image = await ai.image("other-bot", { prompt: "a camel" });
  assert.ok(image.data.byteLength > 0);
  assert.deepEqual([camelRun.images.at(-1).subject, camelRun.images.at(-1).bucket], ["ana", "bot:other-bot"]);
  await assert.rejects(quiet(() => ai.image("on-bot", { prompt: "a camel" })), { message: dailyLimit(1), limit: "day" });

  // A bot with nobody owning it is its own end user.
  await ai.run("orphan-bot", { prompt: "hi" });
  assert.deepEqual([camelRun.runs.at(-1).subject, camelRun.runs.at(-1).bucket], ["bot:orphan-bot", "bot:orphan-bot"]);

  // A preview's come out of its owner's camel-builder bucket, never the bot's; told so once it's used.
  const heard: number[] = [];
  const preview = { bot: "on-bot", preview: { owner: "ana" }, spent: (usd: number) => heard.push(usd) };
  await ai.run(preview, { prompt: "try it" });
  assert.deepEqual([camelRun.runs.at(-1).subject, camelRun.runs.at(-1).bucket, camelRun.runs.at(-1).spendLimit], ["ana", "builder", undefined]);
  assert.deepEqual(heard, [0.6]);
  camelRun.endUser("ana").spent.builder = 10_000_000;
  await assert.rejects(quiet(() => ai.run(preview, { prompt: "more" })), /camel-builder's own daily limit \(separate from your bots' AI budget\), which pays for AI in previews, is used up/);
  await assert.rejects(ai.run({ bot: "on-bot", preview: { owner: "" } }, { prompt: "x" }), /AI is not available in previews here/);
});

test("ctx.decide: camelRun's decisions on its own allowance, then the bot's wallet, one state or a batch, its cost on the bot's day; refused once the day is used; previews on camel-builder's; a heal within the attempt", async () => {
  await creditsOf().configure();
  await db.query("insert into users (id, name) values ('dee', 'Dee')");
  await db.query("insert into app_bots (bot, owner) values ('mod-bot', 'dee')");
  camelRun.settings.decisionCostUsd = 0.25;
  const stats = new AiCallStats();
  const ai = new CamelRunAi({ db, url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1, previewDailyUsd: 10, stats });
  const questions = {
    spam: { type: "noul", instructions: "This message is spam." },
    topic: { type: "choice", instructions: "The topic.", criteria: { billing: "payments", other: "" } },
  } satisfies Record<string, DecisionQuestion>;

  // Decisions still work after the ordinary bot day is spent.
  camelRun.endUser("dee").spent["bot:mod-bot"] = 1_000_000;
  // One state: camelRun's strict body (the fake refuses any other field), the decide bucket, its answers as given.
  assert.deepEqual(await ai.decide("mod-bot", { state: "buy spam", questions }, { deadline: Date.now() + 25_000 }), { answers: {
    spam: { type: "noul", noul: 0.97 }, topic: { type: "choice", choice: "billing", confidence: 0.9, probabilities: { billing: 0.9, other: 0.1 } },
  } });
  assert.deepEqual(camelRun.decisions.at(-1), { state: "buy spam", questions, context: { bot: "mod-bot" }, subject: "dee", bucket: "decide:mod-bot" });
  assert.deepEqual([await spent("mod-bot"), await decideSpent("mod-bot")], [0.25, 0.25]);
  camelRun.endUser("dee").spent["bot:mod-bot"] = 0;
  // A batch: results in order; its cost (two states) on the bot's day, camelRun's and the dashboard's.
  const { results } = await ai.decide("mod-bot", { items: [{ state: "hello", questions }, { state: { text: "spam" }, questions }] }) as { results: any[] };
  assert.deepEqual(results.map(result => result.answers.spam.noul), [0.02, 0.97]);
  assert.equal(camelRun.endUser("dee").spent["bot:mod-bot"], 500_000);
  assert.equal(await spent("mod-bot"), 0.75);
  assert.equal(await decideSpent("mod-bot"), 0.25, "wallet fallback adds only to total cost");
  assert.equal(camelRun.endUser("dee").spent["decide:mod-bot"], 250_000);
  assert.deepEqual(camelRun.decisions.slice(-2).map(body => body.bucket), ["decide:mod-bot", "bot:mod-bot"]);
  const afterFallback = camelRun.decisions.length;
  // A batch item camelRun failed alone is that item's error, the model's name masked.
  camelRun.settings.decisionReply = () => [200, { model: "typesafe/jev-1.14-20261014", results: [{ error: { status: 400, code: "DECISION_REFUSED", message: "OpenRouter refused typesafe/jev-1.14's request" } }], usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0, ms: 5 }];
  assert.deepEqual(await ai.decide("mod-bot", { items: [{ state: "x", questions }] }), { results: [{ error: { message: "OpenRouter refused the model's request" } }] });
  camelRun.settings.decisionReply = undefined;
  assert.equal(camelRun.decisions.length, afterFallback + 1, "spent decide allowance is remembered");
  assert.equal(camelRun.decisions.at(-1).bucket, "bot:mod-bot");

  // The day used ($1): refused before anything is asked, in ctx.ai's words.
  await ai.decide("mod-bot", { state: "x", questions });
  await ai.decide("mod-bot", { state: "x", questions });
  await assert.rejects(quiet(() => ai.decide("mod-bot", { state: "x", questions })), /This bot has used today's AI budget; it resets at midnight UTC$/);
  assert.equal(camelRun.endUser("dee").spent["bot:mod-bot"], 1_000_000);

  // A preview's: its owner's camel-builder bucket, its own row, never the bot's day.
  const heard: number[] = [];
  const preview = { bot: "mod-bot", preview: { owner: "dee" }, spent: (usd: number) => heard.push(usd) };
  await ai.decide(preview, { state: "try it", questions });
  assert.deepEqual([camelRun.decisions.at(-1).subject, camelRun.decisions.at(-1).bucket], ["dee", "builder"]);
  assert.deepEqual(heard, [0.25]);
  assert.equal(Number((await db.query("select usd from builder_preview_spend where owner = 'dee'")).rows[0]?.usd), 0.25);
  assert.equal(await spent("mod-bot"), 1.25);
  camelRun.endUser("dee").spent.builder = 10_000_000;
  await assert.rejects(quiet(() => ai.decide(preview, { state: "more", questions })), /camel-builder's own daily limit \(separate from your bots' AI budget\), which pays for AI in previews, is used up/);

  // A heal replay's: no end user, at most what the attempt has left.
  await assert.rejects(quiet(() => ai.decide({ bot: "mod-bot", heal: { left: () => 0.1 } }, { state: "x", questions })), new RegExp(HEAL_BUDGET_USED));
  assert.deepEqual([camelRun.decisions.at(-1).subject, camelRun.decisions.at(-1).bucket, camelRun.decisions.at(-1).maxUsd], [undefined, undefined, 0.1]);
  const healed: number[] = [];
  await ai.decide({ bot: "mod-bot", heal: { left: () => 1 }, spent: usd => healed.push(usd) }, { state: "x", questions });
  assert.deepEqual([camelRun.decisions.at(-1).subject, camelRun.decisions.at(-1).bucket], [undefined, undefined]);
  assert.deepEqual(healed, [0.25]);
  assert.equal(await spent("mod-bot"), 1.25);
  assert.equal(await decideSpent("mod-bot"), 0.25, "previews and heals do not spend the bot's decide allowance");

  // Its refusals, in words the bot can act on.
  camelRun.settings.decisionReply = () => [400, { error: "questions.topic.criteria has 2 to 255 options", code: "invalid_request" }];
  await assert.rejects(quiet(() => ai.decide("other-mod", { state: "x", questions })), /ctx.decide's request was refused: questions.topic.criteria has 2 to 255 options$/);
  camelRun.settings.decisionReply = () => [502, { error: "OpenRouter's decisions API is not available", code: "DECISIONS_UNAVAILABLE" }];
  await assert.rejects(quiet(() => ai.decide("other-mod", { state: "x", questions })), { message: DECIDE_UNAVAILABLE });
  camelRun.settings.decisionReply = () => [402, { error: "This tenant has reached its monthly spend limit", code: "SPEND_LIMIT" }];
  await assert.rejects(quiet(() => ai.decide("other-mod", { state: "x", questions })), /the AI service's spending limit has been reached/);
  camelRun.settings.decisionReply = undefined;
  // Too little of the event left: given up on before it is asked.
  const asked = camelRun.decisions.length;
  await assert.rejects(ai.decide("other-mod", { state: "x", questions }, { deadline: Date.now() + 100 }), { message: DECIDE_TOO_SLOW });
  assert.equal(camelRun.decisions.length, asked);
  // The watcher counts the service's failures, not the bot's (a budget used, a request refused).
  assert.deepEqual(stats.take(), { ok: 7, failed: 2, bots: ["other-mod"], kinds: { decide_502: 1, service: 1 } });
});

test("decide refusal caching is per bot and UTC day, and fallback still reaches paid wallet credit", async t => {
  const settings = { ...camelRun.credits.settings };
  const cost = camelRun.settings.decisionCostUsd;
  let now = Date.parse("2026-10-30T23:59:00Z");
  t.mock.method(Date, "now", () => now);
  try {
    await creditsOf({ decideDailyUsd: 0, paid: true }).configure();
    camelRun.settings.decisionCostUsd = 0.05;
    const ai = new CamelRunAi({ db, url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1 });
    const request = { state: "hello", questions: { spam: { type: "noul" as const, instructions: "Spam?" } } };
    const bot = "unowned-safety";
    const user = camelRun.endUser(`bot:${bot}`);
    user.spent[`bot:${bot}`] = 1_000_000;
    user.balance = 1_000_000;
    const start = camelRun.decisions.length;
    await ai.decide(bot, request);
    assert.deepEqual(camelRun.decisions.slice(start).map(body => [body.subject, body.bucket]), [
      [`bot:${bot}`, `decide:${bot}`], [`bot:${bot}`, `bot:${bot}`],
    ]);
    assert.equal(user.spent[`decide:${bot}`] ?? 0, 0, "the allowance refusal spends no balance");
    assert.equal(user.balance, 912_500, "only the wallet's successful call spends paid credit");
    assert.equal(await spent(bot), 0.05);
    await ai.decide({ bot }, request);
    assert.equal(camelRun.decisions.length, start + 3, "same bot and day skip the spent bucket");
    await ai.decide("other-safety", request);
    assert.deepEqual(camelRun.decisions.slice(-2).map(body => body.bucket), ["decide:other-safety", "bot:other-safety"]);
    now += 60_000;
    await ai.decide(bot, request);
    assert.deepEqual(camelRun.decisions.slice(-2).map(body => body.bucket), [`decide:${bot}`, `bot:${bot}`]);
    // A new day's allowance is tried even though yesterday's was refused.
    assert.equal(camelRun.decisions.length, start + 7);
  } finally {
    Object.assign(camelRun.credits.settings, settings);
    camelRun.settings.decisionCostUsd = cost;
  }
});

test("decide retries only credit refusals and only while the event has time", async t => {
  await creditsOf().configure();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const ai = new CamelRunAi({ db, url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1 });
  const request = { state: "hi", questions: { ok: { type: "noul" as const, instructions: "OK?" } } };
  try {
    const start = camelRun.decisions.length;
    camelRun.settings.decisionReply = () => {
      now += 600;
      return [402, { code: "END_USER_CREDIT", error: "no allowance", reason: "bucket_limit" }];
    };
    await assert.rejects(quiet(() => ai.decide("late-decide", request, { deadline: now + 1_000 })), { message: DECIDE_TOO_SLOW });
    assert.equal(camelRun.decisions.length, start + 1, "no late wallet round trip");
    camelRun.settings.decisionReply = () => [400, { code: "invalid_request", error: "bad question" }];
    await assert.rejects(quiet(() => ai.decide("bad-decide", request)), /request was refused: bad question/);
    assert.equal(camelRun.decisions.length, start + 2);
    // The wallet's credit refusal, including a preview's, keeps its message and adds only the day field.
    camelRun.settings.decisionReply = () => [402, { code: "END_USER_CREDIT", error: "no credit" }];
    await assert.rejects(quiet(() => ai.decide("spent-decide", request)), { message: dailyLimit(1), limit: "day" });
    assert.deepEqual(camelRun.decisions.slice(-2).map(body => body.bucket), ["decide:spent-decide", "bot:spent-decide"]);
    const beforePreview = camelRun.decisions.length;
    await assert.rejects(quiet(() => ai.decide({ bot: "spent-decide", preview: { owner: "preview-day" } }, request)), { limit: "day" });
    assert.equal(camelRun.decisions.length, beforePreview + 1);
    assert.equal(camelRun.decisions.at(-1).bucket, "builder");
  } finally { camelRun.settings.decisionReply = undefined; }
});

test("a bucket's spend is what it cost: paid spend, which camelRun keeps at the marked-up price, taken back to cost", () => {
  const user = (allowanceSpent: number, paidSpent: number) => ({ today: { buckets: [{ bucket: "builder", allowanceSpent, paidSpent }] } }) as unknown as EndUser;
  // $1 of free AI, then $0.50 of AI paid with credits: charged $0.875 at cost +75%.
  assert.equal(bucketSpent(user(1_000_000, 875_000), "builder"), 1.5);
  assert.equal(bucketSpent(user(400_000, 0), "builder"), 0.4);
  assert.equal(bucketSpent(user(1_000_000, 875_000), "bot:x"), 0);
});

test("the dashboard's camel-builder spend: camelRun's builder bucket less previews' own row; a day over closes on its last reading", async () => {
  const credits = creditsOf();
  await db.query("insert into users (id, name) values ('cap', 'Cap')");
  await db.query("insert into builder_agents (owner, agent, setup, spend_day, spend_agent, spend_before) values ('cap', 'agent-cap', '[]', (now() at time zone 'utc')::date, 'agent-cap', 0)");
  await db.query("insert into builder_sends (owner) values ('cap')");
  await db.query("insert into builder_preview_spend (owner, day, usd) values ('cap', (now() at time zone 'utc')::date, 0.5)");
  camelRun.endUser("cap").spent.builder = 2_000_000;
  assert.equal(await creditBuilderSpent(db, credits, "cap"), 1.5);
  const read = (owner: string, signal?: AbortSignal) => creditBuilderSpent(db, credits, owner, signal);
  const done = await captureBuilderSpend(db, read);
  assert.deepEqual(done, { closed: 0, read: 1, failed: 0 });
  const row = async () => (await db.query("select usd::float as usd, closed from builder_spend_daily where owner = 'cap'")).rows[0];
  assert.deepEqual(await row(), { usd: 1.5, closed: false });
  // A day that is over: not read again (camelRun answers for today only), closed on its last reading. Two days back, so
  // the 2 minutes after UTC midnight (SPEND_LIMITS.closeAfterMs, when yesterday isn't closed yet) can't fail it.
  await db.query("update builder_agents set spend_day = spend_day - 2 where owner = 'cap'");
  await db.query("update builder_spend_daily set day = day - 2 where owner = 'cap'");
  const closed = await captureBuilderSpend(db, read);
  assert.deepEqual(closed, { closed: 1, read: 0, failed: 0 });
  assert.deepEqual(await row(), { usd: 1.5, closed: true });
});

test("a node: camel-builder's agent spends from the person's builder bucket, refused once it is used; the operator's budget view is camelRun's", async () => {
  const fake = await fakeCamelRun();
  const discord = await new FakeRest().start();
  const user = { id: "300000000000000009", username: "eve", global_name: "Eve", avatar: null };
  discord.handler = async req => {
    if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: "token-eve", refresh_token: "refresh-eve", expires_in: 3600 } };
    if (req.path === "/users/@me") return { body: user };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const publicUrl = "https://bots.example";
  const { pool: nodePool } = await testDatabase();
  const node: BotsNode = await createNode({
    node: "credits-node", database: nodePool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s",
    discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, builderLimits: { dailyUsd: 10 } },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
    ops: { token: "ops-token", watch: false },
  });
  after(async () => {
    await node.crash().catch(() => {});
    await Promise.all([discord.stop(), fake.close()]);
  });
  // Configured as it started (in the background).
  await node.creditsConfigured;
  assert.deepEqual(fake.credits.settings.allowances, { builder: 10_000_000, "bot:*": 1_000_000, "decide:*": 250_000, "guest:*": 1_000_000, triage: 100_000_000, heal: 20_000_000, "*": 0 });

  const cookie = await signIn(node.url, "eve");
  const call = async (method: string, path: string, json?: unknown, headers: Record<string, string> = { cookie }) => {
    const response = await fetch(`${node.url}${path}`, {
      method, redirect: "manual",
      headers: { ...headers, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: (response.headers.get("content-type") ?? "").includes("json") ? await response.json() : await response.text() };
  };
  const send = (text: string) => call("POST", CHAT_PATH, { action: "send", text, clientId: `client-${randomBytes(6).toString("hex")}` });

  // Its agent: the person's subject, the "builder" bucket, no spend limit of its own; a message sets none.
  assert.equal((await call("POST", "/api/builder/session")).status, 200);
  const agent = fake.agents.get(userAgentKey(publicUrl, user.id))!;
  assert.deepEqual([agent.body.subject, agent.bucket, agent.spendLimit], [user.id, "builder", undefined]);
  assert.equal((await send("make me a dice bot")).status, 200);
  assert.equal(agent.spendLimit, undefined);
  assert.equal(agent.prompts.at(-1)!.text, "make me a dice bot");

  // camelRun counts the day: what the budget shows, and the dashboard's record.
  fake.endUser(user.id).spent.builder = 4_000_000;
  assert.equal((await send("and a counter")).status, 200);
  assert.deepEqual((await call("GET", "/api/builder/budget")).body, { dailyUsd: 10, spentUsd: 4, previewsUsd: 0 });
  const recorded = async () => Number((await node.db.query("select usd from builder_spend_daily where owner = $1", [user.id])).rows[0]?.usd ?? -1);
  for (let i = 0; i < 50 && await recorded() !== 4; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(await recorded(), 4);

  // Used up: the next message is refused with the daily limit's words, before camelRun is asked to run it.
  fake.endUser(user.id).spent.builder = 10_000_000;
  const prompts = agent.prompts.length;
  const blocked = await send("why did it stop?");
  assert.deepEqual([blocked.status, blocked.body.error.code], [429, "builder_limit"]);
  assert.match(blocked.body.error.message, /^camel-builder's own daily limit \(separate from your bots' AI budget\) is used up\. It resets in /);
  assert.equal(agent.prompts.length, prompts);
  // And so is a drawing (camelRun refuses it: 402 END_USER_CREDIT), in the same words, its slot given back.
  const mcp = (request: Request) => fetch(`${node.url}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit);
  const drawn = await quiet(() => fake.runtime.callTool(mcp, `${publicUrl}/builder/mcp`, "draw_picture", { prompt: "a camel", kind: "picture" }, { subject: user.id, context: { builder: "user" }, agent: agent.id }));
  assert.equal(drawn.isError, true);
  assert.match((drawn.content[0] as { text: string }).text, /camel-builder's own daily limit \(separate from your bots' AI budget\) is used up\. It resets in .* No more pictures until then\./);
  assert.deepEqual([fake.images.at(-1).subject, fake.images.at(-1).bucket], [user.id, "builder"]);

  // The operator's budget view: camelRun's count of each bot's day, the person's balance and ledger; setting their own
  // sets their allowance in camelRun first.
  const ops = { authorization: "Bearer ops-token" };
  await node.db.query("insert into app_bots (bot, owner) values ('eve-bot', $1) on conflict (bot) do nothing", [user.id]);
  fake.endUser(user.id).spent["bot:eve-bot"] = 250_000;
  fake.endUser(user.id).spent["decide:eve-bot"] = 50_000;
  const view = await call("GET", `/ops/budget/${user.id}`, undefined, ops);
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.deepEqual([view.body.source, view.body.bots.map((bot: any) => [bot.id, bot.spentTodayUsd]), view.body.credit.balanceUsd, view.body.credit.ownUsd], ["camelRun", [["eve-bot", 0.25]], 0, null]);
  assert.equal(view.body.bots[0].guest, null);
  await node.directory.upsertBot({ id: "eve-bot", name: "evebot" });
  assert.equal((await call("GET", "/api/bots/eve-bot")).body.guest, null);
  await node.db.query("insert into bot_public_servers (bot, guild) values ('eve-bot', 'guest')");
  fake.endUser(user.id).spent["guest:eve-bot"] = 400_000;
  const guestView = await call("GET", `/ops/budget/${user.id}`, undefined, ops);
  assert.deepEqual(guestView.body.bots[0].guest, { usedUsd: 0.4, dailyUsd: 1 });
  const botView = await call("GET", "/api/bots/eve-bot");
  assert.equal(botView.status, 200, JSON.stringify(botView.body));
  assert.deepEqual(botView.body.guest, { usedUsd: 0.4, dailyUsd: 1 });
  const set = await call("POST", "/ops/budget", { user: user.id, usd: 3, author: "test" }, ops);
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual([fake.endUser(user.id).allowances, set.body.ownUsd, set.body.credit.ownUsd], [{ "bot:*": 3_000_000 }, 3, 3]);
  // camelRun refusing it changes nothing here either (down: the SDK retries a lone 503).
  fake.down("PATCH", /^\/v1\/end-users\//, 503);
  const failed = await call("POST", "/ops/budget", { user: user.id, usd: 4, author: "test" }, ops);
  assert.equal(failed.status, 502);
  assert.equal(Number((await node.db.query("select ai_daily_usd from users where id = $1", [user.id])).rows[0].ai_daily_usd), 3);
});

test("every agent's bucket is set as it is made: a run camelRun starts itself (naming no bucket) spends from the bot's, a preview's from the builder's", async () => {
  await db.query("insert into users (id, name) values ('maker', 'Maker'), ('someone-else', 'Someone else') on conflict do nothing");
  await db.query("insert into app_bots (bot, owner) values ('made-bot', 'maker')");
  camelRun.settings.runCostUsd = 0.1;
  const credits = creditsOf();
  await credits.configure();
  const manifest = { agents: { helper: { instructions: "Answer briefly." } } } as unknown as BotManifest;
  const agents = new BotAgents({
    db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, versions: { released: async () => ({ manifest }) } as unknown as Versions,
    node: "made", dailyUsd: 1,
  } as ConstructorParameters<typeof BotAgents>[0]);
  const event = { kind: "schedule", bot: "made-bot", at: Date.now(), guild: null, channel: null, user: null } as unknown as BotEvent;
  const { turn } = await agents.send({ bot: "made-bot", event, name: null, key: "made", text: "hello", options: {} });
  const agent = [...camelRun.agents.values()].find(entry => entry.prompts.some(prompt => prompt.requestId === turn))!;
  // Made with it: no PATCH needed, nothing per message.
  assert.equal(agent.bucket, "bot:made-bot");
  assert.equal(agent.body.bucket, "bot:made-bot");
  // A run camelRun starts (an answered card, a sub-agent's result) names no bucket: the agent's is what it spends from.
  const spentBefore = camelRun.endUser("maker").spent["bot:made-bot"] ?? 0;
  const response = await fetch(`${camelRun.url}/v1/agents/${agent.id}/prompt`, {
    method: "POST", headers: { authorization: `Bearer ${camelRun.apiKey}`, "content-type": "application/json" }, body: JSON.stringify({ text: "card answered", requestId: "r-card" }),
  });
  assert.equal(response.status, 202);
  camelRun.endUser("maker").spent["bot:made-bot"] = spentBefore + 1_000_000;
  // Its day used up: refused for its own bucket, never `default`'s.
  const refused = await fetch(`${camelRun.url}/v1/agents/${agent.id}/prompt`, {
    method: "POST", headers: { authorization: `Bearer ${camelRun.apiKey}`, "content-type": "application/json" }, body: JSON.stringify({ text: "again", requestId: "r-card-2" }),
  });
  assert.equal(refused.status, 402);
  assert.equal((await refused.json()).bucket, "bot:made-bot");

  // A preview's agent: the owner's camel-builder day.
  const previewAgentFor = (agents as unknown as { previewAgentFor: (...args: unknown[]) => Promise<string> }).previewAgentFor.bind(agents);
  const previewId = await previewAgentFor("made-bot", "Made", { generation: 1, code: "draft" }, "helper", "k", manifest);
  const preview = [...camelRun.agents.values()].find(entry => entry.id === previewId)!;
  assert.deepEqual([preview.body.subject, preview.bucket], ["maker", "builder"]);

  await db.query("delete from bot_agent_turns; delete from app_bots where bot = 'made-bot'");
});

test("the backfill's buckets, by agent key: camel-builder and workers the builder's, bots' agents their bot's, previews the builder's, triage and heal workers their own; others untouched", () => {
  const hash = "0123456789abcdef0123456789abcdef";
  const cases: Array<[Parameters<typeof bucketOfAgent>[0], string | null]> = [
    [{ id: "a", key: "camel-builder-300000000000000001", name: "camel-builder" }, "builder"],
    [{ id: "a", key: "camel-builder-1a2b3c4d-300000000000000001", name: "camel-builder" }, "builder"],
    [{ id: "a", key: "bot-worker-dice", name: "bot-worker" }, "builder"],
    [{ id: "a", key: `cb-dice-${hash}`, name: "dice/helper/k" }, "bot:dice"],
    [{ id: "a", key: `cbg-dice-${hash}`, name: "dice/helper/g:123:chat" }, "guest:dice"],
    [{ id: "a", key: `cbg-${"b".repeat(128)}-${hash}`, name: "truncated" }, guestBucket("b".repeat(128))],
    [{ id: "a", key: `cb-my-dice-bot-${hash}`, name: "my-dice-bot/helper/k" }, "bot:my-dice-bot"],
    [{ id: "a", key: `cb-dice-${hash}`, name: "dice/preview/helper/k" }, "builder"],
    [{ id: "a", key: "camel-triage", name: "camel-triage" }, "triage"],
    [{ id: "a", key: "camel-triage-staging-example", name: "camel-triage" }, "triage"],
    [{ id: "a", key: "bot-heal-dice", name: "bot-heal" }, "heal"],
    [{ id: "a", key: `cb-dice-${hash}`, name: "dice/helper/k", parentAgentId: "p" }, null],
    [{ id: "a", key: null, name: "scratch" }, null],
    [{ id: "a", key: "something-else", name: "x" }, null],
  ];
  for (const [agent, bucket] of cases) assert.equal(bucketOfAgent(agent)?.bucket ?? null, bucket, JSON.stringify(agent));
});

test("a turn camelRun refused as it came to start it, for its budget, is a budget stop: the bot's day words, not 'Something went wrong', and not the agent_turns alarm's", async () => {
  const record = (error: string) => ({ id: "t", state: "completed", status: "failed" as const, outcome: { error } });
  const used = dailyLimit(1);
  for (const words of [
    "This end user is out of credit: 'default' has no free allowance, and their balance is $0.00",
    "This end user has too little credit left for this call: $0.01 of 'bot:dice' left, and their balance is $0.00",
    "This end user reached their daily credit limit of $5.00, and 'bot:dice' has $0.00 left",
    "This agent has reached its spend limit of $1.00 ($1.00 spent since it was set); raise it with PATCH /v1/agents/x/configuration {\"spendLimit\": {\"usd\": …}}",
  ]) {
    assert.equal(refusedAtStart(words), "budget", words);
    const end = turnEnd(record(words), 0.2, 1);
    // The agent's own spend limit stops it as a budget, but it isn't the day's.
    assert.deepEqual([end.phase, end.error], ["error", { code: "budget", message: used, ...(words.startsWith("This end user") ? { limit: "day" } : {}) }]);
  }
  assert.equal(refusedAtStart("This tenant has reached its monthly spend limit of $1000.00 ($1000.00 spent this UTC month); ask the runtime operator to raise it"), "service");
  assert.equal(turnEnd(record("This tenant has reached its monthly spend limit of $1.00 ($1.00 spent this UTC month)"), 0.2, 1).error?.code, "service");
  // Anything else is still a failure, which the alarm counts.
  assert.equal(refusedAtStart("The agent's host failed to start"), null);
  assert.equal(turnEnd(record("The agent's host failed to start"), 0.2, 1).error?.code, "failed");

  // The alarm counts only `failed`: a burst of budget stops opens nothing.
  await db.query("delete from bot_agent_turns");
  const budget = JSON.stringify({ phase: "error", text: "", error: { code: "budget", message: used } });
  for (let i = 0; i < 6; i++) {
    await db.query(`insert into bot_agent_turns (id, bot, name, key, agent_id, state, budget_usd, outcome, ended_at) values ($1, 'b${i}', 'helper', 'k', 'a', 'ended', 0.1, $2, now())`, [`tb${i}`, budget]);
  }
  assert.equal((await detect(db)).filter(finding => finding.check === "agent_turns").length, 0);
  await db.query("delete from bot_agent_turns");
});

test("camelRun down as a node starts: the node's setup doesn't block, keeps trying with backoff, raises end_user_credits, and clears it once configured", async () => {
  const fake = await fakeCamelRun();
  after(() => fake.close());
  await db.query("delete from ops_events where kind like 'end_user_credits%'");
  const credits = new EndUserCredits({ db, camelRun: { url: fake.url, apiKey: fake.apiKey }, builderDailyUsd: 10, botDailyUsd: 1, triageDailyUsd: 10 });
  fake.down("PUT", /^\/v1\/end-user-settings$/, 503);
  const setup = await quiet(async () => {
    const started = Date.now();
    const setup = startCredits(credits, undefined, db, "node-down", 5);
    // Returned at once: the node goes on serving.
    assert.ok(Date.now() - started < 100);
    for (let i = 0; i < 400; i++) {
      const { rows } = await db.query("select count(*)::int as n from ops_events where kind = 'end_user_credits_unconfigured' and node = 'node-down'");
      if (rows[0].n >= 2) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return setup;
  });
  const open = (await detect(db)).filter(finding => finding.check === "end_user_credits");
  assert.deepEqual(open.map(finding => [finding.key, finding.severity]), [["end_user_credits:unconfigured", "critical"]]);
  assert.deepEqual(open[0]!.detail!.nodes, ["node-down"]);
  assert.equal(fake.credits.settings.enabled, false);

  fake.heal();
  await setup.done;
  assert.equal(fake.credits.settings.enabled, true);
  assert.equal((await detect(db)).filter(finding => finding.check === "end_user_credits").length, 0);

  // Stopped (a node draining) while it waits: it gives up at once.
  fake.down("PUT", /^\/v1\/end-user-settings$/, 503);
  const stopped = await quiet(async () => {
    const again = startCredits(credits, undefined, db, "node-stopped", 60_000);
    for (let i = 0; i < 400; i++) {
      const { rows } = await db.query("select count(*)::int as n from ops_events where kind = 'end_user_credits_unconfigured' and node = 'node-stopped'");
      if (rows[0].n >= 1) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    again.stop();
    return again;
  });
  await stopped.done;
  fake.heal();
  await db.query("delete from ops_events where kind like 'end_user_credits%'");
});

test("SDK credit helpers recognize refusals and run failures with every credit reason", async () => {
  const { CREDIT_REASONS, endUserCredit } = await import("@camelai/run");
  for (const reason of CREDIT_REASONS) {
    const refusal = { status: 402, code: "END_USER_CREDIT", reason, bucket: "bot:dice", endUser: "ana" };
    assert.equal(creditRefused(refusal), true);
    const failure = { code: "end_user_credit", reason, bucket: "bot:dice", endUser: "ana" };
    assert.equal(creditStopped(failure), true);
    assert.equal(refusedAtStart({ ...failure, limit: "end_user", error: "new credit wording" }), "budget");
    assert.equal(creditStopped({ error: failure }), true);
    assert.equal(endUserCredit(failure)?.reason, reason);
  }
  for (const other of [null, undefined, { status: 402, code: "SPEND_LIMIT" }, { code: "provider_error" }]) {
    assert.equal(creditRefused(other), false);
    assert.equal(creditStopped(other), false);
  }
});


test("guest allowances and paid limits stay separate from owner budgets", () => {
  assert.equal(creditsOf().allowances()["guest:*"], 1_000_000);
  assert.equal(creditsOf({ guestDailyUsd: 0.4 }).allowances()["guest:*"], 400_000);
  assert.equal(creditsOf({ guestDailyUsd: 0 }).allowances()["guest:*"], 0);
  assert.equal(creditsOf({ paid: true }).paidSettings().bucketLimits["guest:*"], 0);
  assert.equal(creditsOf().allowances()["*"], 0);
  assert.equal(guestBucket("Camel_12-bot"), "guest:Camel_12-bot");
  assert.equal(guestBucket("b".repeat(94)).length, 100);
  assert.match(guestBucket("b".repeat(95)), /^guest:sha256:[a-f0-9]{64}$/);
  assert.notEqual(guestBucket("b".repeat(95)), guestBucket("b".repeat(96)));
});

test("other-server AI, images, transcription and decision fallback use guest credit; own servers and previews keep theirs", async () => {
  await db.query("insert into users (id, name, ai_daily_usd) values ('guest-owner', 'Guest owner', 8)");
  await db.query("insert into app_bots (bot, owner) values ('public-bot', 'guest-owner')");
  await db.query("insert into bot_public_servers (bot, guild) values ('public-bot', 'other-server')");
  await creditsOf({ paid: true }).configure();
  await creditsOf().grant("guest-owner", { key: "guest-test", amount: 10_000_000 });
  const ai = new CamelRunAi({ db, url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1,
    fetch: async (input, init) => {
      if (String(input).endsWith("/v1/transcriptions")) {
        const body = JSON.parse(String(init?.body));
        assert.deepEqual([body.subject, body.bucket], ["guest-owner", "guest:public-bot"]);
        return Response.json({ text: "hello", language: "en", durationSeconds: 1, costUsd: 0.001 });
      }
      return fetch(input, init);
    },
  });
  const payer = { bot: "public-bot", guild: "other-server" };
  camelRun.settings.runCostUsd = 0.1;
  camelRun.settings.decisionCostUsd = 0.01;
  camelRun.credits.runMs = 0;
  await ai.run(payer, { prompt: "hello" });
  assert.deepEqual([camelRun.runs.at(-1).subject, camelRun.runs.at(-1).bucket], ["guest-owner", "guest:public-bot"]);
  await ai.image(payer, { prompt: "a camel" });
  assert.equal(camelRun.images.at(-1).bucket, "guest:public-bot");
  await ai.transcribe(payer, { url: "https://cdn.example/voice.wav" });
  camelRun.endUser("guest-owner").spent["decide:public-bot"] = 250_000;
  await ai.decide(payer, { state: "hello", questions: { spam: { type: "noul", instructions: "Spam?" } } });
  assert.equal(camelRun.decisions.at(-1).bucket, "guest:public-bot");
  const row = (await db.query("select usd, guest_usd from bot_ai_spend where bot = 'public-bot'")).rows[0];
  assert.equal(Number(row.usd), Number(row.guest_usd));
  assert.ok(Number(row.guest_usd) > 0.1);
  await ai.run({ bot: payer.bot, guild: "owner-server" }, { prompt: "own" });
  assert.equal(camelRun.runs.at(-1).bucket, "bot:public-bot");
  await ai.run({ ...payer, preview: { owner: "guest-owner" } }, { prompt: "preview" });
  assert.equal(camelRun.runs.at(-1).bucket, "builder");
  camelRun.endUser("guest-owner").spent["guest:public-bot"] = 1_000_000;
  const balance = camelRun.endUser("guest-owner").balance;
  await assert.rejects(ai.run(payer, { prompt: "more" }), /used today's AI budget/);
  assert.equal(camelRun.endUser("guest-owner").balance, balance, "guest AI never takes bought credits");
  await ai.run({ bot: payer.bot }, { prompt: "DM" });
  assert.equal(camelRun.runs.at(-1).bucket, "bot:public-bot");
});
