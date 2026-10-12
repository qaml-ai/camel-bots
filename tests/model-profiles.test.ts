// Models are camel's choice (src/app/models.ts, docs/agents.md "Models"): profiles found in camelRun (or not), ctx.ai
// naming bots-fast and ignoring the bot's model, which models served each call, the watcher's model_fallback finding,
// the ops rows, and the warnings a draft or release gets for a model it still sets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { CamelRunAi } from "../src/app/ai.ts";
import { MODEL_KINDS, ModelProfiles, pruneModelCalls, recordModelCall, SEED_PROFILES } from "../src/app/models.ts";
import { modelWarnings } from "../src/runtime/model-warnings.ts";
import { modelFallback } from "../src/ops/watcher.ts";
import { modelCalls, modelRows } from "../src/ops/queries.ts";
import { testDatabase } from "./storage-helpers.ts";

/** camelRun's GET /v1/model-profiles (null: a camelRun before them, a 404) and stateless runs (POST /v1/runs). */
async function fakeCamelRun() {
  const state = {
    profiles: null as null | Array<{ name: string; models: string[]; health?: unknown[] }>,
    fail: false,
    asked: 0,
    runs: [] as any[],
    /** usage.models of the next runs. */
    served: undefined as Record<string, number> | undefined,
  };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/model-profiles") {
      state.asked++;
      if (state.fail) { res.statusCode = 503; return res.end(JSON.stringify({ error: "down" })); }
      if (!state.profiles) { res.statusCode = 404; return res.end(JSON.stringify({ error: "Not found" })); }
      return res.end(JSON.stringify({ data: state.profiles }));
    }
    if (req.method === "POST" && req.url === "/v1/runs") {
      const body = JSON.parse(text);
      state.runs.push(body);
      return res.end(JSON.stringify({
        id: `run_${state.runs.length}`, status: "completed", text: "hi", output: null, error: null,
        usage: { costUsd: 0.01, ...(state.served ? { models: state.served } : {}) }, toolCalls: [], toolErrors: [], sourceErrors: [], files: [], expiresAt: null,
      }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: `no ${req.method} ${req.url}` }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, state, close: () => { server.closeAllConnections(); server.close(); } };
}

const captureLogs = () => {
  const lines: any[] = [];
  const log = console.log;
  console.log = (line: unknown) => { try { lines.push(JSON.parse(String(line))); } catch { lines.push(line); } };
  return { lines, restore: () => { console.log = log; } };
};

test("model profiles: none on a camelRun before them (404), the kind's profile once camelRun has it, asked again after a while", async () => {
  const camelRun = await fakeCamelRun();
  let now = 1_000_000;
  try {
    const models = new ModelProfiles({ url: camelRun.url, apiKey: "k", recheckMs: 60_000, now: () => now });
    assert.equal(await models.model("ai"), undefined);
    assert.equal(await models.model("agent"), undefined);
    assert.equal(camelRun.state.asked, 1, "one ask, kept");
    assert.deepEqual(models.snapshot(), { profiles: null, at: now });
    // The chain is the seed's until camelRun has one.
    assert.deepEqual(models.chain("bots-fast"), SEED_PROFILES["bots-fast"].models);

    // camelRun gains profiles: seen once the answer is stale; a tenant without bots-agent sends no model for agents.
    camelRun.state.profiles = [{ name: "bots-fast", models: ["anthropic/claude-haiku-5-5", "openrouter/anthropic/claude-haiku-5.5"] }];
    now += 30_000;
    assert.equal(await models.model("ai"), undefined);
    now += 31_000;
    assert.equal(await models.model("ai"), "profile:bots-fast");
    assert.equal(await models.model("agent"), undefined);
    assert.equal(models.profileOf("ai"), "bots-fast");
    assert.equal(models.profileOf("agent"), null);
    assert.deepEqual(models.chain("bots-fast"), ["anthropic/claude-haiku-5-5", "openrouter/anthropic/claude-haiku-5.5"]);

    // camelRun failing: the last answer stands (and is asked again sooner).
    camelRun.state.fail = true;
    now += 61_000;
    assert.equal(await models.model("ai"), "profile:bots-fast");
    // Concurrent asks share one request.
    camelRun.state.fail = false;
    camelRun.state.profiles.push({ name: "bots-agent", models: ["anthropic/claude-sonnet-5-5"] });
    now += 61_000;
    const asked = camelRun.state.asked;
    assert.deepEqual(await Promise.all([models.model("agent"), models.model("agent"), models.model("ai")]), ["profile:bots-agent", "profile:bots-agent", "profile:bots-fast"]);
    assert.equal(camelRun.state.asked, asked + 1);
  } finally { camelRun.close(); }
});

