// Get help (POST /api/help, src/api/help.ts): a request stored once per requestId as an issue report of kind 'help'
// with an HR-XXXX id, what the app knows attached (the user, their bot only, its errors, their reports, the page), 5 an
// hour per user; then the team's email (To and Reply-To HELP_TO, [NO EMAIL] when they have none) and, when they have an
// email, a confirmation to the team with them CC'd; a failed send tried again. The same requestId sent again changed is
// refused (409). `ops reply hr-…` reaches them; the digest and the ops reports tool list them. A real node on Postgres,
// with Discord, camelRun and the mailer faked. Then delivery on its own (a schema no node looks at): emails a stopped
// node left unsent go when the next starts, or when the request is sent again; claims and the tries' limit hold, and
// nodes looking at once send each email once.
import { FREE_TIER } from "../src/shared/free-tier.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { HELP_PER_HOUR, Help, browserOf, firstLine, helpId, type HelpConfig, type HelpInput } from "../src/api/help.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { LOCAL_CREDIT_TENANT } from "../src/app/local-end-user-credits.ts";
import { helpInternalEmail, type HelpContext } from "../src/api/help-emails.ts";
import { notFound } from "../src/api/http.ts";
import { reportEmail } from "../src/api/issue-reports.ts";
import type { OutgoingMail } from "../src/api/mail.ts";
import { recipient, sendTeamMessage, teamMessageDm } from "../src/api/team-messages.ts";
import { opsTools } from "../src/ops/mcp.ts";
import { digest } from "../src/ops/watcher.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const publicUrl = "https://bots.example";
const CHROME_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const USERS: Record<string, { id: string; username: string; global_name: string | null; avatar: null; email?: string; verified?: boolean }> = {
  ana: { id: "300000000000000031", username: "ana", global_name: "Ana", avatar: null, email: "ana@example.com", verified: true },
  bo: { id: "300000000000000032", username: "bo", global_name: null, avatar: null },
  cy: { id: "300000000000000033", username: "cy", global_name: "Cy", avatar: null, email: "cy.discord@example.com", verified: true },
  dee: { id: "300000000000000034", username: "dee", global_name: "Dee", avatar: null },
  eve: { id: "300000000000000035", username: "eve", global_name: "Eve", avatar: null, email: "eve@example.com", verified: true },
  fay: { id: "300000000000000036", username: "fay", global_name: "Fay", avatar: null },
};

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new LocalWorkerdExec();
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: `token-${new URLSearchParams(req.body).get("code")!.split(":")[0]}`, expires_in: 3600 } };
  const signedIn = Object.keys(USERS).find(name => req.headers.authorization === `Bearer token-${name}`);
  if (req.path === "/users/@me" && signedIn) return { body: USERS[signedIn] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

// The mail sent; `failing` sends fail next, or those `failIf` picks.
const sent: OutgoingMail[] = [];
const mail: { failing: number; failIf: ((message: OutgoingMail) => boolean) | null } = { failing: 0, failIf: null };
const mailer = {
  async send(message: OutgoingMail) {
    if (mail.failing > 0 || mail.failIf?.(message)) { if (mail.failing > 0) mail.failing--; mail.failIf = null; throw new Error("mailer said no to ana@example.com"); }
    sent.push(message);
  },
};
const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "help-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  // Bug reports are emailed one by one here (`to`): help requests never go that way.
  issueReports: { to: "team@example.com", from: "camel-bots@mail.example.com", mailer, release: { version: "0.0.0", sha: "0123456789ab" }, retryMs: 50 },
  // Its rounds every 50 ms: a failed email goes again 200 ms on.
  help: { to: "help@example.com", retryMs: [200], intervalMs: 50 },
});
const help = node.help!;
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

