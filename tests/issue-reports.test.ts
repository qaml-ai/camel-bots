// camel-builder's report_issue (src/api/builder.ts, src/api/issue-reports.ts): a bug report or feedback, stored with what
// the app attaches itself (the user, their bot, the agent, the release, the turn's tool calls), once per call, for the
// agent's own person only, at most 10 an hour each; then emailed through a Mailer (faked here), and on a failed send
// logged, kept, and tried again. A real node on Postgres, with Discord and camelRun faked (tests/camelrun.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { REPORTS_PER_HOUR, reportEmail, type OutgoingMail } from "../src/api/issue-reports.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000002";
const USERS = {
  ana: { id: "300000000000000011", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000012", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new LocalWorkerdExec();
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
    return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
  }
  const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
  if (req.path === "/users/@me" && user) return { body: USERS[user] };
  if (req.path === "/users/@me/guilds" && user) return { body: [{ id: GUILD, name: "Test server", icon: null, owner: true, permissions: "8" }] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

// The mail sent, and whether the next sends fail.
const sent: OutgoingMail[] = [];
const mail = { failing: 0 };
let retry: (() => void) | undefined;
function runRetry() {
  assert.ok(retry, "a failed send schedules its retry");
  const callback = retry;
  retry = undefined;
  callback();
}
const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "reports-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s",
  pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  issueReports: {
    to: "team@example.com, oncall@example.com", from: "camel-bots@mail.example.com", release: { version: "0.0.0", sha: "0123456789ab" }, retryMs: 50,
    scheduleRetry(callback, delay) {
      assert.equal(delay, 50);
      // Retain a real cancellable handle for close(), while only this retry uses
      // the controlled clock. Global timer mocks can stall Undici's HTTP work.
      const timer = setTimeout(() => {}, 300_000);
      retry = () => { clearTimeout(timer); callback(); };
      return timer;
    },
    mailer: { async send(message) { if (mail.failing > 0) { mail.failing--; throw new Error("mailer said no"); } sent.push(message); } },
  },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

const signIn = (user: keyof typeof USERS) => signInAt(node.url, user);
const [ana, bo] = [await signIn("ana"), await signIn("bo")];
const api = async (cookie: string, method: string, path: string, json?: unknown) => {
  const response = await fetch(`${node.url}${path}`, {
    method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};

type Identity = { subject: string; context: Record<string, unknown>; agent: string };
const tools = `${publicUrl}/builder/mcp/v2`;
const mcp = camelRun.recorded(request => fetch(`${node.url}${new URL(request.url).pathname}`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
const agentOf = async (cookie: string, user: keyof typeof USERS): Promise<Identity> =>
  ({ subject: USERS[user].id, context: { builder: "user" }, agent: (await api(cookie, "POST", "/api/builder/session")).body.agentId });
const asAna = await agentOf(ana, "ana");
const asBo = await agentOf(bo, "bo");
const tool = async (name: string, args: Record<string, unknown>, options: { as?: Identity; key?: string } = {}) => {
  const params = { name, arguments: args, ...(options.key ? { _meta: { "agent-runtime/idempotencyKey": options.key } } : {}) };
  const response = await mcp(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/call", params }, options.as ?? asAna));
  const answer = await response.json();
  // Arguments that don't fit the tool's schema are a JSON-RPC error; unauthorized callers get HTTP 403.
  if (answer.error) return { error: true, value: String(answer.error.message ?? answer.error) };
  const { result } = answer;
  const text = (result.content[0] as { text: string }).text;
  return { error: result.isError === true, value: result.isError ? text : JSON.parse(text) };
};
const row = async (id: string) => (await db.query("select * from issue_reports where id = $1", [id])).rows[0];

const anaBot = (await api(ana, "POST", "/api/bots", { name: "dice", description: "Rolls dice" })).body.id as string;
const boBot = (await api(bo, "POST", "/api/bots", { name: "quiz", description: "Asks questions" })).body.id as string;

test("a bug report: stored with what the app attaches (never the arguments), once per call, and emailed", async () => {
  // This turn so far: an earlier turn's call, the person's message, then a tool that worked and one that failed.
  camelRun.agent(asAna.agent)!.history = [
    { role: "toolResult", toolName: "logs", isError: false, content: [], timestamp: 1 },
    { role: "user", content: "save keeps failing", timestamp: 2 },
    { role: "toolResult", toolName: "open_bot", isError: false, content: [{ type: "text", text: "{}" }], timestamp: 3 },
    { role: "toolResult", toolName: "save", isError: true, content: [{ type: "text", text: `camelRun refused to snapshot (500)${"!".repeat(400)}` }], timestamp: 4 },
  ];
  const reported = await tool("report_issue", { kind: "bug", summary: "Save fails with a 500\nevery time", details: "Tried three times.", bot: "@dice" }, { key: "call-1" });
  assert.equal(reported.error, false, reported.value);
  assert.equal(reported.value.sent, true);
  assert.deepEqual(reported.value.bot, { id: anaBot, name: "dice" });
  const id = reported.value.reportId as string;
  assert.match(id, /^[\w-]{16}$/);

  const stored = await row(id);
  assert.equal(stored.owner, USERS.ana.id);
  assert.equal(stored.kind, "bug");
  assert.equal(stored.summary, "Save fails with a 500 every time");
  assert.equal(stored.details, "Tried three times.");
  assert.deepEqual(stored.context.user, { id: USERS.ana.id, name: "Ana", email: null });
  assert.deepEqual(stored.context.bot, { id: anaBot, name: "dice" });
  assert.equal(stored.context.agent, asAna.agent);
  assert.deepEqual(stored.context.release, { version: "0.0.0", sha: "0123456789ab" });
  assert.equal(stored.context.node, "reports-node");
  assert.deepEqual(stored.context.recentTools.map((call: { tool: string }) => call.tool), ["open_bot", "save"]);
  assert.match(stored.context.recentTools[1].error, /^camelRun refused to snapshot \(500\)!+…$/);
  assert.equal(stored.context.recentTools[1].error.length, 301);

  // The same call again (camelRun after a lost connection): the same report, not a second one.
  assert.equal((await tool("report_issue", { kind: "bug", summary: "Save fails with a 500" }, { key: "call-1" })).value.reportId, id);
  assert.equal((await db.query("select count(*)::int as n from issue_reports")).rows[0].n, 1);

  await node.reports!.settled();
  assert.equal(sent.length, 1);
  const [email] = sent;
  assert.deepEqual(email.to, ["team@example.com", "oncall@example.com"]);
  assert.equal(email.from, "camel-bots@mail.example.com");
  assert.equal(email.subject, "[camel-bots bug] Save fails with a 500 every time");
  for (const field of [`Bug report ${id}`, `User: Ana (Discord id ${USERS.ana.id})`, "Email: none on file", `Bot: dice (${anaBot})`, `Agent: ${asAna.agent}`,
    "camel-bots: 0.0.0, 0123456789ab on reports-node", "Tried three times.", "- open_bot: ok", "- save: error: camelRun refused to snapshot (500)"]) {
    assert.ok(email.text.includes(field), `${field} in:\n${email.text}`);
  }
  assert.ok((await row(id)).emailed_at);
});

test("feedback: someone else's bot is left out; a turn without tool calls, or a history that couldn't be read", async () => {
  camelRun.agent(asAna.agent)!.history = undefined;
  const sentBefore = sent.length;
  // Bo's bot, named by Ana's agent: not attached, and nothing about it said.
  const reported = await tool("report_issue", { kind: "feedback", summary: "Love the previews", bot: boBot });
  assert.equal(reported.error, false, reported.value);
  assert.equal(reported.value.bot, undefined);
  const stored = await row(reported.value.reportId);
  assert.equal(stored.context.bot, null);
  assert.deepEqual(stored.context.recentTools, []);
  await node.reports!.settled();
  assert.equal(sent[sentBefore].subject, "[camel-bots feedback] Love the previews");
  assert.ok(sent[sentBefore].text.includes("Bot: none named"));

  // A history that couldn't be read (recentTools null) is said so in the email.
  const email = reportEmail({ id: "x", kind: "bug", summary: "s", details: null, created_at: new Date(0), context: { user: { id: "u", name: null, email: null }, bot: null, agent: "a", release: null, node: null, recentTools: null } });
  assert.ok(email.text.includes("(couldn't be read)") && email.text.includes("camel-bots: unknown"));
});

test("reports remove bot tokens and editor invites before storage and email", async () => {
  const token = `${Buffer.from("1558342476270538905").toString("base64").replace(/=+$/, "")}.GAbcde.${"k".repeat(38)}`;
  const invite = "aB_9-".repeat(8) + "end";
  camelRun.agent(asAna.agent)!.history = [
    { role: "user", content: "it won't connect", timestamp: 1 },
    { role: "toolResult", toolName: "switch_app", isError: true, content: [{ type: "text", text: `refused ${token} /api/bot-invites/${invite}/join` }], timestamp: 2 },
  ];
  const sentBefore = sent.length;
  const reported = await tool("report_issue", { kind: "bug", summary: `Token ${token} fails at /join/${invite}`, details: `They pasted Bot ${token} and ${publicUrl}/api/bot-invites/${invite} in the chat.` });
  assert.equal(reported.error, false, reported.value);
  const stored = await row(reported.value.reportId);
  assert.equal(stored.summary, "Token [token removed] fails at /join/[invite removed]");
  assert.equal(stored.details, `They pasted Bot [token removed] and ${publicUrl}/api/bot-invites/[invite removed] in the chat.`);
  assert.equal(stored.context.recentTools[0].error, "refused [token removed] /api/bot-invites/[invite removed]/join");
  await node.reports!.settled();
  assert.ok(!JSON.stringify(sent.slice(sentBefore)).includes(token));
  assert.ok(!JSON.stringify(sent.slice(sentBefore)).includes(invite));
  // Out of the hour's count, which a later test counts on.
  await db.query("delete from issue_reports where id = $1", [reported.value.reportId]);
});

test("only the agent's own person's camel-builder may report; bad arguments are refused", async () => {
  assert.match((await tool("report_issue", { kind: "bug", summary: "x" }, { as: { ...asAna, context: { bot: anaBot } } })).value, /not active on v2|not a camel-builder chat/);
  assert.match((await tool("report_issue", { kind: "bug", summary: "x" }, { as: { ...asAna, subject: USERS.bo.id } })).value, /not active on v2|not its person's camel-builder/);
  assert.match((await tool("report_issue", { kind: "bug", summary: "   " })).value, /summary: say in a sentence/);
  assert.match((await tool("report_issue", { kind: "bug", summary: "x".repeat(201) })).value, /at most 200 characters/);
  assert.match((await tool("report_issue", { kind: "bug", summary: "x", details: "y".repeat(4_001) })).value, /details: at most 4000/);
  assert.equal((await tool("report_issue", { kind: "praise", summary: "x" })).error, true);
  assert.equal((await db.query("select count(*)::int as n from issue_reports where owner = $1", [USERS.bo.id])).rows[0].n, 0);
});

test("60 reports an hour per person, then a clear refusal; others are not held to it", async () => {
  // Ana sent two already; one from over an hour ago doesn't count.
  await db.query("insert into issue_reports (id, owner, kind, summary, context, created_at, emailed_at) values ('old', $1, 'bug', 'old', '{}', now() - interval '61 minutes', now())", [USERS.ana.id]);
  for (let i = 0; i < REPORTS_PER_HOUR - 2; i++) assert.equal((await tool("report_issue", { kind: "feedback", summary: `idea ${i}` })).error, false);
  const refused = await tool("report_issue", { kind: "feedback", summary: "one more" });
  assert.equal(refused.error, true);
  assert.match(refused.value, /sent 60 reports in the last hour/);
  // A call made again still finds its report.
  assert.equal((await tool("report_issue", { kind: "bug", summary: "Save fails" }, { key: "call-1" })).error, false);
  assert.equal((await tool("report_issue", { kind: "feedback", summary: "Bo's idea" }, { as: asBo })).error, false);
  await node.reports!.settled();
});

test("a failed send never fails the call: it is logged, kept, tried again later, and with the next report", async () => {
  const errors: string[] = [];
  const consoleError = console.error;
  console.error = (...values: unknown[]) => { errors.push(values.map(String).join(" ")); };
  try {
    sent.length = 0;
    mail.failing = 1;
    const first = await tool("report_issue", { kind: "bug", summary: "The chat froze" }, { as: asBo });
    assert.equal(first.error, false, first.value);
    await node.reports!.settled();
    assert.equal(sent.length, 0);
    const failed = await row(first.value.reportId);
    assert.equal(failed.emailed_at, null);
    assert.equal(failed.email_attempts, 1);
    assert.equal(failed.email_error, "mailer said no");
    assert.ok(errors.some(line => JSON.parse(line).type === "issue_report_email_failed" && JSON.parse(line).report === first.value.reportId));

    // Tried again once, a while later (retryMs).
    runRetry();
    await node.reports!.settled();
    assert.ok((await row(first.value.reportId)).emailed_at);
    assert.deepEqual(sent.map(email => email.subject), ["[camel-bots bug] The chat froze"]);

    // Failing twice more: the retry fails too, and the next report takes it along.
    sent.length = 0;
    mail.failing = 2;
    const second = await tool("report_issue", { kind: "bug", summary: "Logs are empty" }, { as: asBo });
    await node.reports!.settled();
    runRetry();
    await node.reports!.settled();
    assert.equal((await row(second.value.reportId)).emailed_at, null);
    assert.equal((await tool("report_issue", { kind: "feedback", summary: "Otherwise great" }, { as: asBo })).error, false);
    await node.reports!.settled();
    assert.deepEqual(sent.map(email => email.subject).sort(), ["[camel-bots bug] Logs are empty", "[camel-bots feedback] Otherwise great"]);
    assert.equal((await row(second.value.reportId)).email_attempts, 3);
  } finally {
    console.error = consoleError;
  }
});
