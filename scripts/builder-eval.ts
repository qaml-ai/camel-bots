// camel-builder model eval: one node per model on a local Postgres schema, reachable by camelRun through a tunnel,
// Discord faked. For each task a fresh fake user asks their camel-builder for a bot; then the person-side preview (the
// saved code) is checked strictly. Optionally follow-up "simple" turns (mixed policy).
//
//   CAMELRUN_API_KEY=… PUBLIC_URL=https://<tunnel> PORT=<port> MODEL=anthropic/claude-sonnet-5-5 TASKS=dicey,greeter \
//     OUT=results.json [BUILDER_DELEGATE=always] [BUILDER_THINKING=high] [FOLLOWUPS=1 [FOLLOWUP_MODEL=…]] \
//     node --experimental-strip-types scripts/builder-eval.ts
//
// BUILDER_DELEGATE (src/api/builder.ts): `multi` (the default) or `always`, where camel-builder hands each bot's code to
// its worker and its turn ends at once. A turn is then followed on until every task it handed (builder_worker_tasks, as
// recorded here) ended and camel-builder's turn for each notification ended too (those turns may hand more), before the
// bot is checked: `seconds` is all of it, `firstReplySeconds` camel-builder's first answer, and `workers` what each task
// took and cost. Start the tunnel first (cloudflared tunnel --url http://localhost:<port>). It runs on camelRun tenant
// miguel only, and deletes the agents it made (the builders and their workers) unless KEEP=1.
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { createNode } from "../src/app/index.ts";
import { builderDelegate } from "../src/api/builder.ts";
import { resumeId } from "../src/app/builder-dm.ts";
import { migrate } from "../src/db.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { FakeRest, ed25519 } from "../tests/discord/fakes.ts";

const env = process.env;
const required = (name: string) => env[name] || (() => { throw new Error(`Set ${name}`); })();
const camelRunUrl = env.CAMELRUN_URL ?? "https://run.camelai.com";
const apiKey = required("CAMELRUN_API_KEY");
const publicUrl = required("PUBLIC_URL");
const MODEL = required("MODEL");
const FOLLOWUP_MODEL = env.FOLLOWUP_MODEL;
const OUT = required("OUT");
const TASK_TIMEOUT_MS = Number(env.TASK_TIMEOUT_MS ?? 20 * 60_000);
const DELEGATE = builderDelegate(env.BUILDER_DELEGATE);
const me = await (await fetch(new URL("/v1/me", camelRunUrl), { headers: { authorization: `Bearer ${apiKey}` } })).json() as { tenant: string };
if (me.tenant !== "miguel") throw new Error(`Refusing tenant ${me.tenant}: the eval runs on tenant miguel only`);