const signIn = (name: string) => signInAt(node.url, name);
const call = async (cookie: string | null, method: string, path: string, json?: unknown, headers: Record<string, string> = { "x-requested-with": "fetch", origin: publicUrl }) => {
  const response = await fetch(`${node.url}${path}`, {
    method, headers: { ...(cookie ? { cookie } : {}), ...(method !== "GET" ? headers : {}), "user-agent": CHROME_MAC, ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, headers: response.headers, body: await response.json() as any };
};
const cookies = Object.fromEntries(await Promise.all(Object.keys(USERS).map(async name => [name, await signIn(name)] as const)));
const request = (change: Record<string, unknown> = {}) => ({
  requestId: randomUUID(), topic: "bot_not_working", botId: null, blocking: "medium",
  description: "Dice stopped rolling\n\nSince this morning /roll says nothing.", ...change,
});
const ask = (name: string, body: Record<string, unknown>) => call(cookies[name], "POST", "/api/help", body);
const row = async (id: string) => (await db.query("select * from issue_reports where id = $1", [id])).rows[0];
const mailsFor = (id: string) => sent.filter(message => message.tags?.help_request === id);
const until = async (check: () => Promise<boolean>) => {
  for (const end = Date.now() + 5_000; !(await check());) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

const anaBot = (await call(cookies.ana, "POST", "/api/bots", { name: "dice", description: "Rolls dice" })).body.id as string;

/** Delivery on its own: a second schema, which no node looks at. */
const quietDb = await testDatabase();
const qdb = quietDb.pool();
let quietUsers = 0;
/** A user there, with `email` from Discord (or none). */
const quietUser = async (email: string | null) => {
  const id = `3100000000000000${String(quietUsers++).padStart(2, "0")}`;
  await qdb.query("insert into users (id, name, username, email) values ($1, 'Gil', 'gil', $2)", [id, email]);
  return id;
};
const quietRow = async (id: string) => (await qdb.query("select * from issue_reports where id = $1", [id])).rows[0];
/** A Help there (a node's), sending through `send`; null: no mailer, so requests are only stored. */
const helpOn = (send: ((message: OutgoingMail) => Promise<void>) | null, options: Partial<HelpConfig> = {}) => new Help({
  db: qdb, bots: { get: async () => { throw notFound("No such bot"); } }, to: "help@example.com", publicUrl,
  ...(send ? { mailer: { send }, from: "camel-bots@mail.example.com" } : {}), ...options,
});
const input = (): HelpInput => ({ ...request(), topic: "other", blocking: "low", botId: null }) as HelpInput;
/** Each request's emails, as sent: "internal" or "confirmation". */
const kinds = (mails: OutgoingMail[]) => mails.map(message => `${message.tags?.help_request} ${message.cc ? "confirmation" : "internal"}`).sort();
const failingSend = async () => { throw new Error("mailer said no"); };

test("ids, first lines and browsers", () => {
  for (let i = 0; i < 200; i++) assert.match(helpId(), /^HR-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/);
  assert.equal(firstLine("\n\n  Dice   stopped\trolling \nmore"), "Dice stopped rolling");
  assert.equal(firstLine("x".repeat(300)), `${"x".repeat(199)}…`);
  assert.equal(browserOf(CHROME_MAC), "Chrome 141 on macOS");
  assert.equal(browserOf("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"), "Safari 18 on iOS");
  assert.equal(browserOf("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:143.0) Gecko/20100101 Firefox/143.0"), "Firefox 143 on Windows");
  assert.equal(browserOf("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0"), "Edge 141 on Windows");
  assert.equal(browserOf(`curl/8.0 ${"z".repeat(200)}`), `curl/8.0 ${"z".repeat(111)}`);
  assert.equal(browserOf(null), null);
});

test("with an email: stored once as HR-XXXX (201, then 200 for the same requestId); the team's email, and a confirmation they're CC'd on", async () => {
  const body = request({ botId: anaBot, page: `${publicUrl}/bots/${anaBot}?tab=logs#x`, screen: "1512x982" });
  const sentNow = await ask("ana", body);
  assert.equal(sentNow.status, 201);
  const { id } = sentNow.body;
  assert.match(id, /^HR-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/);
  assert.deepEqual(sentNow.body, { id, replyEmail: "ana@example.com", created: true });
  // The page sending it again (a lost answer): the same request, not a second one, and no more email.
  const again = await ask("ana", { ...body, description: `  ${body.description}  ` });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, { id, replyEmail: "ana@example.com", created: false });
  // The same requestId asking something else is refused: a changed request gets a new requestId.
  for (const change of [{ description: "changed" }, { topic: "other" }, { blocking: "high" }, { botId: null }]) {
    const changed = await ask("ana", { ...body, ...change });
    assert.equal(changed.status, 409, JSON.stringify(change));
    assert.deepEqual(changed.body, { error: { code: "request_changed", message: "This request changed since it was sent. Send it again as a new request." } });
  }
  assert.equal((await db.query("select count(*)::int as n from issue_reports where client_key = $1", [body.requestId])).rows[0].n, 1);

  const stored = await row(id);
  assert.equal(stored.owner, USERS.ana.id);
  assert.equal(stored.kind, "help");
  assert.equal(stored.summary, "Dice stopped rolling");
  assert.equal(stored.details, body.description);
  assert.equal(stored.client_key, body.requestId);
  assert.deepEqual([stored.reply_email, stored.reply_email_source], ["ana@example.com", "discord"]);
  const { context } = stored;
  assert.deepEqual([context.topic, context.blocking], ["bot_not_working", "medium"]);
  assert.deepEqual([context.who.id, context.who.name, context.who.username, context.who.builderAgent], [USERS.ana.id, "Ana", "ana", null]);
  assert.ok(context.who.createdAt && context.who.lastSeenAt);
  assert.equal(context.who.botsSummary.total, 1);
  assert.equal(context.who.botsSummary.list[0].id, anaBot);
  assert.equal(context.bot.id, anaBot);
  assert.equal(context.bot.name, "dice");
  assert.equal(context.bot.status, "draft");
  assert.equal(context.bot.unreleasedDraft, false);
  assert.deepEqual(context.bot.ops, { url: `${publicUrl}/ops`, command: `scripts/ops.ts bot ${anaBot}` });
  assert.equal(context.page, `${publicUrl}/bots/${anaBot}`);
  assert.equal(context.browser, "Chrome 141 on macOS");
  assert.equal(context.screen, "1512x982");
  // Ana signed up today: a new account's first-days camel-builder amount.
  assert.equal(context.usage.spentUsd, 0);
  assert.equal(context.usage.dailyUsd, Math.round(FREE_TIER.firstDaysDailyUsd * 1_000_000) / 1_000_000);
  assert.equal(context.usage.paidSpentUsd, 0);
  assert.equal(context.billing.everPaid, false);
  assert.deepEqual(context.release, { version: "0.0.0", sha: "0123456789ab" });
  assert.equal(context.node, "help-node");
  assert.deepEqual(context.unavailable, []);

  await help.settled();
  const [internal, confirmation, ...more] = mailsFor(id);
  assert.equal(more.length, 0);
  assert.deepEqual({ to: internal.to, cc: internal.cc, replyTo: internal.replyTo, from: internal.from, tags: internal.tags },
    { to: ["help@example.com"], cc: undefined, replyTo: ["help@example.com"], from: "camel bots <camel-bots@mail.example.com>", tags: { product: "camel-bots-help", help_request: id } });
  assert.equal(internal.subject, "[camel bots] [It's slowing me down] My bot isn't working: Dice stopped rolling · @ana");
  assert.ok(internal.text.startsWith("Reply on the 'We got your request' thread; the user is CC'd."));
  assert.ok(internal.text.includes("Email: ana@example.com · Discord-verified"));
  assert.ok(internal.text.includes(`ID: ${anaBot}`));
  assert.ok(internal.html?.includes("Since this morning /roll says nothing."));
  assert.deepEqual({ to: confirmation.to, cc: confirmation.cc, replyTo: confirmation.replyTo, from: confirmation.from },
    { to: ["help@example.com"], cc: ["ana@example.com"], replyTo: ["help@example.com"], from: "camel bots <camel-bots@mail.example.com>" });
  assert.equal(confirmation.subject, "We got your request: Dice stopped rolling");
  assert.ok(confirmation.text.startsWith("Hey Ana, we've got your request and the team is on it."));
  assert.ok(confirmation.text.includes(`Request ID: ${id}`) && confirmation.text.includes("Bot: dice"));
  // In the users' look, with the app's logo; the team's own email has no image.
  assert.ok(confirmation.html?.includes(`<img src="${new URL("/apple-touch-icon.png", publicUrl)}"`) && confirmation.html.includes(`>${id}</strong>`));
  assert.ok(!internal.html?.includes("<img"));
  const done = await row(id);
  assert.ok(done.emailed_at && done.confirm_emailed_at);
  assert.equal(done.email_attempts, 1);

  // The bug reports' own emails never take a help request.
  await node.reports!.settled();
  assert.ok(!sent.some(message => /^\[camel-bots (help|bug|feedback)\]/.test(message.subject) && message.text.includes(id)));
});

test("help removes editor invites from the description, page and emails, and recognizes a retry", async () => {
  const invite = "aB_9-".repeat(8) + "end";
  const body = request({ description: `Can't open /join/${invite}`, page: `${publicUrl}/api/bot-invites/${invite}` });
  const sent = await ask("ana", body);
  assert.equal(sent.status, 201);
  const stored = await row(sent.body.id);
  assert.equal(stored.summary, "Can't open /join/[invite removed]");
  assert.equal(stored.details, stored.summary);
  assert.equal(stored.context.page, `${publicUrl}/api/bot-invites/[invite removed]`);
  const retry = await ask("ana", body);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.id, sent.body.id);
  await help.settled();
  const mails = mailsFor(sent.body.id);
  assert.equal(mails.length, 2);
  assert.ok(!JSON.stringify(mails).includes(invite));
});

test("no email: the team's email only, marked [NO EMAIL], with how to reach them; replyEmail is null", async () => {
  const sentNow = await ask("bo", request({ topic: "other", blocking: "low", description: "Where do I see my bot's logs?" }));
  assert.equal(sentNow.status, 201);
  assert.equal(sentNow.body.replyEmail, null);
  const { id } = sentNow.body;
  await help.settled();
  const mails = mailsFor(id);
  assert.equal(mails.length, 1);
  const [internal] = mails;
  assert.equal(internal.subject, "[camel bots] [NO EMAIL] [Just a question] Something else: Where do I see my bot's logs? · @bo");
  assert.deepEqual(internal.to, ["help@example.com"]);
  assert.equal(internal.cc, undefined);
  assert.ok(internal.text.startsWith("NO EMAIL ON FILE: this user can't get an email reply."));
  assert.ok(internal.text.includes(`Reply in the app with \`ops reply ${id}\`. It shows up in their camel-builder chat.`));
  assert.ok(internal.text.includes(`Or reach them in the camelAI Discord: @bo, Discord ID ${USERS.bo.id}, profile: https://discord.com/users/${USERS.bo.id}.`));
  assert.ok(internal.text.includes("Bot: Not about a specific bot"));
  assert.ok(internal.html?.includes("#da373c"));
  const stored = await row(id);
  assert.deepEqual([stored.reply_email, stored.reply_email_source, stored.confirm_emailed_at], [null, null, null]);
  assert.ok(stored.emailed_at);
  // Sent: not picked up again.
  await help.deliver();
  assert.equal(mailsFor(id).length, 1);
});

test("the effective email: one they added wins over Discord's, and is kept with the request", async () => {
  await db.query("update users set contact_email = 'cy.added@example.com', contact_email_verified_at = now() where id = $1", [USERS.cy.id]);
  const { email, emailSource } = (await call(cookies.cy, "GET", "/api/me")).body;
  assert.deepEqual({ email, emailSource }, { email: "cy.added@example.com", emailSource: "added" });
  const sentNow = await ask("cy", request());
  assert.equal(sentNow.body.replyEmail, "cy.added@example.com");
  assert.equal((await row(sentNow.body.id)).reply_email_source, "added");
  await help.settled();
  const [internal, confirmation] = mailsFor(sentNow.body.id);
  assert.ok(internal.text.includes("Email: cy.added@example.com · added and confirmed by code"));
  assert.deepEqual(confirmation.cc, ["cy.added@example.com"]);
});

test("someone else's bot, or one that doesn't exist, is no bot; a page elsewhere isn't kept", async () => {
  const asked = request({ botId: anaBot, page: "https://evil.example/bots/x" });
  const theirs = await ask("bo", asked);
  assert.equal(theirs.status, 201);
  // Sent again as it was, it's the same request (the bot it named is kept, though it isn't Bo's).
  assert.equal((await ask("bo", asked)).status, 200);
  const stored = await row(theirs.body.id);
  assert.equal(stored.context.bot, null);
  assert.equal(stored.context.errors, null);
  assert.equal(stored.context.page, null);
  await help.settled();
  const [internal] = mailsFor(theirs.body.id);
  assert.ok(internal.text.includes("Bot: Not about a specific bot"));
  assert.ok(!internal.text.includes(anaBot) && !internal.text.includes("dice"));
  assert.equal((await row((await ask("bo", request({ botId: "no-such-bot" }))).body.id)).context.bot, null);
});

test("the bot's errors (secrets removed) and the user's recent reports go to the team", async () => {
  for (const [error, minutesAgo] of [["Error: fetch https://api.example/x?key=1 failed for pat@example.com", 30], ["Error: fetch https://api.example/x?key=2 failed for pat@example.com", 20], ["TypeError: x is undefined", 10]] as const) {
    await db.query("insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, at) values ($1, 1, 'command', false, 'error', $2, 5, 'n', now() - make_interval(mins => $3))", [anaBot, error, minutesAgo]);
  }
  await db.query("insert into issue_reports (id, owner, kind, summary, context, created_at, emailed_at) values ('rpt_old_bug', $1, 'bug', 'Save fails', '{}', now() - interval '2 days', now() - interval '2 days')", [USERS.ana.id]);
  await db.query("insert into team_messages (id, owner, report, text, author) values ('tm_1', $1, 'rpt_old_bug', 'Fixed', 'illiana')", [USERS.ana.id]);
  const sentNow = await ask("ana", request({ botId: anaBot, blocking: "high" }));
  const { context } = await row(sentNow.body.id);
  assert.equal(context.bot.last24h.failed, 3);
  assert.equal(context.errors.length, 2);
  assert.equal(context.errors[0].count, 2);
  assert.ok(context.errors[0].example.includes("[email removed]") && !JSON.stringify(context.errors).includes("pat@example.com"));
  assert.ok(context.reports.some((r: { id: string; kind: string; replied: boolean }) => r.id === "rpt_old_bug" && r.kind === "bug" && r.replied));
  assert.ok(context.reports.some((r: { kind: string }) => r.kind === "help"));
  await help.settled();
  const [internal] = mailsFor(sentNow.body.id);
  // A link's query is removed too: it can carry a key (src/ops/events.ts redactSecrets).
  assert.match(internal.text, /×2 · command: Error: fetch https:\/\/api\.example\/x\?\[query removed\] failed for \[email removed\]/);
  assert.ok(internal.text.includes("· bug · \"Save fails\" · rpt_old_bug · replied"));
  assert.ok(internal.text.includes("Last 24 h: 0 used, 3 failed"));
});

test("60 an hour per user, then 429 help_rate_limited with Retry-After; sending the same one again is free", async () => {
  const first = request();
  assert.equal((await ask("dee", first)).status, 201);
  for (let i = 0; i < HELP_PER_HOUR - 1; i++) assert.equal((await ask("dee", request())).status, 201);
  const limited = await ask("dee", request());
  assert.equal(limited.status, 429);
  const wait = limited.body.error.retryAfter;
  assert.ok(wait > 3500 && wait <= 3600, String(wait));
  assert.equal(Number(limited.headers.get("retry-after")), wait);
  assert.deepEqual(limited.body, { error: { code: "help_rate_limited", message: `You've sent a lot of requests in the last hour. Try again in ${Math.ceil(wait / 60)} min, or ask in the camelAI Discord.`, retryAfter: wait } });
  assert.equal((await ask("dee", first)).status, 200);
  // Refused before the request's context is read: its bot isn't even looked up.
  const looked: string[] = [];
  const spied = new Help({ db, bots: { get: async (_owner, bot) => { looked.push(bot); throw notFound("No such bot"); } }, to: "help@example.com", publicUrl });
  await assert.rejects(spied.submit(USERS.dee.id, { ...request(), topic: "other", blocking: "low", botId: anaBot } as Parameters<Help["submit"]>[1]), { code: "help_rate_limited" });
  assert.deepEqual(looked, []);
  // Others aren't held to Dee's.
  assert.equal((await ask("fay", request())).status, 201);
  // An hour on, the oldest no longer counts.
  await db.query("update issue_reports set created_at = now() - interval '61 minutes' where client_key = $1", [first.requestId]);
  assert.equal((await ask("dee", request())).status, 201);
  await help.settled();
});

test("a send that fails is tried again later, by the node's round; an email that went isn't sent twice", async () => {
  // The first try fails outright: both go on the retry.
  mail.failing = 1;
  const first = await ask("eve", request());
  await help.settled();
  const failed = await row(first.body.id);
  assert.equal(failed.emailed_at, null);
  assert.match(failed.email_error, /^internal: mailer said no/);
  await until(async () => !!(await row(first.body.id)).confirm_emailed_at);
  await help.settled();
  assert.deepEqual(mailsFor(first.body.id).map(message => message.cc ?? null), [null, ["eve@example.com"]]);
  assert.equal((await row(first.body.id)).email_attempts, 2);

  // Only the confirmation fails: the retry sends it alone.
  mail.failIf = message => !!message.cc;
  const second = await ask("eve", request());
  await help.settled();
  const half = await row(second.body.id);
  assert.ok(half.emailed_at);
  assert.equal(half.confirm_emailed_at, null);
  assert.match(half.email_error, /^confirmation: /);
  await until(async () => !!(await row(second.body.id)).confirm_emailed_at);
  await help.settled();
  assert.deepEqual(mailsFor(second.body.id).map(message => message.cc ?? null), [null, ["eve@example.com"]]);
  assert.equal((await row(second.body.id)).email_error, null);
});

test("ops reply hr-… reaches its sender, whatever the case; their DM says it's about their help request", async () => {
  const { body: { id } } = await ask("fay", request({ description: "Can't add my bot" }));
  const found = await recipient(db, id.toLowerCase());
  assert.deepEqual(found, { user: { id: USERS.fay.id, name: "Fay" }, report: { id, summary: "Can't add my bot" } });
  const message = await sendTeamMessage(db, { to: ` ${id.toLowerCase()} `, text: "Try Add to Discord again now.", author: "illiana" });
  assert.equal(message.report?.id, id);
  assert.equal((await db.query("select owner, report from team_messages where id = $1", [message.id])).rows[0].report, id);
  const dm = teamMessageDm({ id: message.id, text: message.text, report: message.report, at: message.at });
  assert.ok(dm.startsWith(`**Message from the camel team** about your help request \`${id}\` (Can't add my bot):`), dm);
  assert.ok(teamMessageDm({ id: "m", text: "t", report: { id: "rpt_abcdefgh123456", summary: "s" }, at: "" }).includes("about your report `rpt_abcdefgh123456`"));
  await help.settled();
});

test("report_issue's hourly limit doesn't count help requests", async () => {
  await db.query(`insert into issue_reports (id, owner, kind, summary, context, client_key, emailed_at)
    select 'HR-T' || n, $1, 'help', 'help ' || n, '{}', 'key-' || n, now() from generate_series(10, 21) n`, [USERS.fay.id]);
  const reported = await node.reports!.report({ owner: USERS.fay.id, agent: "agent-fay", kind: "feedback", summary: "Love it" });
  assert.ok(reported.id);
  await node.reports!.settled();
});

test("an issue report's user email is their effective email: one they added", async () => {
  // Cy added cy.added@example.com (above), over Discord's cy.discord@example.com.
  const { id } = await node.reports!.report({ owner: USERS.cy.id, agent: "agent-cy", kind: "bug", summary: "Preview hangs" });
  const stored = await row(id);
  assert.deepEqual(stored.context.user, { id: USERS.cy.id, name: "Cy", email: "cy.added@example.com" });
  assert.ok(reportEmail(stored).text.includes("Email: cy.added@example.com\n"));
  await node.reports!.settled();
  assert.ok(sent.some(message => message.subject === "[camel-bots bug] Preview hangs" && message.text.includes("Email: cy.added@example.com")));
});

test("the daily digest lists help requests on a line of their own; the ops reports tool lists them as kind help", async () => {
  const { body: { id } } = await ask("bo", request({ description: "Digest me please" }));
  const helps = (await db.query("select id from issue_reports where kind = 'help' and created_at > now() - interval '1 day'")).rows;
  const reportsNow = (await db.query("select kind from issue_reports where kind <> 'help' and created_at > now() - interval '1 day'")).rows;
  const bugs = reportsNow.filter(entry => entry.kind === "bug").length;
  const { subject, text } = await digest(db, { since: new Date(Date.now() - 86_400_000) });
  assert.ok(text.includes(`Help requests since the last digest: ${helps.length}\n`), text);
  assert.match(subject, new RegExp(`, ${reportsNow.length} reports, ${helps.length} help$`));
  // Help requests aren't counted as camel-builder's feedback.
  assert.ok(text.includes(`Builder reports since the last digest: ${reportsNow.length ? `${bugs} bug${bugs === 1 ? "" : "s"}, ${reportsNow.length - bugs} feedback` : "none"}\n`), text);
  // Oldest first, as the bugs are, 10 at most.
  const { rows: oldest } = await db.query(`
    select r.id, r.summary, u.name from issue_reports r left join users u on u.id = r.owner
    where r.kind = 'help' and r.created_at > now() - interval '1 day' order by r.created_at limit 10`);
  assert.deepEqual(text.split("\n").filter(line => line.startsWith("  help     ")), oldest.map(entry => `  help     ${entry.name}: ${entry.summary} [${entry.id}]`));

  await help.settled();
  const reports = opsTools(db, []).find(tool => tool.name === "reports")!;
  const rows = (await reports.run({ days: 7 })).rows as Array<Record<string, unknown>>;
  const listed = rows.find(entry => entry.id === id);
  assert.deepEqual({ ...listed, at: !!listed?.at }, { id, at: true, kind: "help", user_id: USERS.bo.id, user_name: "bo", summary: "Digest me please", emailed: true, replies: 0 });
});

test("signed out, cross-site and bad requests are refused; without a mailer a request is only stored", async () => {
  assert.equal((await call(null, "POST", "/api/help", request())).body.error.code, "unauthenticated");
  assert.equal((await call(cookies.fay, "POST", "/api/help", request(), { origin: publicUrl })).body.error.code, "csrf");
  for (const [change, message] of [
    [{ topic: "praise" }, /^topic: /], [{ requestId: "not-a-uuid" }, /^requestId: /], [{ description: "   " }, /^description: /],
    [{ blocking: "urgent" }, /^blocking: /], [{ botId: "b".repeat(65) }, /^botId: /], [{ screen: "big" }, /^screen: /], [{ description: "x".repeat(4001) }, /^description: /],
  ] as const) {
    const refused = await ask("fay", request(change));
    assert.equal(refused.status, 400, JSON.stringify(change));
    assert.equal(refused.body.error.code, "invalid_request");
    assert.match(refused.body.error.message, message);
  }

  // On a schema of its own: the node's rounds would send it.
  const logged: string[] = [];
  const log = console.log;
  console.log = (line: string) => { logged.push(line); };
  try {
    const owner = await quietUser(null);
    const quiet = helpOn(null);
    const stored = await quiet.submit(owner, { ...input(), botId: "x" });
    assert.equal(stored.created, true);
    assert.equal((await quietRow(stored.id)).emailed_at, null);
    assert.ok(logged.some(line => line.includes('"type":"help_email_skipped"') && line.includes(stored.id)));
    quiet.start();
    await quiet.settled();
    assert.equal((await quietRow(stored.id)).email_attempts, 0);
  } finally {
    console.log = log;
  }
});

test("restart: a request whose email failed goes when the next node starts, with no new request; not before its wait", async () => {
  const owner = await quietUser("gil@example.com");
  // The node that stored it: its send failed, and it stopped before trying again.
  const stopped = helpOn(failingSend);
  const { id } = await stopped.submit(owner, input());
  await stopped.settled();
  stopped.close();
  const failed = await quietRow(id);
  assert.deepEqual([failed.emailed_at, failed.confirm_emailed_at, failed.email_attempts], [null, null, 1]);
  assert.match(failed.email_error, /^internal: mailer said no/);
  // A node starting within its wait (a minute, after a first failure) leaves it be.
  const got: OutgoingMail[] = [];
  const early = helpOn(async message => { got.push(message); });
  early.start();
  await early.settled();
  early.close();
  assert.equal(got.length, 0);
  // Past it, the next node to start sends both.
  await qdb.query("update issue_reports set email_claimed_until = now() - interval '1 second' where id = $1", [id]);
  const next = helpOn(async message => { got.push(message); });
  next.start();
  await next.settled();
  next.close();
  assert.deepEqual(kinds(got), [`${id} confirmation`, `${id} internal`]);
  const sent = await quietRow(id);
  assert.ok(sent.emailed_at && sent.confirm_emailed_at);
  assert.deepEqual([sent.email_attempts, sent.email_claimed_until, sent.email_error], [2, null, null]);
});

test("a request sent again whose emails didn't go sends them; once sent, sending it again sends nothing", async () => {
  const owner = await quietUser("gil@example.com");
  const body = input();
  // Stored by a node that stopped before sending (none at all here: it had no mailer).
  const stored = await helpOn(null).submit(owner, body);
  const got: OutgoingMail[] = [];
  const live = helpOn(async message => { got.push(message); });
  assert.deepEqual(await live.submit(owner, body), { id: stored.id, replyEmail: "gil@example.com", created: false });
  await live.settled();
  assert.deepEqual(kinds(got), [`${stored.id} confirmation`, `${stored.id} internal`]);
  assert.equal((await live.submit(owner, body)).created, false);
  await live.settled();
  assert.equal(got.length, 2);
});

test("a claim a node left when it stopped mid-send is taken over once it expires; a live one isn't", async () => {
  const owner = await quietUser(null);
  const { id } = await helpOn(null).submit(owner, input());
  // A node claimed it (a try), then stopped mid-send.
  await qdb.query("update issue_reports set email_attempts = 1, email_claimed_until = now() + interval '1 minute' where id = $1", [id]);
  const got: OutgoingMail[] = [];
  const other = helpOn(async message => { got.push(message); });
  await other.deliver();
  assert.equal(got.length, 0);
  // Its claim expired: the next round takes it over.
  await qdb.query("update issue_reports set email_claimed_until = now() - interval '1 second' where id = $1", [id]);
  await other.deliver();
  assert.deepEqual(kinds(got), [`${id} internal`]);
  assert.equal((await quietRow(id)).email_attempts, 2);
});

/** The JSON error lines logged while `work` runs, parsed. */
const errorsOf = async (work: () => Promise<void>) => {
  const lines: Array<Record<string, unknown>> = [];
  const error = console.error;
  console.error = (line: unknown) => { try { lines.push(JSON.parse(String(line))); } catch { /* not ours */ } };
  try { await work(); } finally { console.error = error; }
  return lines;
};

test("ten tries at most: emails that keep failing are given up on once, logged as such (the digest still lists the request)", async () => {
  const owner = await quietUser("gil@example.com");
  let tries = 0;
  // No wait between tries here.
  const failing = helpOn(async () => { tries++; throw new Error("mailer said no"); }, { retryMs: [0] });
  const body = input();
  let id = "";
  const logged = await errorsOf(async () => {
    ({ id } = await failing.submit(owner, body));
    for (let round = 0; round < 12; round++) await failing.deliver();
  });
  assert.equal(tries, 10);
  const left = await quietRow(id);
  assert.deepEqual([left.emailed_at, left.email_attempts], [null, 10]);
  assert.match(left.email_error, /^internal: mailer said no/);
  assert.equal(logged.filter(line => line.type === "help_email_failed" && line.report === id).length, 10);
  assert.deepEqual(logged.filter(line => line.type === "help_email_given_up" && line.report === id), [{ type: "help_email_given_up", report: id, mail: "internal", attempts: 10, error: "mailer said no" }]);
  // Nor does a working node, or the request sent again, try an eleventh time.
  const got: OutgoingMail[] = [];
  const next = helpOn(async message => { got.push(message); });
  await next.deliver();
  await qdb.query("update issue_reports set email_claimed_until = null where id = $1", [id]);
  await next.deliver();
  assert.equal((await next.submit(owner, body)).created, false);
  await next.settled();
  assert.equal(got.length, 0);
});

test("a failed email waits longer each time: 1, 5, 15 and 30 minutes, then hourly, about 6 hours in all", async () => {
  const owner = await quietUser(null);
  const failing = helpOn(async () => { throw new Error("mailer said no"); });
  const { id } = await failing.submit(owner, input());
  const waits: number[] = [];
  await errorsOf(async () => {
    await failing.settled();
    for (;;) {
      const { rows: [held] } = await qdb.query("select email_attempts, round(extract(epoch from email_claimed_until - now()))::int as wait from issue_reports where id = $1", [id]);
      waits.push(held.wait / 60);
      if (held.email_attempts === 10) break;
      // Not before its wait is over...
      await failing.deliver();
      assert.equal((await quietRow(id)).email_attempts, held.email_attempts);
      // ...and then, by the next round.
      await qdb.query("update issue_reports set email_claimed_until = now() - interval '1 second' where id = $1", [id]);
      await failing.deliver();
    }
  });
  // The wait after each of the 10 tries (the last's is moot: none follows).
  assert.deepEqual(waits, [1, 5, 15, 30, 60, 60, 60, 60, 60, 60]);
  assert.equal(waits.slice(0, -1).reduce((sum, wait) => sum + wait, 0), 351);
});

test("two nodes looking at once send each email once", async () => {
  // 12 requests (more than a round's 10), each with both emails.
  const ids: string[] = [];
  for (let user = 0; user < 3; user++) {
    const owner = await quietUser(`gil${user}@example.com`);
    for (let i = 0; i < 4; i++) ids.push((await helpOn(null).submit(owner, input())).id);
  }
  const got: OutgoingMail[] = [];
  const slowly = async (message: OutgoingMail) => { await new Promise(resolve => setTimeout(resolve, 5)); got.push(message); };
  // Each node on a pool of its own, as two separate server processes are.
  const nodes = [0, 1].map(() => new Help({
    db: quietDb.pool(), bots: { get: async () => { throw notFound("No such bot"); } }, to: "help@example.com", publicUrl,
    mailer: { send: slowly }, from: "camel-bots@mail.example.com",
  }));
  await Promise.all(nodes.map(each => each.deliver()));
  await Promise.all(nodes.map(each => each.deliver()));
  assert.deepEqual(kinds(got), ids.flatMap(id => [`${id} confirmation`, `${id} internal`]).sort());
  const { rows } = await qdb.query("select email_attempts, count(*)::int as n from issue_reports where id = any($1) group by 1", [ids]);
  assert.deepEqual(rows, [{ email_attempts: 1, n: 12 }]);
});

test("a slow round sends nothing another node took over: each request's emails go once", async () => {
  // 10 requests, as in the review's run: 7 with an email (both emails), 3 without (the team's only).
  const ids: string[] = [];
  const expected: string[] = [];
  for (let i = 0; i < 10; i++) {
    const owner = await quietUser(i % 3 === 2 ? null : `gil${i}@example.com`);
    const { id } = await helpOn(null).submit(owner, input());
    ids.push(id);
    expected.push(`${id} internal`, ...(i % 3 === 2 ? [] : [`${id} confirmation`]));
  }
  const got: OutgoingMail[] = [];
  // Node A's round stalls in its third email (the second request's team email).
  let stalled!: (id: string) => void;
  const atStall = new Promise<string>(resolve => { stalled = resolve; });
  let resume!: () => void;
  const resumed = new Promise<void>(resolve => { resume = resolve; });
  let fromA = 0;
  const a = helpOn(async message => {
    if (++fromA === 3) { stalled(message.tags!.help_request); await resumed; }
    got.push(message);
  });
  const roundA = a.deliver();
  const current = await atStall;
  // Minutes on, as if its emails had been slow: every claim but the one whose email is under way has run out (an email
  // gives up in 15 s, well within its claim; a round that claimed all 10 at its start would have lost the other 8
  // here). Node B's round takes the rest over meanwhile; then A goes on.
  await qdb.query("update issue_reports set email_claimed_until = now() - interval '1 second' where id = any($1) and id <> $2 and email_claimed_until is not null", [ids, current]);
  await helpOn(async message => { got.push(message); }).deliver();
  resume();
  await roundA;
  await a.deliver();
  assert.deepEqual(kinds(got.filter(message => ids.includes(message.tags!.help_request))), expected.sort());
  const { rows } = await qdb.query("select email_attempts, email_claimed_until, count(*)::int as n from issue_reports where id = any($1) and emailed_at is not null group by 1, 2", [ids]);
  assert.deepEqual(rows, [{ email_attempts: 1, email_claimed_until: null, n: 10 }]);
});

test("a node whose claim was taken over writes nothing over the new holder's, and sends no more of that request", async () => {
  for (const fails of [true, false]) {
    const owner = await quietUser("gil@example.com");
    const { id } = await helpOn(null).submit(owner, input());
    const got: OutgoingMail[] = [];
    // Node A's team email hangs (its node stalled past the claim), then fails or goes.
    let stalled!: () => void;
    const atStall = new Promise<void>(resolve => { stalled = resolve; });
    let resume!: () => void;
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    const a = helpOn(async message => {
      stalled();
      await resumed;
      if (fails) throw new Error("mailer said no");
      got.push(message);
    });
    const roundA = a.deliver();
    await atStall;
    // Its claim ran out: node B takes the request over and sends both.
    await qdb.query("update issue_reports set email_claimed_until = now() - interval '1 second' where id = $1", [id]);
    await helpOn(async message => { got.push(message); }).deliver();
    const taken = await quietRow(id);
    assert.ok(taken.emailed_at && taken.confirm_emailed_at);
    assert.deepEqual([taken.email_attempts, taken.email_claimed_until, taken.email_error], [2, null, null]);
    await errorsOf(async () => { resume(); await roundA; });
    // A's failure (its error and wait) or its sent email isn't written over B's; nor does A send the confirmation. The
    // email it had under way when it stalled went twice, as any sender's can when a send outlives its claim.
    assert.deepEqual(await quietRow(id), taken, fails ? "failed" : "went");
    assert.deepEqual(kinds(got), fails ? [`${id} confirmation`, `${id} internal`] : [`${id} confirmation`, `${id} internal`, `${id} internal`]);
  }
});

test("monthly help reads shared free spend across upgrades, invoice payments, credit lots and unsettled runs", async () => {
  const owner = await quietUser(null);
  const credits = new EndUserCredits({ db: qdb, camelRun: { url: "https://unused.invalid", apiKey: "unused" },
    builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 1, paid: true, monthlyFreeTier: "on" });
  const service = helpOn(null, { credits });
  const submit = async () => quietRow((await service.submit(owner, input())).id);
  await qdb.query("insert into stripe_customers(owner,customer_id) values ($1,'cus_help')", [owner]);
  await qdb.query(`insert into credit_subscriptions(subscription,owner,provider,status,period_end,tier,stripe_status)
    values ('sub_help',$1,'stripe',0,now()+interval '1 month','plus','active')`, [owner]);
  await qdb.query(`insert into credit_purchases(entitlement,owner,sku,product,type,provider,subscription,amount_cents,granted_at)
    values ('stripe:sub_help',$1,'plus','plan',0,'stripe','sub_help',999,now())`, [owner]);
  await qdb.query(`insert into credit_plan_months(subscription,owner,entitlement,provider,tier,period_start,period_end,lot_key,credits,granted_at)
    values ('sub_help',$1,'stripe:sub_help','stripe','plus',now(),now()+interval '1 month','stripe-plan:help',1000,now())`, [owner]);
  await qdb.query(`insert into stripe_invoices(invoice,entitlement,product,credits,lot_key,amount_cents,amount_paid,period_start,period_end)
    select 'in_help', entitlement,'plan',1000,lot_key,999,1050,period_start,period_end from credit_plan_months where subscription='sub_help'`);
  const day = new Date().toISOString().slice(0, 10);
  await qdb.query(`insert into end_user_days(tenant,end_user,day,bucket,allowance_spent,paid_spent) values
    ($1,$2,$3,'builder',1411,25000),($1,$2,$3,'bot:help',0,10000),($1,$2,$3::date-interval '1 month','builder',1000000,0)`,
  [LOCAL_CREDIT_TENANT, owner, day]);
  await qdb.query("insert into end_users(tenant,id,balance,created_at,updated_at) values ($1,$2,5800000,0,0)", [LOCAL_CREDIT_TENANT, owner]);
  await qdb.query(`insert into end_user_lots(tenant,end_user,key,amount,remaining,expires_at,created_at)
    values ($1,$2,'entry:stripe-plan:help',10000000,5800000,$3,0)`, [LOCAL_CREDIT_TENANT, owner, Date.now() + 86_400_000]);
  await qdb.query("insert into end_user_v2_runs(run_id,agent_id,end_user,bucket) values ('run_help','agt_help',$1,'builder')", [owner]);
  await qdb.query("insert into bot_credit_out(bot,subject,day) values ('monthly-help',$1,$2)", [owner, day]);
  const stored = await submit();
  const { usage, billing, unavailable } = stored.context;
  assert.deepEqual(unavailable, []);
  assert.deepEqual([billing.subscriptionStatus, billing.tier, billing.provider, billing.everPaid], ["active", "plus", "stripe", true]);
  assert.deepEqual([billing.totalPaidUsd, billing.planMonths, billing.monthsPaid, billing.stripeCustomerId], [10.5, 1, 1, "cus_help"]);
  assert.deepEqual([usage.planReplacedFree, usage.dailyUsd, usage.spentUsd, usage.paidSpentUsd, usage.allTimeFreeUsd], [true, 0, 0.001411, 0.035, 1.001411]);
  assert.deepEqual([usage.balanceCredits, usage.lots[0].kind, usage.lots[0].credits, usage.inFlightRuns.count, usage.botsOutOfCredit], [580, "plan", 580, 1, 1]);
  const email = helpInternalEmail(stored);
  assert.match(email.text, /replaced by camelBot Plus; 0.25 credits \/ \$0.0014 used earlier this month/);
  assert.doesNotMatch(email.text, /\$0.00 of \$0.00/);

  // An upgrade invoice changes gross paid within the same month. A failed renewal still has paid coverage.
  await qdb.query(`insert into stripe_invoices(invoice,entitlement,product,credits,amount_paid,period_start,period_end)
    select 'in_help_upgrade',entitlement,'pro',150,250,period_start + interval '1 day',period_end
    from credit_plan_months where subscription='sub_help'`);
  await qdb.query("update credit_subscriptions set status=2, stripe_status='past_due', paid_through=period_end where subscription='sub_help'");
  const due = (await submit()).context.billing;
  assert.deepEqual([due.subscriptionStatus, due.stripeStatus, due.planMonths, due.monthsPaid, due.totalPaidUsd], ["active", "past_due", 1, 1, 13]);
  assert.ok(due.paidThrough && !due.renewsAt);
  await qdb.query("update credit_subscriptions set status=2, cancel_at_period_end=true where subscription='sub_help'");
  const cancel = (await submit()).context.billing;
  assert.equal(cancel.subscriptionStatus, "canceling");
  assert.ok(cancel.endsAt);
  await qdb.query("update credit_purchases set ended_at=now(), deleted_at=now(), deleted=true, unrecovered=10000 where entitlement='stripe:sub_help'");
  await qdb.query(`insert into stripe_refunds(payment,cumulative_cents,entitlement,cents,recovered,owed,full_refund,done_at)
    values ('in_help',200,'stripe:sub_help',200,0,10000,false,now()),('in_help',500,'stripe:sub_help',300,0,0,false,now())`);
  await qdb.query("insert into stripe_disputes(dispute,entitlement,status) values ('dp_help','stripe:sub_help','open'),('dp_lost','stripe:sub_help','lost')");
  await qdb.query(`insert into stripe_refunds(payment,cumulative_cents,entitlement,cents,recovered,owed,full_refund,done_at,restored_at,dispute)
    values ('in_help_upgrade',250,'stripe:sub_help',250,0,0,true,now(),now(),'dp_restored'),('in_help',600,'stripe:sub_help',100,0,0,false,now(),null,'dp_lost')`);
  await qdb.query("update end_users set balance=-10000 where tenant=$1 and id=$2", [LOCAL_CREDIT_TENANT, owner]);
  const past = (await submit()).context.billing;
  assert.deepEqual([past.subscriptionStatus, past.tier, past.refunded, past.refunds, past.refundedUsd, past.totalPaidUsd, past.openDisputes, past.unrecoveredCredits, past.owedCredits],
    ["past", "plus", true, 3, 6, 13, 1, 1, 1]);
  assert.ok(past.endedAt);
});

test("abandoned checkouts and test packs have no paid history, real packs and Discord months use their own prices", async () => {
  const owner = await quietUser(null);
  const service = helpOn(null);
  const billing = async () => (await quietRow((await service.submit(owner, input())).id)).context.billing;
  await qdb.query(`insert into credit_subscriptions(subscription,owner,provider,status,stripe_status,requested_product)
    values ('sub_abandoned',$1,'stripe',1,'incomplete_expired','plan')`, [owner]);
  await qdb.query("insert into stripe_checkouts(session_id,owner,product) values ('cs_help',$1,'pro')", [owner]);
  await qdb.query(`insert into credit_purchases(entitlement,owner,sku,product,type,provider,test,granted_at)
    values ('test_pack',$1,'small','pack500',4,'discord',true,now())`, [owner]);
  await qdb.query("insert into credit_subscriptions(subscription,owner,status) values ('dc_test',$1,1)", [owner]);
  await qdb.query(`insert into credit_purchases(entitlement,owner,sku,product,type,test,subscription,ended_at)
    values ('dc_test_ent',$1,'plan','plan',4,true,'dc_test',now())`, [owner]);
  // A historical grant without its entitlement ID still belongs to the test subscription.
  await qdb.query(`insert into credit_plan_months(subscription,period_start,owner,credits,granted_at)
    values ('dc_test',now()-interval '1 month',$1,1000,now())`, [owner]);
  const free = await billing();
  assert.deepEqual([free.subscriptionStatus, free.everPaid, free.totalPaidUsd, free.testPurchases, free.pendingCheckout], ["none", false, 0, 2, "pro"]);
  await qdb.query(`insert into credit_purchases(entitlement,owner,sku,product,type,provider,amount_cents,granted_at)
    values ('real_pack',$1,'small','pack500',0,'stripe',299,null),('discord_pack',$1,'med','pack1000',1,'discord',null,now())`, [owner]);
  const pack = await billing();
  assert.deepEqual([pack.subscriptionStatus, pack.everPaid, pack.totalPaidUsd, pack.packs, pack.ungrantedPurchases],
    ["none", true, 12.98, { pack500: 1, pack1000: 1 }, 1]);
  assert.ok(pack.listEstimate && pack.firstPaidAt && pack.lastPaidAt);
  await qdb.query(`insert into credit_purchases(entitlement,owner,sku,product,type,subscription,ended_at)
    values ('dc_ent',$1,'pro','pro',1,'dc_sub',now())`, [owner]);
  await qdb.query(`insert into credit_plan_months(subscription,period_start,owner,entitlement,tier,credits,granted_at)
    values ('dc_sub',now()-interval '1 month',$1,'dc_ent','pro',2200,now())`, [owner]);
  const former = await billing();
  assert.deepEqual([former.subscriptionStatus, former.tier, former.provider, former.refunded, former.totalPaidUsd, former.monthsPaid],
    ["past", "pro", "discord", false, 32.97, 1]);
  await qdb.query("update credit_purchases set deleted=true, deleted_at=now() where entitlement='dc_ent'");
  const refunded = await billing();
  assert.deepEqual([refunded.refunded, refunded.refunds, refunded.refundedUsd, refunded.totalPaidUsd], [true, 1, 19.99, 32.97]);
});

test("help shows scrubbed diagnostics to collaborators and keeps inaccessible bot signals out", async () => {
  const owner = USERS.ana.id, person = USERS.cy.id;
  const message = "details for private@example.com";
  await db.query("insert into bot_shares(bot) values ($1)", [anaBot]);
  await db.query("insert into bot_collaborators(bot,person) values ($1,$2)", [anaBot, person]);
  await db.query(`insert into builder_agents(owner,agent,setup,v2_agent,open_bot) values ($1,'client_old','setup','agt_current',$2)
    on conflict(owner) do update set v2_agent=excluded.v2_agent,open_bot=excluded.open_bot`, [owner, anaBot]);
  await db.query("update users set country='CA', locale='en', preferred_locale='fr', signup_ref='help-test' where id=$1", [owner]);
  await db.query("insert into builder_daily(owner,day,source,messages) values ($1,(now() at time zone 'utc')::date,'web',4) on conflict(owner,day,source) do update set messages=4", [owner]);
  await db.query(`insert into discord_apps(application_id,owner,bot_user_id,name,public_key,token,status,status_detail,gateway_state,gateway_detail,gateway_since,commands_problem)
    values ('help-app',$1,'help-bot-user','Dice App','key','unused','ready',$2,'offline',$2,now(),$2)`, [owner, message]);
  await db.query("update discord_bots set app='help-app' where bot=$1", [anaBot]);
  await db.query("update app_bots set saved_hash='new', own_app_required=true, banned_at=now(), ban_reason=$2, paused=true, page_made_at=now() where bot=$1", [anaBot, message]);
  await db.query(`insert into creators(user_id,status,code,social_url,video_url,disclosure_agreed_at,active_until)
    values ($1,'approved','HELP','https://example.com/profile','https://example.com/video',now(),now()+interval '1 day')`, [owner]);
  await db.query("insert into bot_public_links(bot,code,made_by) values ($1,'help-link',$2)", [anaBot, owner]);
  await db.query("insert into bot_public_servers(bot,guild) values ($1,'help-server')", [anaBot]);
  await db.query(`insert into bot_versions(bot,version,script,manifest,source_hash) values ($1,10,'', '{"listen":true,"speak":true}', 'old')`, [anaBot]);
  await db.query("insert into bot_releases(bot,version) values ($1,10)", [anaBot]);
  await db.query("insert into bot_credit_out(bot,subject,day) values ($1,$2,(now() at time zone 'utc')::date)", [anaBot, owner]);
  await db.query(`insert into manager_briefs(id,bot,agent,person,builder_agent,request,notice,task,prompt,error)
    values ('help-brief',$1,'manager',$2,'builder','req','notice','task','prompt',$3)`, [anaBot, owner, message]);
  await db.query(`insert into heal_attempts(bot,version,class,kind,signature,mode,state,summary)
    values ($1,10,'runtime','command','help-sig','on','error',$2)`, [anaBot, message]);
  await db.query(`insert into ops_events(kind,subject,detail) values ('sqlite_cap_observed',$1,$3),('sqlite_cap_observed',$1,$3),
    ('paywall_shown',$2,$3)`, [anaBot, person, JSON.stringify({ message })]);
  await db.query(`insert into ops_events(kind,subject,at) values ('sqlite_cap_observed',$1,now()-interval '8 days'),
    ('unrelated',$2,now())`, [anaBot, person]);
  await db.query("insert into bot_events(bot,version,kind,ok,reason,error,wall_ms,node) values ($1,10,'command',false,'error',$2,0,'help')", [anaBot, message]);

  const get = async (name: string, botId: string | null): Promise<HelpContext> => {
    const response = await ask(name, request({ botId }));
    assert.equal(response.status, 201);
    return (await row(response.body.id)).context;
  };
  const shared = await get("cy", anaBot);
  assert.deepEqual(shared.unavailable, []);
  assert.deepEqual([shared.bot?.role, shared.bot?.ownerId, shared.bot?.creditOut, shared.bot?.unreleasedDraft], ["collaborator", owner, true, true]);
  assert.ok(shared.errors?.some(e => e.example?.includes("[email removed]")));
  assert.deepEqual(shared.bot?.features, ["voice", "realtime voice", "web page", "public link (1 server)", "own-app required"]);
  assert.deepEqual(shared.bot?.manifest, { commands: 0, agents: 0, tools: 0, schedules: 0 });
  assert.equal(shared.bot?.app?.gateway, "offline");
  for (const field of [shared.bot?.banned?.reason, shared.bot?.app?.commandsProblem, shared.bot?.app?.gatewayDetail, shared.bot?.app?.statusDetail,
    shared.bot?.briefs?.[0]?.error, shared.bot?.heals?.[0]?.summary, shared.signals?.find(s => s.kind === "sqlite_cap_observed")?.detail]) {
    assert.match(field ?? "", /\[email removed\]/);
  }
  assert.equal(shared.signals?.find(s => s.kind === "sqlite_cap_observed")?.count, 2);
  assert.ok(shared.signals?.some(s => s.kind === "paywall_shown"));
  assert.ok(!shared.signals?.some(s => s.kind === "unrelated"));
  assert.equal(shared.who.botsSummary?.collab, 1);
  const denied = await get("bo", anaBot);
  assert.equal(denied.bot, null);
  assert.equal(denied.errors, null);
  assert.ok(!denied.signals?.some(s => s.kind === "sqlite_cap_observed"));
  assert.ok(!denied.recentBriefs?.some(b => b.bot === anaBot));
  const account = await get("ana", null);
  assert.deepEqual([account.who.builderAgent, account.who.openBot, account.who.signupSource, account.who.locale, account.who.country],
    ["agt_current", anaBot, "help-test", "fr", "CA"]);
  assert.ok(account.who.builderMessages!.last7d >= 4);
  assert.deepEqual([account.who.creator?.status, account.who.creator?.code, account.who.creator?.active], ["approved", "HELP", true]);
  assert.ok(account.who.creator?.activeUntil);
  assert.equal(account.who.botsSummary?.banned, 1);
  assert.equal(account.who.botsSummary?.paused, 0);
  assert.equal(account.who.botsSummary?.live, 0);
  assert.equal(account.who.botsSummary?.draft, 0);
  assert.equal(account.who.botsSummary?.list[0].ownApp, true);
  assert.ok(account.who.botsSummary!.list[0].failed24h > 0);
  assert.equal(account.who.apps?.[0].gateway, "offline");
  assert.equal(account.recentBriefs?.[0].id, "help-brief");
  assert.ok(account.reports?.some(r => r.kind === "help"));
  assert.ok(!JSON.stringify(account).includes("private@example.com"));
  await help.settled();
});
