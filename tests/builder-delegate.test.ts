// BUILDER_DELEGATE (src/api/builder.ts): `multi` (the default: today's camel-builder, which hands a request about 2 or
// more bots to their workers and writes one bot's code itself) and `always` (every bot's code goes to that bot's worker,
// src/api/bot-workers.ts, and camel-builder talks with the person and keeps what isn't code). Each mode's prompt and its
// size, the definition revised (applied to live builders) when the mode changes and the workers' left as they are, and
// on a real node in `always` mode: a one-bot request handed to the bot's worker, what the person adds mid-task queued on
// that same worker, camel-builder reading a held bot but never saving one, the cap on tasks, settings still its own, and
// the ChatGPT app's turn followed on to the worker's answer (followTurn), with how long that takes once the worker ends.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AgentInput } from "@camelai/run";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { BUILDER_DM_LIMITS } from "../src/app/builder-dm.ts";
import type { RequestRecord } from "../src/app/camelrun.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { BUILDER_INSTRUCTIONS, BUILDER_PROMPTS, Builder, DELEGATE_SECTIONS, builderDelegate, definitionKey } from "../src/api/builder.ts";
import { MAX_WORKERS, WORKER_INSTRUCTIONS, WORKER_TOOLS, workerDefinitionKey, workerKey } from "../src/api/bot-workers.ts";
import { followTurn } from "../src/api/mcp.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const doc = (name: string) => readFileSync(new URL(`../docs/${name}`, import.meta.url), "utf8");
/** The guide's sections about writing a bot's code: the workers', not camel-builder's, in `always` mode. */
const CODE_SECTIONS = ["How you work", "The bot module", "ctx", "Agents: conversations with tools"];

