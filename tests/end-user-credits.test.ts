// camelRun's end-user credits (END_USER_CREDITS, src/app/credits.ts), with camelRun faked at its HTTP API
// (tests/camelrun.ts, which keeps end users' allowances, holds and ledger as camelRun does): ctx.ai, transcription and
// images with the flag off (camel-bots' own budgets, unchanged) and on (camelRun's, each call naming its end user and
// bucket, concurrent calls refused at the line); the settings a node gives camelRun; and on a node with the flag on,
// camel-builder's agent, its messages refused once the day is used, its budget, and the operator's budget view.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { CamelRunAi } from "../src/app/ai.ts";
import { EndUserCredits, STAGED_DEFAULT_USD, bucketOfAgent, disableEndUserCredits, refusedAtStart } from "../src/app/credits.ts";
import { BotAgents, dailyLimit } from "../src/app/agents.ts";
import { startCredits } from "../src/app/node.ts";
import { turnEnd } from "../src/app/turns.ts";
import { detect } from "../src/ops/watcher.ts";
import { OwnerAllowlist } from "../src/app/staged.ts";
import type { Versions } from "../src/app/versions.ts";
import type { BotEvent, BotManifest } from "../src/types.ts";
import { Agents } from "@camelai/run";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { CHAT_PATH, userAgentKey } from "../src/api/builder.ts";
import { captureBuilderSpend, creditBuilderSpent } from "../src/ops/spend.ts";
import { migrate } from "../src/db.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const camelRun = await fakeCamelRun();
const { pool } = await testDatabase();
const db = pool();
await migrate(db);
after(() => camelRun.close());

const creditsOf = (options: Partial<ConstructorParameters<typeof EndUserCredits>[0]> = {}) =>
  new EndUserCredits({ db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, builderDailyUsd: 10, botDailyUsd: 1, triageDailyUsd: 10, ...options });
const spent = async (bot: string) => Number((await db.query("select usd from bot_ai_spend where bot = $1 and day = (now() at time zone 'utc')::date", [bot])).rows[0]?.usd ?? 0);
const quiet = async <T>(work: () => Promise<T>): Promise<T> => {
  const errors = console.error;
  console.error = () => {};
  try { return await work(); } finally { console.error = errors; }
};

test("a node's settings: the allowances from config, people's own bots' budgets, and `off` turning metering off", async () => {
  await db.query("insert into users (id, name, ai_daily_usd) values ('rich', 'Rich', 5), ('plain', 'Plain', null)");
  const credits = creditsOf({ builderDailyUsd: 50 });
  await credits.configure();
  assert.deepEqual([camelRun.credits.settings.enabled, camelRun.credits.settings.allowances], [true, { builder: 50_000_000, "bot:*": 1_000_000, triage: 10_000_000, default: 50_000_000, "*": 0 }]);
  assert.deepEqual(camelRun.endUser("rich").allowances, { "bot:*": 5_000_000 });
  assert.deepEqual(camelRun.endUser("plain").allowances, {});
  // Given back everyone's (scripts/ops.ts budget <user> default).
  await credits.setBotAllowance("rich", null);
  assert.deepEqual(camelRun.endUser("rich").allowances, {});

  // END_USER_CREDITS=off: turned off once; a camelRun with it off already is not asked to change.
  const fake = new Agents({ url: camelRun.url, apiKey: camelRun.apiKey }).endUsers;
  await disableEndUserCredits(fake);
  assert.equal(camelRun.credits.settings.enabled, false);
  const puts = () => camelRun.calls.filter(call => call.method === "PUT" && call.path === "/v1/end-user-settings").length;
  const before = puts();
  await disableEndUserCredits(fake);
  assert.equal(puts(), before);
  await db.query("delete from users where id in ('rich', 'plain')");
});