test("the seed's profiles are the kinds', with 1-8 provider/model refs each", () => {
  assert.deepEqual(Object.keys(SEED_PROFILES).sort(), Object.values(MODEL_KINDS).sort());
  for (const [name, profile] of Object.entries(SEED_PROFILES)) {
    assert.match(name, /^[a-z0-9][a-z0-9-]{0,62}$/);
    assert.ok(profile.models.length >= 1 && profile.models.length <= 8, name);
    for (const model of profile.models) assert.match(model, /^[a-z0-9-]+\/\S+$/, model);
    assert.equal(new Set(profile.models).size, profile.models.length, name);
  }
});

test("ctx.ai names bots-fast (never the bot's model), records which models served it, and says once that a model was ignored", async () => {
  const camelRun = await fakeCamelRun();
  const logs = captureLogs();
  try {
    const { pool } = await testDatabase();
    const db = pool();
    const models = new ModelProfiles({ url: camelRun.url, apiKey: "k" });
    const ai = new CamelRunAi({ db, url: camelRun.url, apiKey: "k", dailyUsd: 1, models });

    // Before profiles: no model at all (camelRun's default), even when the bot asked for one.
    await ai.run("b1", { prompt: "hi", modelIgnored: true });
    assert.equal(camelRun.state.runs[0].model, undefined);

    const fresh = new ModelProfiles({ url: camelRun.url, apiKey: "k" });
    const routed = new CamelRunAi({ db, url: camelRun.url, apiKey: "k", dailyUsd: 1, models: fresh });
    camelRun.state.profiles = [{ name: "bots-fast", models: ["anthropic/claude-haiku-5-5", "openrouter/anthropic/claude-haiku-5.5"] }];
    camelRun.state.served = { "anthropic/claude-haiku-5-5": 1 };
    await routed.run("b1", { prompt: "hi", modelIgnored: true });
    await routed.run("b1", { prompt: "again", modelIgnored: true });
    assert.equal(camelRun.state.runs[1].model, "profile:bots-fast");
    // Failed over within the run: the primary served none of it.
    camelRun.state.served = { "openrouter/anthropic/claude-haiku-5.5": 2 };
    await routed.run("b2", { prompt: "hi" });
    // A camelRun that doesn't say which models served records nothing.
    camelRun.state.served = undefined;
    await routed.run("b2", { prompt: "hi" });

    const { rows } = await db.query("select bot, kind, profile, model, models, primary_model, fallback from ai_model_calls order by id");
    assert.deepEqual(rows, [
      { bot: "b1", kind: "ai", profile: "bots-fast", model: "anthropic/claude-haiku-5-5", models: { "anthropic/claude-haiku-5-5": 1 }, primary_model: "anthropic/claude-haiku-5-5", fallback: false },
      { bot: "b1", kind: "ai", profile: "bots-fast", model: "anthropic/claude-haiku-5-5", models: { "anthropic/claude-haiku-5-5": 1 }, primary_model: "anthropic/claude-haiku-5-5", fallback: false },
      { bot: "b2", kind: "ai", profile: "bots-fast", model: "openrouter/anthropic/claude-haiku-5.5", models: { "openrouter/anthropic/claude-haiku-5.5": 2 }, primary_model: "anthropic/claude-haiku-5-5", fallback: true },
    ]);
    // Logged once per bot and place, per process (each ModelProfiles is one).
    assert.deepEqual(logs.lines.filter(line => line?.type === "ai_model_ignored"), [{ type: "ai_model_ignored", bot: "b1", where: "ctx.ai" }, { type: "ai_model_ignored", bot: "b1", where: "ctx.ai" }]);

    // The ops view's numbers.
    const served = await modelCalls(db);
    assert.deepEqual(served.map(row => [row.kind, row.profile, row.model, row.calls24h, row.fallback24h]), [
      ["ai", "bots-fast", "anthropic/claude-haiku-5-5", 2, 0],
      ["ai", "bots-fast", "openrouter/anthropic/claude-haiku-5.5", 1, 1],
    ]);
    const shown = await modelRows(db, [{ profile: "bots-fast", models: ["anthropic/claude-haiku-5-5", "amazon-bedrock/global.anthropic.claude-haiku-5-5"], health: [{ model: "anthropic/claude-haiku-5-5", state: "cooling", until: 0, reason: "rate limited" }] }]);
    assert.deepEqual(shown.map(row => [row.position, row.model, row.health, row.calls_24h, row.fallback_24h]), [
      [1, "anthropic/claude-haiku-5-5", "cooling", 2, 1],
      [2, "amazon-bedrock/global.anthropic.claude-haiku-5-5", null, 0, 1],
      [null, "openrouter/anthropic/claude-haiku-5.5", null, 1, 1],
    ]);

    // Kept a week.
    await db.query("update ai_model_calls set at = now() - interval '8 days' where bot = 'b2'");
    await pruneModelCalls(db);
    assert.equal((await db.query("select count(*)::int as n from ai_model_calls")).rows[0].n, 2);
  } finally { logs.restore(); camelRun.close(); }
});