test("each mode's prompt: multi is today's guide as it was, always leaves the code to the workers, and both fit 32,000 characters", () => {
  // multi: exactly what camel-builder was told before BUILDER_DELEGATE, so a deploy that keeps it makes no revision.
  assert.equal(BUILDER_PROMPTS.multi, BUILDER_INSTRUCTIONS);
  assert.equal(BUILDER_INSTRUCTIONS, [doc("builder.md"), doc("bot-authoring.md")].join("\n"));
  const always = BUILDER_PROMPTS.always;
  assert.match(always, /^# You are camel-builder\n/);
  assert.deepEqual(always.split("\n").filter(line => line.startsWith("## ")).map(line => line.slice(3)), [...DELEGATE_SECTIONS]);
  for (const section of [...CODE_SECTIONS, "Several bots at once: workers"]) assert.doesNotMatch(always, new RegExp(`^## ${section}$`, "m"), section);
  // Neither the SDK's shapes nor storage: the workers'.
  assert.doesNotMatch(always, /Every table needs a `PRIMARY KEY`|satisfies Bot|ctx\.sql\.query/);
  // What it keeps: settings, releases, tokens, which bot; and what it says to the worker and the person.
  for (const kept of [/`publish_bot`/, /`request_bot_token`/, /`create_bot`/, /`set_bot_profile`/, /`ask_user` \("Which bot\?"\)/, /never ask it for one/]) assert.match(always, kept);
  assert.match(always, /Any change to a bot's code goes to that bot's worker: `work_on_bot` with the whole request/);
  assert.match(always, /`work_on_bot` again with just that\. It queues\s+behind the task under way, on the same worker/);
  assert.match(always, /Its `questions` are for the person: ask them \(`ask_user` when there are choices\), then hand the answers to\s+the worker/);
  assert.match(always, /end your turn: don't\s+wait for it or check on it/);
  assert.match(always, /## What bots can do\n/);
  // Every section once, each separated by one blank line, as the guides write them.
  assert.doesNotMatch(always, /\n\n\n/);
  // The worker keeps all it needs to write code: the code sections and the storage guide.
  for (const section of CODE_SECTIONS) assert.match(WORKER_INSTRUCTIONS, new RegExp(`^## ${section}$`, "m"), section);
  assert.match(WORKER_INSTRUCTIONS, /Every table needs a `PRIMARY KEY`/);
  const sizes = { multi: BUILDER_PROMPTS.multi.length, always: always.length, worker: WORKER_INSTRUCTIONS.length };
  console.log(JSON.stringify({ type: "builder_prompt_sizes", ...sizes }));
  for (const [name, size] of Object.entries(sizes)) assert.ok(size <= 32_000, `${name}: ${size} characters`);
  assert.ok(sizes.always < sizes.multi / 2, `always is less than half of multi: ${sizes.always} of ${sizes.multi}`);
});

test("BUILDER_DELEGATE: multi when unset, always, and nothing else", () => {
  assert.equal(builderDelegate(undefined), "multi");
  assert.equal(builderDelegate(""), "multi");
  assert.equal(builderDelegate("multi"), "multi");
  assert.equal(builderDelegate("always"), "always");
  assert.throws(() => builderDelegate("ALWAYS"), /BUILDER_DELEGATE is one of multi, always: not "ALWAYS"/);
});

const APP = "500000000000000001";
const USERS = {
  ana: { id: "300000000000000021", username: "ana", global_name: "Ana", avatar: null },
};
const publicUrl = "https://bots.example";
const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new V8Exec({ prespawn: 0 });
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
    return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
  }
  const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
  if (req.path === "/users/@me" && user) return { body: USERS[user] };
  if (req.path === "/users/@me/guilds" && user) return { body: [] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "delegate-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch, builderDelegate: "always" },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

const signIn = async (user: keyof typeof USERS) => {
  const state = new URL((await fetch(`${node.url}/auth/discord`, { redirect: "manual" })).headers.get("location")!).searchParams.get("state")!;
  return (await fetch(`${node.url}/auth/discord/callback?code=${user}:${state}&state=${state}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0];
};
const ana = await signIn("ana");
const api = async (cookie: string, method: string, path: string) => {
  const response = await fetch(`${node.url}${path}`, { method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}) } });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};

type Identity = { subject: string; context: Record<string, unknown>; agent: string; parentAgentId?: string; rootAgentId?: string };
const tools = `${publicUrl}/builder/mcp`;
const mcp = camelRun.recorded(request => fetch(`${node.url}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
const asAna: Identity = { subject: USERS.ana.id, context: { builder: "user" }, agent: (await api(ana, "POST", "/api/builder/session")).body.agentId };
/** A tools/call as camelRun makes it, in camel-builder's run `run` (its identity token's `req`): the raw MCP result. */
const call = async (name: string, args: Record<string, unknown>, as: Identity, key?: string, run = "run_1") => {
  const params = { name, arguments: args, ...(key ? { _meta: { "agent-runtime/idempotencyKey": key } } : {}) };
  const token = await camelRun.runtime.token(as, tools, { claims: { req: run } });
  const request = new Request(tools, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) });
  return (await (await mcp(request)).json()).result;
};
const tool = async (name: string, args: Record<string, unknown>, as: Identity = asAna, key?: string, run?: string) => {
  const result = await call(name, args, as, key, run);
  const text = (result.content[0] as { text: string }).text;
  return { error: result.isError === true, value: result.isError || result._meta?.["camelrun/spawn"] ? text : JSON.parse(text), result };
};
/** The tasks camel-builder's run `run` handed over (builder_worker_tasks), as Builder.handedTasks reads them. */
const handed = async (run: string) => (await db.query("select request, agent, bot from builder_worker_tasks where builder_request = $1 order by created_at, request", [run])).rows.map(row => [row.request, row.agent, row.bot]);
const draftAt = (agent: string) => camelRun.agent(agent)!.mounts.find(mount => mount.path === "/bot");
const draftVolume = async (bot: string) => (await db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0].draft_volume;
const asWorker = (bot: string, agent: string): Identity => ({ subject: USERS.ana.id, context: { builder: "worker", bot }, agent, parentAgentId: asAna.agent, rootAgentId: asAna.agent });
/** As camelRun says: the worker runs a task (`running`) with `queued` behind it; no longer "just handed". */
const setTasks = async (agent: string, running: boolean, queued = 0) => {
  Object.assign(camelRun.agent(agent)!, { running, queuedRuns: queued });
  await db.query("update bot_workers set started_at = now() - interval '1 minute' where agent = $1", [agent]);
};

let dice = "";
let diceWorker = "";

test("always: the builder's definition carries the always prompt; a node started with the other mode revises it, and the workers' definition stays as it is", async () => {
  const definition = () => camelRun.definitions.get(definitionKey(publicUrl))!;
  assert.equal(definition().fields.systemPrompt, BUILDER_PROMPTS.always);
  assert.equal(definition().fields.applyOnUpdate, true, "a new revision reaches the live builders, conversations and all");
  const started = (delegate?: "multi" | "always") => new Builder({
    db: null as never, auth: null as never, bots: null as never, publicUrl, ...(delegate ? { delegate } : {}),
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  });
  const { revision } = definition();
  await started("always").definitionId();
  assert.equal(definition().revision, revision, "the same mode: no revision");
  // Switched off (BUILDER_DELEGATE unset): today's prompt again, as a new revision; and back on.
  await started().definitionId();
  assert.deepEqual([definition().revision, definition().fields.systemPrompt], [revision + 1, BUILDER_INSTRUCTIONS]);
  await started("always").definitionId();
  assert.deepEqual([definition().revision, definition().fields.systemPrompt], [revision + 2, BUILDER_PROMPTS.always]);
  // The workers' definition is the same in both modes: workers keep their revision, and their history.
  const workerDefinition = () => camelRun.definitions.get(workerDefinitionKey(publicUrl));
  for (const delegate of ["multi", "always"] as const) await started(delegate).workers.definitionId();
  assert.deepEqual([workerDefinition()!.revision, workerDefinition()!.fields.systemPrompt], [1, WORKER_INSTRUCTIONS]);
});

test("always: a one-bot request goes to the bot's worker; the bot stays open to camel-builder, read-only, and its save is refused", async () => {
  const made = await tool("create_bot", { description: "The dice bot", name: "dice" }, asAna, "create-1");
  assert.equal(made.error, false, made.value);
  dice = made.value.bot.id;
  // Opened read-only: camel-builder reads drafts, the workers write them.
  assert.deepEqual([draftAt(asAna.agent)?.volumeId, draftAt(asAna.agent)?.mode], [await draftVolume(dice), "ro"]);
  assert.match((await tool("save", {})).value, /A bot's code is its worker's to change and save: hand it the change with work_on_bot/);

  const handOff = await tool("work_on_bot", { bot: "dice", task: "Build a first version: /roll NdM" }, asAna, "call-1");
  assert.equal(handOff.error, false, handOff.value);
  const directive = handOff.result._meta["camelrun/spawn"];
  const worker = camelRun.agent(workerKey(publicUrl, dice))!;
  diceWorker = worker.id;
  assert.deepEqual([directive.agent, directive.name], [diceWorker, "bot-dice"]);
  // The worker writes its draft; camel-builder keeps it open, read-only.
  assert.deepEqual([draftAt(diceWorker)?.volumeId, draftAt(diceWorker)?.mode], [await draftVolume(dice), "rw"]);
  assert.deepEqual([draftAt(asAna.agent)?.volumeId, draftAt(asAna.agent)?.mode], [await draftVolume(dice), "ro"]);
  // Recorded with camel-builder's run, for those following it to the worker's answer.
  assert.deepEqual(await handed("run_1"), [["spawn_call-1", diceWorker, dice]]);
  // Made again (camelRun's retry): the same task.
  const again = await tool("work_on_bot", { bot: "dice", task: "Build a first version: /roll NdM" }, asAna, "call-1");
  assert.equal(again.result._meta["camelrun/spawn"].agent, diceWorker);
  assert.equal((await handed("run_1")).length, 1);
});

test("always: what the person adds mid-task is queued on the same worker; camel-builder reads the held bot but can't check, preview or save it", async () => {
  await setTasks(diceWorker, true);
  // Opening and reading it is fine: read-only for camel-builder.
  const opened = await tool("open_bot", { bot: "dice" });
  assert.equal(opened.error, false, opened.value);
  assert.equal(draftAt(asAna.agent)?.mode, "ro");
  for (const [name, args] of [["check", { bot: "dice" }], ["preview", { bot: "dice", kind: "message", content: "hi" }]] as const) {
    assert.match((await tool(name, args)).value, /A worker is working on dice/, name);
  }
  // "Also make it blue": the same worker, queued behind the task under way (camelRun answers queued: true).
  const more = await tool("work_on_bot", { bot: "dice", task: "Also make the replies blue embeds" }, asAna, "call-2", "run_2");
  assert.equal(more.error, false, more.value);
  assert.equal(more.result._meta["camelrun/spawn"].agent, diceWorker);
  assert.deepEqual(await handed("run_2"), [["spawn_call-2", diceWorker, dice]]);
  // Its worker done with both, the bot is camel-builder's to check and preview again (still not to save).
  await setTasks(diceWorker, false);
  assert.equal((await tool("check", { bot: "dice" })).error, false);
});

test(`always: at most ${MAX_WORKERS} tasks at once per person, queued ones too (each holds a share of camel-builder's budget)`, async () => {
  const more: string[] = [];
  for (const name of ["alpha", "beta"]) {
    const made = await tool("create_bot", { description: `The ${name} bot`, name }, asAna, `create-${name}`);
    more.push(made.value.bot.id);
  }
  // dice: one running and one queued; alpha: one running. That's 3.
  await tool("work_on_bot", { bot: "alpha", task: "Tidy up" }, asAna, "cap-alpha");
  await setTasks(camelRun.agent(workerKey(publicUrl, more[0]))!.id, true);
  await setTasks(diceWorker, true, 1);
  assert.match((await tool("work_on_bot", { bot: "beta", task: "Tidy up" }, asAna, "cap-beta")).value, /3 tasks are under way on this person's bots \(queued ones too\), the most at once/);
  assert.match((await tool("work_on_bot", { bot: "dice", task: "And another" }, asAna, "cap-dice")).value, /3 tasks are under way/);
  // dice's queued one starts: room for one more.
  await setTasks(diceWorker, true, 0);
  assert.equal((await tool("work_on_bot", { bot: "beta", task: "Tidy up" }, asAna, "cap-beta-2")).error, false);
  for (const bot of [dice, ...more]) await setTasks(camelRun.agent(workerKey(publicUrl, bot))!.id, false);
});

test("always: settings, releases and tokens stay camel-builder's; the worker has its draft's tools only", async () => {
  const worker = asWorker(dice, diceWorker);
  const listed = async (as: Identity) => (await (await mcp(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, as))).json()).result.tools.map((entry: { name: string }) => entry.name).sort();
  assert.deepEqual(await listed(worker), [...WORKER_TOOLS].sort());
  for (const name of ["update_bot", "publish_bot", "request_bot_token", "set_bot_profile", "list_installs", "work_on_bot"]) assert.ok((await listed(asAna)).includes(name), name);
  // A setting, while the worker works on the bot: camel-builder's to change.
  await setTasks(diceWorker, true);
  const updated = await tool("update_bot", { bot: "dice", description: "Rolls dice" });
  assert.equal(updated.error, false, updated.value);
  await setTasks(diceWorker, false);
  // The worker saves (its draft is rw at its /bot), as in multi.
  const description = (await (await mcp(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, asAna))).json()).result.tools.find((entry: { name: string }) => entry.name === "work_on_bot").description;
  assert.match(description, /A task for a worker that is busy queues behind its own; 3 tasks at once in all/);
});

/** A camelRun of runs and a camel-builder of tasks, in memory, for followTurn; `at` makes a run appear (or end) later. */
function followFakes(tasks: Array<{ request: string; agent: string; bot: string; createdAt: Date }>, delegate: "multi" | "always" = "always") {
  const runs = new Map<string, RequestRecord & { appearsAt?: number; endsAt?: number }>();
  const key = (agent: string, id: string) => `${agent}/${id}`;
  const view = (run: RequestRecord & { appearsAt?: number; endsAt?: number }) => {
    const { appearsAt: _a, endsAt, ...record } = run;
    return endsAt !== undefined && Date.now() < endsAt ? { id: record.id, state: "running" } : record;
  };
  const camelRun = {
    async requestOrNull(agent: string, id: string) {
      const run = runs.get(key(agent, id));
      return run && (run.appearsAt ?? 0) <= Date.now() ? view(run) as RequestRecord : null;
    },
    async request(agent: string, id: string, wait = 0) {
      const run = runs.get(key(agent, id));
      if (!run) throw Object.assign(new Error("no such run"), { status: 404 });
      const until = Date.now() + Math.min(wait, 2) * 1000;
      while (run.endsAt !== undefined && Date.now() < run.endsAt && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
      return view(run) as RequestRecord;
    },
  };
  const builder = {
    delegate,
    // The person's turn handed them all; the notification's turn none.
    async handedTasks(request: string) { return request === "mcp_1" ? tasks : []; },
    async pendingInputs() { return [] as AgentInput[]; },
  };
  return {
    deps: { camelRun: camelRun as never, builder: builder as never, asked: async (input: AgentInput) => input },
    run: (agent: string, id: string, reply: string, at: { appearsAt?: number; endsAt?: number } = {}) => runs.set(key(agent, id), { id, state: "completed", status: "completed", outcome: { result: { reply } }, ...at }),
  };
}

test("followTurn (the ChatGPT app): always, a one-bot turn is followed on to camel-builder's answer to the worker's notification, about a second after it lands", async () => {
  const handedAt = new Date();
  const fakes = followFakes([{ request: "spawn_k1", agent: "worker_1", bot: "dice", createdAt: handedAt }]);
  fakes.run("builder_1", "mcp_1", "dice's worker is on it.");
  // The worker takes 1.5 s; camelRun's notification turn appears 200 ms after it ends and answers in 300 ms.
  const ends = Date.now() + 1_500;
  fakes.run("worker_1", "spawn_k1", "", { endsAt: ends });
  fakes.run("builder_1", "child_spawn_k1", "Added /roll: try `/dice roll 2d6`.", { appearsAt: ends + 200, endsAt: ends + 500 });
  const started = Date.now();
  const result = await followTurn(fakes.deps, "builder_1", "mcp_1", Date.now() + 10_000);
  const after = Date.now() - ends;
  console.log(JSON.stringify({ type: "follow_latency", workerMs: ends - started, afterWorkerEndMs: after, noticeTurnMs: 500 }));
  assert.deepEqual(result, { requestId: "mcp_1", status: "done", reply: "dice's worker is on it.\n\nAdded /roll: try `/dice roll 2d6`." });
  // What the notification's own turn takes (500 ms here), and at most a second's poll for it to appear.
  assert.ok(after >= 500 && after < 1_700, `${after} ms after the worker ended`);
  // Short of the deadline: still working, with what camel-builder said so far; asked again, it carries on.
  const slow = followFakes([{ request: "spawn_k2", agent: "worker_1", bot: "dice", createdAt: new Date() }]);
  slow.run("builder_1", "mcp_1", "On it.");
  slow.run("worker_1", "spawn_k2", "", { endsAt: Date.now() + 60_000 });
  assert.deepEqual(await followTurn(slow.deps, "builder_1", "mcp_1", Date.now() + 1_500), { requestId: "mcp_1", status: "working", reply: "On it.", next: "The bot's worker is still on it: call get_builder_reply with this requestId." });
  // A task whose worker never started it (camelRun refused the spawn) is let go after a minute.
  const lost = followFakes([{ request: "spawn_k3", agent: "worker_1", bot: "dice", createdAt: new Date(Date.now() - 120_000) }]);
  lost.run("builder_1", "mcp_1", "On it.");
  assert.deepEqual(await followTurn(lost.deps, "builder_1", "mcp_1", Date.now() + 5_000), { requestId: "mcp_1", status: "done", reply: "On it." });
  // multi: the turn is its own run, as before.
  const multi = followFakes([{ request: "spawn_k1", agent: "worker_1", bot: "dice", createdAt: handedAt }], "multi");
  multi.run("builder_1", "mcp_1", "Both bots' workers are on it.");
  assert.deepEqual(await followTurn(multi.deps, "builder_1", "mcp_1", Date.now() + 5_000), { requestId: "mcp_1", status: "done", reply: "Both bots' workers are on it." });
});

test("DMs: camel-builder's answer to a worker's notification is looked for every second at first, so a one-bot answer starts streaming within about a second", () => {
  assert.ok(BUILDER_DM_LIMITS.noticePollMs <= 1_000);
  assert.ok(BUILDER_DM_LIMITS.noticeSoonMs >= 15_000, "past camelRun's sweep (15 s), which delivers a notification its node didn't");
});
