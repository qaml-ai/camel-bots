// People's emails (src/api/user-email.ts; migrations/041_user_email.sql): what /api/me asks someone with none (sign in
// with Discord again, or type one), a typed address confirmed by a link (rate limited, once, never replaced by Discord's),
// the unsubscribe link in every email (asks on GET, unsubscribes on POST, signed per account), and the team's replies
// emailed only with `email: true`. Addresses never reach the logs. A real node on Postgres, with Discord faked.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import type { OutgoingMail } from "../src/api/issue-reports.ts";
import { redactEmails, VERIFY_PER_HOUR } from "../src/api/user-email.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const publicUrl = "https://bots.example";
const TOKEN = "ops-token-of-the-operator-0123456789abcdef";
type Profile = { id: string; username: string; global_name: string; avatar: null; email?: string | null; verified?: boolean };
const USERS: Record<"ana" | "bo" | "cy", Profile> = {
  ana: { id: "300000000000000021", username: "ana", global_name: "Ana", avatar: null, email: "ana@example.com", verified: true },
  bo: { id: "300000000000000022", username: "bo", global_name: "Bo", avatar: null, email: "bo@example.com", verified: false },
  // Signed in before camel asked for the email scope: Discord's answer has no email at all.
  cy: { id: "300000000000000023", username: "cy", global_name: "Cy", avatar: null },
};
type Name = keyof typeof USERS;

// Everything logged, to check no address is in it.
const logged: string[] = [];
for (const level of ["log", "error", "warn"] as const) {
  const original = console[level].bind(console);
  console[level] = (...values: unknown[]) => { logged.push(values.map(String).join(" ")); original(...values); };
}

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new V8Exec({ prespawn: 0 });
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: `token-${new URLSearchParams(req.body).get("code")!.split(":")[0]}`, expires_in: 3600 } };
  const signedIn = Object.keys(USERS).find(name => req.headers.authorization === `Bearer token-${name}`) as Name | undefined;
  if (req.path === "/users/@me" && signedIn) return { body: USERS[signedIn] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

const sent: OutgoingMail[] = [];
const mailer = { async send(message: OutgoingMail) { sent.push(message); } };
const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "email-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  issueReports: { to: "support@example.com", from: "camel-bots@mail.example.com", mailer },
  ops: { token: TOKEN, watch: false },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

const signIn = async (name: Name) => {
  const state = new URL((await fetch(`${node.url}/auth/discord`, { redirect: "manual" })).headers.get("location")!).searchParams.get("state")!;
  return (await fetch(`${node.url}/auth/discord/callback?code=${name}:${state}&state=${state}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0];
};
const send = (cookie: string, method: string, path: string, body?: unknown) => fetch(`${node.url}${path}`, {
  method, headers: { cookie, "x-requested-with": "fetch", origin: publicUrl, "content-type": "application/json" }, body: JSON.stringify(body),
});
const me = async (cookie: string, patch?: unknown) => (await (patch === undefined ? fetch(`${node.url}/api/me`, { headers: { cookie } }) : send(cookie, "PATCH", "/api/me", patch))).json() as Promise<any>;
const linkIn = (mail: OutgoingMail) => /https:\/\/bots\.example(\/email\/verify\?t=\S+)/.exec(mail.text)![1];
const user = async (name: Name) => (await db.query("select email, email_source, email_off_at from users where id = $1", [USERS[name].id])).rows[0];

const cookies = { ana: await signIn("ana"), bo: await signIn("bo"), cy: await signIn("cy") };

test("what /api/me asks: nothing with an email, Discord again before the email scope, else to type one", async () => {
  const ana = await me(cookies.ana);
  assert.deepEqual([ana.email, ana.emailSource, ana.emailOff, ana.emailPrompt], ["ana@example.com", "discord", false, null]);
  // Discord's email isn't verified: signing in again won't help, so it asks to type one.
  assert.deepEqual([(await me(cookies.bo)).email, (await me(cookies.bo)).emailPrompt], [null, "link"]);
  assert.equal((await me(cookies.cy)).emailPrompt, "discord");

  // Signing in again, now with the email scope, keeps the verified email and lands where it started.
  USERS.cy = { ...USERS.cy, email: "cy@example.com", verified: true };
  const start = await fetch(`${node.url}/auth/discord?next=${encodeURIComponent("/bots/b1?tab=logs")}`, { redirect: "manual" });
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  assert.equal(new URL(start.headers.get("location")!).searchParams.get("scope"), "identify guilds email");
  const back = await fetch(`${node.url}/auth/discord/callback?code=cy:${state}&state=${state}`, { redirect: "manual" });
  assert.equal(back.headers.get("location"), "/bots/b1?tab=logs");
  const cy = await me(back.headers.get("set-cookie")!.split(";")[0]);
  assert.deepEqual([cy.email, cy.emailSource, cy.emailPrompt], ["cy@example.com", "discord", null]);

  // Closing the banner is for good.
  await db.query("update users set email = null, email_source = null where id = $1", [USERS.cy.id]);
  assert.equal((await me(cookies.cy, { emailPromptDismissed: true })).emailPrompt, null);
  assert.equal((await me(cookies.cy)).emailPrompt, null);
});

test("a typed email counts once its link is opened, once, and Discord's never replaces it", async () => {
  sent.length = 0;
  assert.equal((await send(cookies.bo, "POST", "/api/me/email", { email: "not an email" })).status, 400);
  assert.equal(sent.length, 0);
  assert.equal((await send(cookies.bo, "POST", "/api/me/email", { email: " bo.typed@example.com " })).status, 202);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ["bo.typed@example.com"]);
  assert.equal(sent[0].subject, "Confirm your email for camel bots");
  assert.equal((await user("bo")).email, null);

  const link = linkIn(sent[0]);
  const opened = await fetch(`${node.url}${link}`);
  assert.equal(opened.status, 200);
  assert.match(await opened.text(), /Email confirmed/);
  assert.deepEqual(await user("bo"), { email: "bo.typed@example.com", email_source: "link", email_off_at: null });
  assert.equal((await fetch(`${node.url}${link}`)).status, 410);
  assert.equal((await fetch(`${node.url}/email/verify?t=made-up`)).status, 410);

  // Discord verifies another address later: the typed one stays.
  USERS.bo = { ...USERS.bo, email: "bo.discord@example.com", verified: true };
  await signIn("bo");
  assert.equal((await user("bo")).email, "bo.typed@example.com");
  // A sign-in that gives no email keeps the one there too.
  USERS.ana = { ...USERS.ana, verified: false };
  await signIn("ana");
  assert.equal((await user("ana")).email, "ana@example.com");
  USERS.ana = { ...USERS.ana, verified: true };

  // At most VERIFY_PER_HOUR links an hour (the one above counts).
  for (let i = 1; i < VERIFY_PER_HOUR; i++) assert.equal((await send(cookies.bo, "POST", "/api/me/email", { email: `bo${i}@example.com` })).status, 202);
  assert.equal((await send(cookies.bo, "POST", "/api/me/email", { email: "bo.more@example.com" })).status, 429);
});

test("unsubscribing: GET only asks, POST with the account's signature turns all email off; settings turn it back on", async () => {
  sent.length = 0;
  const reply = await fetch(`${node.url}/ops/reply`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ to: USERS.ana.id, text: "Hi Ana", author: "op", email: true }) });
  assert.equal(reply.status, 201);
  const link = /Unsubscribe from all camel bots email: (\S+)/.exec(sent[0].text)![1];
  const path = link.slice(publicUrl.length);

  const asked = await fetch(`${node.url}${path}`);
  assert.equal(asked.status, 200);
  assert.match(await asked.text(), /<form method="post"/);
  assert.equal((await user("ana")).email_off_at, null);
  const forged = path.replace(/t=[^&]+/, "t=AAAA");
  assert.equal((await fetch(`${node.url}${forged}`, { method: "POST" })).status, 400);
  // Someone else's id with ana's signature doesn't work either.
  assert.equal((await fetch(`${node.url}${path.replace(USERS.ana.id, USERS.bo.id)}`, { method: "POST" })).status, 400);
  // A mail client's one-click POST: no session, no CSRF header.
  const done = await fetch(`${node.url}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
  assert.equal(done.status, 200);
  assert.ok((await user("ana")).email_off_at);
  assert.equal((await me(cookies.ana)).emailOff, true);

  // Unsubscribed: a team reply isn't emailed.
  sent.length = 0;
  const quiet = await (await fetch(`${node.url}/ops/reply`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ to: USERS.ana.id, text: "Again", author: "op", email: true }) })).json() as any;
  assert.deepEqual(quiet.message.email, { result: "unsubscribed", address: "a**@example.com" });
  assert.equal(sent.length, 0);

  assert.equal((await me(cookies.ana, { emailOff: false })).emailOff, false);
  // Confirming a typed address turns email back on as well.
  await me(cookies.ana, { emailOff: true });
  await send(cookies.ana, "POST", "/api/me/email", { email: "ana.new@example.com" });
  await fetch(`${node.url}${linkIn(sent.at(-1)!)}`);
  assert.deepEqual(await user("ana"), { email: "ana.new@example.com", email_source: "link", email_off_at: null });
});