test("the watcher's model_fallback: a profile whose first model served none of 3+ calls in the window", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const call = (profile: string, models: Record<string, number>, primary = "anthropic/claude-sonnet-5-5") =>
    recordModelCall(db, { bot: "b", kind: "agent", profile, primary, models });
  await call("bots-agent", { "openrouter/anthropic/claude-sonnet-5.5": 3 });
  await call("bots-agent", { "openrouter/anthropic/claude-sonnet-5.5": 1 });
  assert.deepEqual(await modelFallback(db), [], "2 calls: not yet");
  await call("bots-agent", { "amazon-bedrock/global.anthropic.claude-sonnet-5-5": 1, "openrouter/anthropic/claude-sonnet-5.5": 1 });
  // Another profile doing fine, and one whose primary served some of a call (not a fallback).
  for (let i = 0; i < 3; i++) await call("bots-fast", { "anthropic/claude-haiku-5-5": 1 }, "anthropic/claude-haiku-5-5");
  const [finding, ...rest] = await modelFallback(db);
  assert.deepEqual(rest, []);
  assert.equal(finding.key, "model_fallback:bots-agent");
  assert.equal(finding.check, "model_fallback");
  assert.match(finding.summary, /bots-agent: its first model \(anthropic\/claude-sonnet-5-5\) served none of 3 calls in 15 min; openrouter\/anthropic\/claude-sonnet-5\.5 is serving them/);
  // The primary serving one call in the window clears it.
  await call("bots-agent", { "anthropic/claude-sonnet-5-5": 1, "openrouter/anthropic/claude-sonnet-5.5": 1 });
  assert.deepEqual(await modelFallback(db), []);
  // Calls older than the window don't count.
  await db.query("update ai_model_calls set at = now() - interval '20 minutes'");
  for (let i = 0; i < 3; i++) await call("bots-agent", { "openrouter/anthropic/claude-sonnet-5.5": 1 });
  assert.equal((await modelFallback(db)).length, 1);
});

test("a model the code or manifest sets is a warning, never a problem", () => {
  const manifest = { agents: { support: { instructions: "Help", model: "anthropic/claude-opus-5" }, plain: { instructions: "Hi" } } } as any;
  const sources = {
    "bot.ts": [
      `export default {`,
      `  async message(event, ctx) {`,
      `    const a = await ctx.ai({ prompt: "hi", model: "openai/gpt-6-sol" });`,
      `    const b = await ctx.ai({ prompt: "no model here" });`,
      `    const c = await ctx.ai({ "model": "x", prompt: "quoted" });`,
      `  },`,
      `};`,
    ].join("\n"),
    "lib/notes.md": "ctx.ai({ model: 'not code' })",
    "lib/other.ts": "export const model = 'not a call';",
  };
  assert.deepEqual(modelWarnings(manifest, sources), [
    "manifest.agents.support.model is ignored: camel picks the model for agents (remove it)",
    "bot.ts:3: ctx.ai's model is ignored: camel picks the model (remove it)",
    "bot.ts:5: ctx.ai's model is ignored: camel picks the model (remove it)",
  ]);
  assert.deepEqual(modelWarnings({ agents: { plain: { instructions: "Hi" } } }, { "bot.ts": "await ctx.ai({ prompt: 'hi' });" }), []);
});