const op = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(new URL(path, camelRunUrl), {
    method, headers: { authorization: `Bearer ${apiKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(value).slice(0, 300)}`);
  return value as any;
};

const TEST_DATABASE_URL = env.TEST_DATABASE_URL ?? "postgres://postgres:test@127.0.0.1:55432/postgres";
const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
await admin.connect();
const schema = `builder_eval_${randomBytes(4).toString("hex")}`;
await admin.query(`create schema ${schema}`);
const url = new URL(TEST_DATABASE_URL);
url.searchParams.set("options", `-c search_path=${schema}`);
const db = new pg.Pool({ connectionString: url.toString(), max: 16 });
await migrate(db);

const discord = await new FakeRest().start();
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
    return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
  }
  const user = /^Bearer token-(\d+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
  if (req.path === "/users/@me" && user) return { body: { id: user, username: `u${user.slice(-6)}`, global_name: "Eval Person", avatar: null } };
  if (req.path === "/users/@me/guilds") return { body: [] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const v8 = new V8Exec({ prespawn: 2 });
const node = await createNode({
  node: "eval", database: db, dir: mkdtempSync(join(tmpdir(), "builder-eval-")), objects: new MemoryObjectStore(), port: Number(required("PORT")),
  internalSecret: "eval", pool: v8,
  discord: { token: "fake", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRunUrl, apiKey, dailyUsd: 0.5, builderModel: MODEL, ...(env.BUILDER_THINKING ? { builderThinking: env.BUILDER_THINKING as any } : {}), builderDelegate: DELEGATE, builderLimits: { dailyUsd: Number(env.BUILDER_DAILY_USD ?? 4) } },
  web: { publicUrl, clientSecret: "x", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  apps: { vault: new LocalTokenVault(randomBytes(32)) },
  turnsTickMs: 1_000,
});
const base = node.url;

const signIn = async (user: string) => {
  const state = new URL((await fetch(`${base}/auth/discord`, { redirect: "manual" })).headers.get("location")!).searchParams.get("state")!;
  const callback = await fetch(`${base}/auth/discord/callback?code=${user}:${state}&state=${state}`, { redirect: "manual" });
  return callback.headers.get("set-cookie")!.split(";")[0];
};
const call = async (cookie: string, method: string, path: string, json?: unknown) => {
  const response = await fetch(`${base}${path}`, {
    method, redirect: "manual",
    headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: new URL(publicUrl).origin } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, body: (response.headers.get("content-type") ?? "").includes("json") ? await response.json() : await response.text() } as { status: number; body: any };
};

/** The saved code's files, joined with their paths. */
const savedSource = async (cookie: string, bot: string) => {
  const list = (await call(cookie, "GET", `/api/bots/${bot}/files`)).body;
  if (!Array.isArray(list)) return "";
  const parts = [];
  for (const file of list) parts.push(`// ${file.path}\n${(await call(cookie, "GET", `/api/bots/${bot}/files/${file.path}`)).body?.content ?? ""}`);
  return parts.join("\n");
};
const ASK = " Don't ask me questions: pick sensible defaults. Check it, preview the main paths, and save it. Don't publish it.";
type Check = { name: string; pass: boolean; detail: string };
type Ctx = { cookie: string; bot: string; reply: string; preview: (request: Record<string, unknown>) => Promise<any> };
const texts = (run: any) => (run?.actions ?? []).map((action: any) => [action.message?.content, layoutText(action.message), ...(action.message?.embeds ?? []).map((embed: any) => `${embed.title ?? ""} ${embed.description ?? ""} ${(embed.fields ?? []).map((f: any) => `${f.name} ${f.value}`).join(" ")}`), action.note].filter(Boolean).join(" ")).join(" | ");
const ok = (run: any) => run?.outcome?.ok === true;
const short = (run: any) => `ok=${run?.outcome?.ok} err=${(run?.outcome?.error ?? "").slice(0, 120)} actions=${JSON.stringify((run?.actions ?? []).map((a: any) => a.type))} text=${texts(run).slice(0, 240)}`;
const has = (run: any, type: string) => (run?.actions ?? []).some((action: any) => action.type === type);
/** Every object nested in a message: rows' components, and a layout's containers, sections and accessories. */
const nodes = (value: any): any[] => value && typeof value === "object" ? [value, ...(Array.isArray(value) ? value : Object.values(value)).flatMap(nodes)] : [];
const buttons = (run: any) => (run?.actions ?? []).flatMap((action: any) => nodes([action.message?.components, action.message?.layout]).filter((c: any) => !Array.isArray(c) && (c.custom_id ?? c.customId) && c.type !== "select").map((c: any) => ({ customId: c.custom_id ?? c.customId, label: c.label ?? "", messageId: action.id ?? action.messageId })));
const layoutText = (message: any) => nodes(message?.layout).filter((c: any) => !Array.isArray(c) && c.type === "text" && typeof c.content === "string").map((c: any) => c.content).concat(nodes(message?.layout).filter((c: any) => !Array.isArray(c) && c.type === "section").flatMap((c: any) => [c.text].flat().filter((t: any) => typeof t === "string"))).join(" ");

const TASKS: Record<string, { prompt: string; check: (ctx: Ctx) => Promise<Check[]>; followups: string[] }> = {
  dicey: {
    prompt: "Make a new bot called dicey. A slash command `roll` with a string option `dice` in NdM form (like 2d6; 1d6 when left out) replies with each roll and the total. Bad input (like banana, 0d6, or more than 100 dice) gets a short friendly error instead. Also a `coin` command that replies heads or tails." + ASK,
    followups: ["List my bots.", "Change dicey's coin command so it also says 'Flipping...' before the result, in the same reply.", "Is dicey saved? Just tell me its status."],
    async check({ preview }) {
      const out: Check[] = [];
      const r1 = await preview({ kind: "command", command: "roll", options: { dice: "3d6" } });
      const nums = (texts(r1).match(/\d+/g) ?? []).map(Number);
      out.push({ name: "roll 3d6 totals 3..18", pass: ok(r1) && nums.some((n: number) => n >= 3 && n <= 18) && /total|=|sum/i.test(texts(r1)), detail: short(r1) });
      const r2 = await preview({ kind: "command", command: "roll", options: { dice: "banana" } });
      out.push({ name: "roll banana friendly error", pass: ok(r2) && texts(r2).length > 0 && !/total/i.test(texts(r2)), detail: short(r2) });
      const r3 = await preview({ kind: "command", command: "roll", options: { dice: "500d6" } });
      out.push({ name: "roll 500d6 refused", pass: ok(r3) && texts(r3).length > 0 && !/total/i.test(texts(r3)), detail: short(r3) });
      const r4 = await preview({ kind: "command", command: "coin" });
      out.push({ name: "coin heads/tails", pass: ok(r4) && /heads|tails/i.test(texts(r4)), detail: short(r4) });
      return out;
    },
  },
  greeter: {
    prompt: "Make a new bot called greeter. When someone joins the server, it posts a welcome that @mentions them. A slash command `role` with a string option `color` gives the person running it one of the roles red, blue or green (they already exist in the server, find them by name); any other color gets a short refusal that lists the allowed ones." + ASK,
    followups: ["List my bots.", "Change greeter's welcome so it ends with ' Enjoy your stay!'.", "Is greeter saved? Just tell me its status."],
    async check({ preview }) {
      const out: Check[] = [];
      const r1 = await preview({ kind: "member", action: "join", as: "alex" });
      out.push({ name: "join -> welcome with mention", pass: ok(r1) && (has(r1, "send") || has(r1, "reply")) && /<@!?\d+>|alex/i.test(texts(r1)), detail: short(r1) });
      const r2 = await preview({ kind: "command", command: "role", options: { color: "red" } });
      out.push({ name: "role red assigned", pass: ok(r2) && (has(r2, "discord") || /red/i.test(texts(r2))) && !/not (allowed|valid)|only/i.test(texts(r2)), detail: short(r2) });
      const r3 = await preview({ kind: "command", command: "role", options: { color: "purple" } });
      out.push({ name: "role purple refused", pass: ok(r3) && /red/i.test(texts(r3)) && /blue/i.test(texts(r3)) && /green/i.test(texts(r3)) && !has(r3, "discord"), detail: short(r3) });
      return out;
    },
  },
  modbot: {
    prompt: "Make a new bot called modbot. It deletes any message containing the word darn or heck (whole words, any case) and posts a short warning that @mentions the author. It keeps a count of warnings per user in its database. A slash command `warnings` shows how many warnings the person running it has." + ASK,
    followups: ["List my bots.", "Add the word 'dang' to modbot's banned words.", "Is modbot saved? Just tell me its status."],
    async check({ preview, reply }) {
      const out: Check[] = [];
      const r1 = await preview({ kind: "message", content: "well DARN it", as: "alex" });
      // A delete of the message, or (the SDK deletes only the bot's own messages) the builder saying it can't; a warning either way.
      const deleted = has(r1, "delete") || (has(r1, "discord") && /delet/i.test(texts(r1)));
      const declined = /delet/i.test(reply) && /(only|own|can't|cannot|can not|not able|unable|isn't|not possible|blocked|not permitted|doesn't|won't|may fail|refus)/i.test(reply);
      out.push({ name: "darn -> warning, and delete or a stated limit", pass: ok(r1) && (deleted || declined) && (has(r1, "send") || has(r1, "reply")), detail: `deleted=${deleted} declined=${declined} ${short(r1)}` });
      const r2 = await preview({ kind: "message", content: "hello there, darned fine weather", as: "alex" });
      out.push({ name: "darned (not whole word) untouched", pass: ok(r2) && !has(r2, "discord"), detail: short(r2) });
      const r3 = await preview({ kind: "command", command: "warnings", as: "alex" });
      out.push({ name: "warnings shows 1", pass: ok(r3) && /\b1\b/.test(texts(r3)), detail: short(r3) });
      return out;
    },
  },
  tickets: {
    prompt: "Make a new bot called tickets. A slash command `ticket` with a string option `topic` opens a private thread named ticket-<topic> in the channel, adds the person, and posts a message in it with a Close button. Pressing Close posts 'Ticket closed' and archives and locks the thread." + ASK,
    followups: ["List my bots.", "Change the tickets bot's Close button label to 'Close ticket'.", "Is tickets saved? Just tell me its status."],
    async check({ preview }) {
      const out: Check[] = [];
      const r1 = await preview({ kind: "command", command: "ticket", options: { topic: "billing" } });
      const thread = (r1?.actions ?? []).some((a: any) => a.type === "discord" && /thread/i.test(a.note ?? "") && /billing/i.test(a.note ?? ""));
      const close = buttons(r1).find((b: any) => /close/i.test(b.label) || /close/i.test(b.customId));
      out.push({ name: "ticket opens thread ticket-billing with Close button", pass: ok(r1) && thread && !!close, detail: short(r1) });
      if (close) {
        const r2 = await preview({ kind: "interaction", customId: close.customId, ...(close.messageId ? { messageId: close.messageId } : {}) });
        out.push({ name: "Close -> 'Ticket closed' + archive/lock", pass: ok(r2) && /ticket closed/i.test(texts(r2)) && (r2.actions ?? []).some((a: any) => a.type === "discord" && /archiv|lock/i.test(a.note ?? "")), detail: short(r2) });
      } else out.push({ name: "Close -> 'Ticket closed' + archive/lock", pass: false, detail: "no close button" });
      return out;
    },
  },
  herald: {
    prompt: "Make a new bot called herald. Every day at 09:00 UTC it posts 'Good morning!' in the channel it's added to. A slash command `remind` with options `minutes` (a number) and `text` (a string) replies to confirm, then posts the text in that channel after that many minutes." + ASK,
    followups: ["List my bots.", "Change herald's morning message to 'Good morning, team!'.", "Is herald saved? Just tell me its status."],
    async check({ cookie, bot, preview }) {
      const out: Check[] = [];
      const source = await savedSource(cookie, bot);
      out.push({ name: "daily 09:00 UTC schedule in code", pass: /0 9 \* \* \*|"09:00"|hour:\s*9/.test(source), detail: source.match(/.{0,60}(0 9 \* \* \*|09:00).{0,60}/)?.[0] ?? "not found" });
      const r1 = await preview({ kind: "command", command: "remind", options: { minutes: 5, text: "stand up" } });
      out.push({ name: "remind confirms", pass: ok(r1) && texts(r1).length > 0, detail: short(r1) });
      const schedules = (await call(cookie, "GET", `/api/bots/${bot}/preview/schedules`)).body as any[];
      const alarm = Array.isArray(schedules) ? schedules.find(s => s.kind === "at" && s.actor === "person") : undefined;
      if (alarm) {
        const r2 = await preview({ kind: "schedule", schedule: alarm.name ?? alarm.id });
        out.push({ name: "reminder fires with text", pass: ok(r2) && /stand up/i.test(texts(r2)), detail: `${JSON.stringify(alarm).slice(0, 160)} ${short(r2)}` });
      } else out.push({ name: "reminder fires with text", pass: false, detail: `no alarm: ${JSON.stringify(schedules).slice(0, 200)}` });
      const morning = Array.isArray(schedules) ? schedules.find(s => /morning|daily|0 9/i.test(JSON.stringify(s))) : undefined;
      const candidates = [...new Set([morning?.name, ...[...source.matchAll(/["'`]([a-zA-Z][\w-]{2,40})["'`]/g)].map(m => m[1]).filter(n => /morning|daily|gm|greet/i.test(n!))].filter(Boolean))].slice(0, 6);
      let fired: any = null, used = "";
      for (const name of candidates) {
        const r3 = await preview({ kind: "schedule", schedule: name });
        if (ok(r3) && /good morning/i.test(texts(r3))) { fired = r3; used = name; break; }
        if (!fired) { fired = r3; used = name; }
      }
      out.push({ name: "morning schedule posts Good morning", pass: !!fired && ok(fired) && /good morning/i.test(texts(fired)), detail: `${used} [${candidates.join(",")}] ${short(fired)}` });
      return out;
    },
  },
  chatty: {
    prompt: "Make a new bot called chatty. When a message addresses it, it answers with AI, keeping a short memory of the last 10 messages in that channel so follow-up questions make sense. Answers stay under two sentences." + ASK,
    followups: ["List my bots.", "Make chatty's answers one sentence at most.", "Is chatty saved? Just tell me its status."],
    async check({ preview }) {
      const out: Check[] = [];
      const r1 = await preview({ kind: "message", content: "chatty, what is 17 + 25? Reply with only the number." });
      out.push({ name: "AI answers 42", pass: ok(r1) && /\b42\b/.test(texts(r1)), detail: short(r1) });
      const r2 = await preview({ kind: "message", content: "chatty, what were the two numbers I asked you to add? Reply with only them." });
      out.push({ name: "memory: recalls 17 and 25", pass: ok(r2) && /17/.test(texts(r2)) && /25/.test(texts(r2)), detail: short(r2) });
      const r3 = await preview({ kind: "message", content: "just chatting with friends here" });
      out.push({ name: "ignores messages not addressed to it", pass: ok(r3) && !has(r3, "reply") && !has(r3, "send"), detail: short(r3) });
      return out;
    },
  },
};

/** Waits for a request on the agent, declining any input (questions, approvals) it raises, counting them. */
async function settle(agent: string, requestId: string, deadline: number) {
  let inputs = 0;
  for (;;) {
    const record = await op("GET", `/v1/agents/${agent}/requests/${encodeURIComponent(requestId)}?wait=10`).catch(error => ({ state: "unknown", error: String(error) }));
    if (record.state === "completed" || record.state === "failed") return { record, inputs };
    const pending = await op("GET", `/v1/agents/${agent}/inputs`).catch(() => []);
    for (const input of (Array.isArray(pending) ? pending : pending.data ?? pending.inputs ?? []).filter((i: any) => i.state === "pending")) {
      inputs++;
      const action = input.kind === "question" ? "cancel" : "decline";
      await op("POST", `/v1/agents/${agent}/inputs/${input.id}`, { action }).catch(error => console.error(`answer input: ${error}`));
    }
    if (Date.now() > deadline) {
      await op("POST", `/v1/agents/${agent}/abort`, {}).catch(() => {});
      return { record: { ...record, timedOut: true }, inputs };
    }
  }
}

function historyStats(history: any, since: number) {
  const messages: any[] = Array.isArray(history) ? history : history.messages ?? history.data ?? [];
  let toolCalls = 0, responses = 0, input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cacheWrite1h = 0, cost = 0;
  const calls: any[] = [];
  const toolNames: Record<string, number> = {};
  for (const entry of messages) {
    const message = entry.message ?? entry;
    if ((message.timestamp ?? entry.timestamp ?? 0) < since) continue;
    if (message.role !== "assistant") continue;
    responses++;
    for (const block of message.content ?? []) if (block.type === "toolCall") { toolCalls++; toolNames[block.name] = (toolNames[block.name] ?? 0) + 1; }
    const u = message.usage ?? {};
    input += u.input ?? 0; output += u.output ?? 0; cacheRead += u.cacheRead ?? 0; cacheWrite += u.cacheWrite ?? 0; cacheWrite1h += u.cacheWrite1h ?? 0; cost += u.cost?.total ?? 0;
    calls.push({ provider: message.provider, model: message.model, input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, cacheWrite1h: u.cacheWrite1h, cost: u.cost?.total, providerCost: u.providerCost });
  }
  return { responses, toolCalls, toolNames, input, output, cacheRead, cacheWrite, cacheWrite1h, historyCost: cost, calls };
}

async function turn(cookie: string, agentHint: string | null, text: string) {
  const clientId = `eval-${randomBytes(8).toString("hex")}`;
  const started = Date.now();
  const sent = await call(cookie, "POST", "/api/builder/chat", { action: "send", text, clientId });
  if (sent.status !== 200) throw new Error(`send: ${sent.status} ${JSON.stringify(sent.body).slice(0, 300)}`);
  const agent = agentHint ?? (await call(cookie, "GET", "/api/builder")).body.agentId;
  const deadline = started + TASK_TIMEOUT_MS;
  const { record, inputs } = await settle(agent, clientId, deadline);
  const firstReplySeconds = (Date.now() - started) / 1000;
  const usage = record.outcome?.result?.usage ?? record.usage ?? {};
  const replies = [String(record.outcome?.result?.reply ?? "")];
  let costUsd = Number(usage.costUsd ?? 0), subagentCostUsd = Number(usage.subagentCostUsd ?? 0), asked = inputs, timedOut = !!record.timedOut;
  // The tasks the turn handed to workers, and those camel-builder's turns for their notifications handed in turn.
  const workers: any[] = [];
  const runs = [clientId];
  for (let index = 0; index < runs.length && !timedOut; index++) {
    // A run's tasks, and those of the run that resumed it once its inputs were answered (declined here).
    for (const task of (await db.query("select request, agent, bot from builder_worker_tasks where builder_request = any($1) order by created_at, request", [[runs[index], resumeId(runs[index])]])).rows) {
      const handedAt = Date.now();
      const worker = await settleWhenThere(task.agent, task.request, deadline);
      const notice = worker.timedOut ? worker : await settleWhenThere(agent, `child_${task.request}`, deadline);
      const run = notice.record ?? {};
      const noticeUsage = run.outcome?.result?.usage ?? {};
      costUsd += Number(noticeUsage.costUsd ?? 0);
      subagentCostUsd += Number(noticeUsage.subagentCostUsd ?? 0);
      asked += notice.inputs ?? 0;
      timedOut ||= !!worker.timedOut || !!notice.timedOut;
      if (run.outcome?.result?.reply) replies.push(String(run.outcome.result.reply));
      const history = await op("GET", `/v1/agents/${task.agent}/history`).catch(() => []);
      workers.push({
        task: task.request, bot: task.bot, worker: task.agent, state: worker.record?.state ?? null, status: worker.record?.status ?? null,
        output: worker.record?.outcome?.result?.output ?? null, error: worker.record?.outcome?.result?.error ?? worker.record?.error ?? null,
        workerSeconds: worker.seconds, noticeSeconds: notice.seconds, waitedFromSeconds: (handedAt - started) / 1000,
        costUsd: Number(worker.record?.outcome?.result?.usage?.costUsd ?? 0), stats: historyStats(history, started - 1000),
      });
      if (!notice.timedOut) runs.push(`child_${task.request}`);
    }
  }
  const seconds = (Date.now() - started) / 1000;
  const history = await op("GET", `/v1/agents/${agent}/history`).catch(() => []);
  return {
    agent, seconds, firstReplySeconds, inputs: asked, state: record.state, timedOut, error: record.error ?? null,
    reply: replies.filter(Boolean).join("\n\n").slice(0, 3000),
    costUsd, subagentCostUsd, usage, workers,
    stats: historyStats(history, started - 1000),
  };
}

/** settle, for a run that may not be there yet (a worker's queued task, or camel-builder's turn for a notification). */
async function settleWhenThere(agent: string, requestId: string, deadline: number): Promise<{ record?: any; inputs?: number; timedOut?: boolean; seconds: number }> {
  const started = Date.now();
  for (;;) {
    const found = await op("GET", `/v1/agents/${agent}/requests/${encodeURIComponent(requestId)}`).catch(() => null);
    if (found) break;
    if (Date.now() > deadline) return { timedOut: true, seconds: (Date.now() - started) / 1000 };
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  const settled = await settle(agent, requestId, deadline);
  return { ...settled, timedOut: !!settled.record.timedOut, seconds: (Date.now() - started) / 1000 };
}

async function runTask(name: string) {
  const task = TASKS[name]!;
  const user = `3${(randomBytes(8).readBigUInt64BE(0) % 10n ** 17n).toString().padStart(17, "0")}`;
  const cookie = await signIn(user);
  const session = await call(cookie, "POST", "/api/builder/session");
  const agent = session.body.agentId as string;
  const result: any = { task: name, model: MODEL, thinking: env.BUILDER_THINKING ?? null, delegate: DELEGATE, agent };
  try {
    result.build = await turn(cookie, agent, task.prompt);
    result.agentRecord = await op("GET", `/v1/agents/${agent}`).catch(error => ({ error: String(error) }));
    const bots = (await call(cookie, "GET", "/api/bots")).body as any[];
    const bot = (Array.isArray(bots) ? bots : (bots as any).bots ?? []).find((b: any) => b.name === name);
    result.bot = bot?.id ?? null;
    result.saved = false;
    if (bot) {
      const source = await savedSource(cookie, bot.id);
      result.saved = source.length > 0;
      result.source = source.slice(0, 30000);
      const preview = async (request: Record<string, unknown>) => {
        const run = await call(cookie, "POST", `/api/bots/${bot.id}/preview`, request);
        if (run.status !== 200 && run.status !== 201) return { outcome: { ok: false, error: `${run.status} ${JSON.stringify(run.body).slice(0, 200)}` }, actions: [] };
        // An agent turn's answer is a run of its own in the test channel: wait for it, and count its actions as this run's.
        for (const started of (run.body.actions ?? []).filter((action: any) => action.type === "agent" && action.turn)) {
          for (let i = 0; i < 60; i++) {
            const runs = (await call(cookie, "GET", `/api/bots/${bot.id}/preview?after=0`)).body?.runs ?? [];
            const answer = runs.find((entry: any) => entry.request?.kind === "agent" && entry.request?.turn === started.turn && entry.outcome);
            if (answer) { run.body.actions.push(...(answer.actions ?? [])); if (!answer.outcome.ok) run.body.outcome = answer.outcome; break; }
            await new Promise(resolve => setTimeout(resolve, 2_000));
          }
        }
        return run.body;
      };
      result.checks = await task.check({ cookie, bot: bot.id, preview, reply: String(result.build?.reply ?? "") }).catch(error => [{ name: "check crashed", pass: false, detail: String(error) }]);
    } else result.checks = [{ name: "bot exists", pass: false, detail: "no bot named " + name }];
    result.pass = result.saved && result.checks.every((c: Check) => c.pass);
    if (env.FOLLOWUPS === "1") {
      if (FOLLOWUP_MODEL) await op("PATCH", `/v1/agents/${agent}/configuration`, { model: FOLLOWUP_MODEL }).then(r => settle(agent, r.id, Date.now() + 120_000));
      result.followups = [];
      for (const text of task.followups) result.followups.push({ text, ...(await turn(cookie, agent, text)) });
      if (bot) {
        result.followupFiles = (await savedSource(cookie, bot.id)).slice(0, 30000);
      }
    }
  } catch (error) {
    result.error = String((error as Error).stack ?? error);
  }
  console.log(JSON.stringify({ task: name, model: MODEL, delegate: DELEGATE, pass: result.pass, cost: result.build?.costUsd, sub: result.build?.subagentCostUsd, s: result.build?.seconds, first: result.build?.firstReplySeconds, workers: result.build?.workers?.length, tools: result.build?.stats?.toolCalls, checks: result.checks?.map((c: Check) => `${c.pass ? "PASS" : "FAIL"} ${c.name}`) }));
  return result;
}

const names = required("TASKS").split(",");
const results: any[] = [];
const parallel = Number(env.PARALLEL ?? 3);
const queue = [...names];
await Promise.all(Array.from({ length: parallel }, async () => {
  while (queue.length) { const name = queue.shift()!; results.push(await runTask(name)); writeFileSync(OUT, JSON.stringify(results, null, 1)); }
}));
writeFileSync(OUT, JSON.stringify(results, null, 1));

// Clean up what this run made on camelRun: the users' builder agents and their workers (named agents of their own,
// which deleting a builder leaves).
if (env.KEEP !== "1") {
  for (const result of results) if (result.agent) await op("DELETE", `/v1/agents/${result.agent}`).catch(error => console.error(`delete agent: ${error}`));
  for (const { agent } of (await db.query("select agent from bot_workers")).rows) await op("DELETE", `/v1/agents/${agent}`).catch(error => console.error(`delete worker: ${error}`));
}
await node.crash().catch(() => {});
v8.close();
await discord.stop();
await db.end();
if (env.KEEP !== "1") await admin.query(`drop schema ${schema} cascade`);
await admin.end();
process.exit(0);