test("a team reply is emailed only with email: true, with the masked address in the answer", async () => {
  sent.length = 0;
  const post = async (body: unknown) => {
    const response = await fetch(`${node.url}/ops/reply`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const plain = await post({ to: USERS.bo.id, text: "Fixed it.", author: "op" });
  assert.equal(plain.status, 201);
  assert.equal(plain.body.message.email, undefined);
  assert.equal(sent.length, 0);

  const emailed = await post({ to: USERS.bo.id, text: "Fixed it, really.", author: "op", email: true });
  assert.deepEqual(emailed.body.message.email, { result: "sent", address: "b******@example.com" });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ["bo.typed@example.com"]);
  assert.equal(sent[0].subject, "A message from the camel team");
  assert.match(sent[0].text, /The camel team wrote to you:\n\nFixed it, really\.\n\nTo answer, message camel-builder: https:\/\/bots\.example\//);
  assert.ok(sent[0].headers?.["List-Unsubscribe"]);
  const { rows: [row] } = await db.query("select emailed_at from team_messages where id = $1", [emailed.body.message.id]);
  assert.ok(row.emailed_at);

  // No address: stored, not emailed.
  await db.query("update users set email = null, email_source = null where id = $1", [USERS.cy.id]);
  assert.deepEqual((await post({ to: USERS.cy.id, text: "Hello", author: "op", email: true })).body.message.email, { result: "no_email" });
  assert.equal((await post({ to: USERS.cy.id, text: "Hello", author: "op", email: "yes" })).status, 400);
  // The ops event has the outcome, never the address.
  const { rows: events } = await db.query("select detail from ops_events where kind = 'team_reply' order by id desc limit 1");
  assert.equal(events[0].detail.email, "no_email");
});

test("no address ever reaches the logs", () => {
  assert.ok(logged.length > 0);
  assert.deepEqual(logged.filter(line => /@example\.com/.test(line)), []);
  assert.equal(redactEmails("Email address is not verified: x.y@example.com, z@ex.co"), "Email address is not verified: [email], [email]");
});