test("ctx.ai with the flag off: camel-bots' own day per bot, each run's own limit what is left, no end user named", async () => {
  camelRun.credits.settings.enabled = false;
  camelRun.settings.runCostUsd = 0.6;
  const ai = new CamelRunAi({ db, url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1 });
  await ai.run("off-bot", { prompt: "hi" });
  const body = camelRun.runs.at(-1);
  assert.deepEqual([body.spendLimit, body.subject, body.bucket], [{ usd: 1 }, undefined, undefined]);
  assert.equal(await spent("off-bot"), 0.6);
  await ai.run("off-bot", { prompt: "again" });
  assert.equal(camelRun.runs.at(-1).spendLimit.usd, 0.4);
  await assert.rejects(ai.run("off-bot", { prompt: "more" }), /This bot has used today's AI budget \(\$1\)/);
});

test("ctx.ai with the flag on: the owner's bot bucket, camelRun's day; two calls at once are refused at the line", async () => {
  await creditsOf().configure();
  await db.query("insert into users (id, name) values ('ana', 'Ana')");
  await db.query("insert into app_bots (bot, owner) values ('on-bot', 'ana'), ('other-bot', 'ana')");
  // bot_ai_spend says the day is used: with credits it is only the dashboard's record.
  await db.query("insert into bot_ai_spend (bot, day, usd) values ('on-bot', (now() at time zone 'utc')::date, 5)");
  camelRun.settings.runCostUsd = 0.6;
  camelRun.credits.runMs = 100;
  const ai = new CamelRunAi({ db, url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1, previewDailyUsd: 10, credits: creditsOf() });

  // Two at once: the first holds its $0.60 of the bot's $1, the second what is left ($0.40), and is cut there.
  const both = await quiet(() => Promise.allSettled([ai.run("on-bot", { prompt: "one" }), ai.run("on-bot", { prompt: "two" })]));
  const [first, second] = camelRun.runs.slice(-2);
  for (const body of [first, second]) assert.deepEqual([body.subject, body.bucket, body.spendLimit], ["ana", "bot:on-bot", undefined]);
  assert.deepEqual(both.map(result => result.status).sort(), ["fulfilled", "rejected"]);
  const refused = both.find(result => result.status === "rejected") as PromiseRejectedResult;
  assert.match(refused.reason.message, /^This bot has used today's AI budget \(\$1\); it resets at midnight UTC$/);
  const day = () => camelRun.endUser("ana").spent["bot:on-bot"];
  assert.equal(day(), 1_000_000, "charged to the line, never past it");
  // Recorded for the dashboard all the same.
  assert.equal(await spent("on-bot"), 6);

  // Used up: the next is refused before it runs (402 END_USER_CREDIT), with the same words, and not tried on another model.
  const fallback = new CamelRunAi({ db, url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1, credits: creditsOf(), fallbackModel: "other/model" });
  const asked = camelRun.runs.length;
  await assert.rejects(quiet(() => fallback.run("on-bot", { prompt: "more" })), /This bot has used today's AI budget \(\$1\)/);
  assert.equal(camelRun.runs.length, asked + 1);
  // Another bot of the same owner has its own day.
  camelRun.credits.runMs = 0;
  assert.deepEqual(await ai.run("other-bot", { prompt: "hi" }), { text: "answered: hi" });
  assert.equal(camelRun.endUser("ana").spent["bot:other-bot"], 600_000);

  // Images: the bucket named, and refused in the same words once the day is used.
  const image = await ai.image("other-bot", { prompt: "a camel" });
  assert.ok(image.data.byteLength > 0);
  assert.deepEqual([camelRun.images.at(-1).subject, camelRun.images.at(-1).bucket], ["ana", "bot:other-bot"]);
  await assert.rejects(quiet(() => ai.image("on-bot", { prompt: "a camel" })), /This bot has used today's AI budget \(\$1\)/);

  // A bot with nobody owning it is its own end user.
  await ai.run("orphan-bot", { prompt: "hi" });
  assert.deepEqual([camelRun.runs.at(-1).subject, camelRun.runs.at(-1).bucket], ["bot:orphan-bot", "bot:orphan-bot"]);

  // A preview's come out of its owner's camel-builder bucket, never the bot's; told so once it's used.
  const heard: number[] = [];
  const preview = { bot: "on-bot", preview: { owner: "ana", budget: async () => { throw new Error("not read with credits on"); } }, spent: (usd: number) => heard.push(usd) };
  await ai.run(preview, { prompt: "try it" });
  assert.deepEqual([camelRun.runs.at(-1).subject, camelRun.runs.at(-1).bucket, camelRun.runs.at(-1).spendLimit], ["ana", "builder", undefined]);
  assert.deepEqual(heard, [0.6]);
  camelRun.endUser("ana").spent.builder = 10_000_000;
  await assert.rejects(quiet(() => ai.run(preview, { prompt: "more" })), /camel-builder's own daily limit \(\$10, separate from your bots' AI budget\), which pays for AI in previews, is used up/);
  await assert.rejects(ai.run({ bot: "on-bot", preview: { owner: "", budget: async () => 1 } }, { prompt: "x" }), /AI is not available in previews here/);
});

test("the dashboard's camel-builder spend with credits: camelRun's builder bucket less previews' own row; a day over closes on its last reading", async () => {
  const credits = creditsOf();
  await db.query("insert into users (id, name) values ('cap', 'Cap')");
  await db.query("insert into builder_agents (owner, agent, setup, spend_day, spend_agent, spend_before) values ('cap', 'agent-cap', '[]', (now() at time zone 'utc')::date, 'agent-cap', 0)");
  await db.query("insert into builder_sends (owner) values ('cap')");
  await db.query("insert into builder_preview_spend (owner, day, usd) values ('cap', (now() at time zone 'utc')::date, 0.5)");
  camelRun.endUser("cap").spent.builder = 2_000_000;
  assert.equal(await creditBuilderSpent(db, credits, "cap"), 1.5);
  const read = () => { throw new Error("no agent limits with credits"); };
  const done = await captureBuilderSpend(db, read, { credit: (owner, signal) => creditBuilderSpent(db, credits, owner, signal) });
  assert.deepEqual(done, { closed: 0, read: 1, failed: 0 });
  const row = async () => (await db.query("select usd::float as usd, closed from builder_spend_daily where owner = 'cap'")).rows[0];
  assert.deepEqual(await row(), { usd: 1.5, closed: false });
  // A day that is over: not read again (camelRun answers for today only), closed on its last reading. Two days back, so
  // the 2 minutes after UTC midnight (SPEND_LIMITS.closeAfterMs, when yesterday isn't closed yet) can't fail it.
  await db.query("update builder_agents set spend_day = spend_day - 2 where owner = 'cap'");
  await db.query("update builder_spend_daily set day = day - 2 where owner = 'cap'");
  const closed = await captureBuilderSpend(db, read, { credit: (owner, signal) => creditBuilderSpent(db, credits, owner, signal) });
  assert.deepEqual(closed, { closed: 1, read: 0, failed: 0 });
  assert.deepEqual(await row(), { usd: 1.5, closed: true });
});

test("a node with END_USER_CREDITS=on: camel-builder's agent spends from the person's builder bucket, refused once it is used; the operator's budget view is camelRun's", async () => {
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
    camelRun: { url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, builderLimits: { dailyUsd: 10 }, endUserCredits: "on" },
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
  assert.deepEqual(fake.credits.settings.allowances, { builder: 10_000_000, "bot:*": 1_000_000, triage: 10_000_000, default: 10_000_000, "*": 0 });

  const state = new URL((await fetch(`${node.url}/auth/discord`, { redirect: "manual" })).headers.get("location")!).searchParams.get("state")!;
  const cookie = (await fetch(`${node.url}/auth/discord/callback?code=eve:${state}&state=${state}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0];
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
  assert.match(blocked.body.error.message, /^camel-builder's own daily limit \(\$10, separate from your bots' AI budget\) is used up\. It resets in /);
  assert.equal(agent.prompts.length, prompts);
  // And so is a drawing (camelRun refuses it: 402 END_USER_CREDIT), in the same words, its slot given back.
  const mcp = (request: Request) => fetch(`${node.url}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit);
  const drawn = await quiet(() => fake.runtime.callTool(mcp, `${publicUrl}/builder/mcp`, "draw_picture", { prompt: "a camel", kind: "picture" }, { subject: user.id, context: { builder: "user" }, agent: agent.id }));
  assert.equal(drawn.isError, true);
  assert.match((drawn.content[0] as { text: string }).text, /camel-builder's own daily limit \(\$10, separate from your bots' AI budget\) is used up\. It resets in .* No more pictures until then\./);
  assert.deepEqual([fake.images.at(-1).subject, fake.images.at(-1).bucket], [user.id, "builder"]);

  // The operator's budget view: camelRun's count of each bot's day, the person's balance and ledger; setting their own
  // sets their allowance in camelRun first.
  const ops = { authorization: "Bearer ops-token" };
  await node.db.query("insert into app_bots (bot, owner) values ('eve-bot', $1) on conflict (bot) do nothing", [user.id]);
  fake.endUser(user.id).spent["bot:eve-bot"] = 250_000;
  const view = await call("GET", `/ops/budget/${user.id}`, undefined, ops);
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.deepEqual([view.body.source, view.body.bots.map((bot: any) => [bot.id, bot.spentTodayUsd]), view.body.credit.balanceUsd, view.body.credit.ownUsd], ["camelRun", [["eve-bot", 0.25]], 0, null]);
  const set = await call("POST", "/ops/budget", { user: user.id, usd: 3, author: "test" }, ops);
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual([fake.endUser(user.id).allowances, set.body.ownUsd, set.body.credit.ownUsd], [{ "bot:*": 3_000_000 }, 3, 3]);
  // camelRun refusing it changes nothing here either (down: the SDK retries a lone 503).
  fake.down("PATCH", /^\/v1\/end-users\//, 503);
  const failed = await call("POST", "/ops/budget", { user: user.id, usd: 4, author: "test" }, ops);
  assert.equal(failed.status, 502);
  assert.equal(Number((await node.db.query("select ai_daily_usd from users where id = $1", [user.id])).rows[0].ai_daily_usd), 3);
});

test("staged (END_USER_CREDITS_OWNERS): the tenant's `default` bucket open for everyone else's agents, none for the covered owners", async () => {
  const owners = OwnerAllowlist.parse("END_USER_CREDITS_OWNERS", "team, tess", ["teamy"]);
  const credits = creditsOf({ owners });
  assert.deepEqual([credits.covers("teamy"), credits.covers("tess"), credits.covers("someone"), credits.covers(null)], [true, true, false, false]);
  assert.equal(credits.for("someone"), undefined);
  await credits.configure();
  assert.deepEqual(camelRun.credits.settings.allowances, { builder: 10_000_000, "bot:*": 1_000_000, triage: 10_000_000, default: STAGED_DEFAULT_USD * 1e6, "*": 0 });
  assert.deepEqual([camelRun.endUser("teamy").allowances, camelRun.endUser("tess").allowances], [{ default: 0 }, { default: 0 }]);
  // For everyone (the setting removed): `default` keeps a safety net of the builder's day, and the owners the staged
  // rollout gave none get it back, so a run that names no bucket is bounded rather than refused.
  await creditsOf({ formerlyCovered: ["teamy", "tess"] }).configure();
  assert.deepEqual(camelRun.credits.settings.allowances, { builder: 10_000_000, "bot:*": 1_000_000, triage: 10_000_000, default: 10_000_000, "*": 0 });
  assert.deepEqual([camelRun.endUser("teamy").allowances, camelRun.endUser("tess").allowances], [{ default: 10_000_000 }, { default: 10_000_000 }]);

  assert.equal(OwnerAllowlist.parse("X_OWNERS", undefined).all, true);
  assert.equal(OwnerAllowlist.parse("X_OWNERS", " , ").all, true);
  assert.throws(() => OwnerAllowlist.parse("X_OWNERS", "ana; drop"), /X_OWNERS: "ana;" is not a user id/);
  assert.throws(() => OwnerAllowlist.parse("X_OWNERS", "team", []), /names nobody/);
});

test("staged: ctx.ai and agent turns name a subject and bucket for covered owners only; everyone else's keep camel-bots' budgets", async () => {
  await db.query("insert into users (id, name) values ('teamy', 'Teamy'), ('someone', 'Someone') on conflict do nothing");
  await db.query("insert into app_bots (bot, owner) values ('team-bot', 'teamy'), ('user-bot', 'someone')");
  camelRun.settings.runCostUsd = 0.1;
  camelRun.credits.runMs = 0;
  const credits = creditsOf({ owners: new OwnerAllowlist(["teamy"]) });
  await credits.configure();
  const ai = new CamelRunAi({ db, url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1, previewDailyUsd: 10, credits });
  await ai.run("team-bot", { prompt: "hi" });
  assert.deepEqual([camelRun.runs.at(-1).subject, camelRun.runs.at(-1).bucket, camelRun.runs.at(-1).spendLimit], ["teamy", "bot:team-bot", undefined]);
  await ai.run("user-bot", { prompt: "hi" });
  assert.deepEqual([camelRun.runs.at(-1).subject, camelRun.runs.at(-1).bucket, camelRun.runs.at(-1).spendLimit], [undefined, undefined, { usd: 1 }]);
  // A preview of someone not covered: their camel-builder budget, as with credits off.
  await ai.run({ bot: "user-bot", preview: { owner: "someone", budget: async () => 5 } }, { prompt: "try" });
  assert.deepEqual([camelRun.runs.at(-1).subject, camelRun.runs.at(-1).bucket, camelRun.runs.at(-1).spendLimit], [undefined, undefined, { usd: 5 }]);

  const manifest = { agents: { helper: { instructions: "Answer briefly." } } } as unknown as BotManifest;
  const agents = new BotAgents({
    db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, versions: { released: async () => ({ manifest }) } as unknown as Versions,
    node: "staged", dailyUsd: 1, credits,
  } as ConstructorParameters<typeof BotAgents>[0]);
  const event = { kind: "schedule", at: Date.now(), guild: null, channel: null, user: null } as unknown as BotEvent;
  const promptOf = async (bot: string) => {
    const { turn } = await agents.send({ bot, event: { ...event, bot } as BotEvent, name: null, key: "k", text: "hello", options: {} });
    const agent = [...camelRun.agents.values()].find(entry => entry.prompts.some(prompt => prompt.requestId === turn))!;
    return agent.prompts.find(prompt => prompt.requestId === turn) as { bucket?: string; spendLimit?: { usd: number } };
  };
  assert.equal((await promptOf("team-bot")).bucket, "bot:team-bot");
  const theirs = await promptOf("user-bot");
  assert.equal(theirs.bucket, undefined);
  assert.ok(theirs.spendLimit && theirs.spendLimit.usd > 0, "camel-bots' own limit");
  // Their agent acts for them all the same (its subject), so camelRun meters it: from `default`, open while staged.
  // For everyone too: `default` keeps a safety net, so an agent whose run names no bucket is not refused.
  await creditsOf().configure();
  await promptOf("user-bot");
  await db.query("delete from bot_agent_turns; delete from app_bots where bot in ('team-bot', 'user-bot')");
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
    node: "made", dailyUsd: 1, credits,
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

  // Staged, an owner not covered: no bucket (camel-bots keeps their budgets).
  await db.query("insert into app_bots (bot, owner) values ('unstaged-bot', 'someone-else')");
  const staged = new BotAgents({
    db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, versions: { released: async () => ({ manifest }) } as unknown as Versions,
    node: "made", dailyUsd: 1, credits: creditsOf({ owners: new OwnerAllowlist(["maker"]) }),
  } as ConstructorParameters<typeof BotAgents>[0]);
  const other = await staged.send({ bot: "unstaged-bot", event: { ...event, bot: "unstaged-bot" } as BotEvent, name: null, key: "made", text: "hello", options: {} });
  const otherAgent = [...camelRun.agents.values()].find(entry => entry.prompts.some(prompt => prompt.requestId === other.turn))!;
  assert.equal(otherAgent.bucket, undefined);
  await creditsOf().configure();
  await db.query("delete from bot_agent_turns; delete from app_bots where bot in ('made-bot', 'unstaged-bot')");
});

test("the backfill's buckets, by agent key: camel-builder and workers the builder's, bots' agents their bot's, previews the builder's, triage its own; others untouched", () => {
  const hash = "0123456789abcdef0123456789abcdef";
  const cases: Array<[Parameters<typeof bucketOfAgent>[0], string | null]> = [
    [{ id: "a", key: "camel-builder-300000000000000001", name: "camel-builder" }, "builder"],
    [{ id: "a", key: "camel-builder-1a2b3c4d-300000000000000001", name: "camel-builder" }, "builder"],
    [{ id: "a", key: "bot-worker-dice", name: "bot-worker" }, "builder"],
    [{ id: "a", key: `cb-dice-${hash}`, name: "dice/helper/k" }, "bot:dice"],
    [{ id: "a", key: `cb-my-dice-bot-${hash}`, name: "my-dice-bot/helper/k" }, "bot:my-dice-bot"],
    [{ id: "a", key: `cb-dice-${hash}`, name: "dice/preview/helper/k" }, "builder"],
    [{ id: "a", key: "camel-triage", name: "camel-triage" }, "triage"],
    [{ id: "a", key: "camel-triage-staging-example", name: "camel-triage" }, "triage"],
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
    assert.deepEqual([end.phase, end.error], ["error", { code: "budget", message: used }]);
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

test("END_USER_CREDITS=on with camelRun down: the node's setup doesn't block, keeps trying with backoff, raises end_user_credits, and clears it once configured", async () => {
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
