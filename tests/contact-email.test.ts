// Adding an email (src/api/contact-email.ts; POST /api/me/email/code, then /confirm): a 6-digit code to the address,
// stored only as a hash, that works 15 minutes and 5 tries, the newest sent only; one a minute per address (429 with
// Retry-After), 3 an hour and 10 a day per mailbox (any case or +tag), 10 an hour per user. Confirmed, the address is the user's email (source added): sign-in
// never changes it, /api/me shows it, and offline notices go to it. A real node on Postgres, with Discord, camelRun and
// the mailer faked.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { ContactEmails, addressKeyOf } from "../src/api/contact-email.ts";
import { ApiError } from "../src/api/http.ts";
import type { OutgoingMail } from "../src/api/mail.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { TIER_LIMITS } from "../src/shared/tiers.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const publicUrl = "https://bots.example";
const USERS: Record<string, { id: string; username: string; global_name: string; avatar: null; email?: string; verified?: boolean }> = {
  ana: { id: "300000000000000021", username: "ana", global_name: "Ana", avatar: null, email: "ana@example.com", verified: true },
  bo: { id: "300000000000000022", username: "bo", global_name: "Bo", avatar: null },
  cy: { id: "300000000000000023", username: "cy", global_name: "Cy", avatar: null },
  dee: { id: "300000000000000024", username: "dee", global_name: "Dee", avatar: null },
  eve: { id: "300000000000000025", username: "eve", global_name: "Eve", avatar: null },
  fay: { id: "300000000000000026", username: "fay", global_name: "Fay", avatar: null },
  gus: { id: "300000000000000027", username: "gus", global_name: "Gus", avatar: null },
};

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new LocalWorkerdExec();
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: `token-${new URLSearchParams(req.body).get("code")!.split(":")[0]}`, expires_in: 3600 } };
  const signedIn = Object.keys(USERS).find(name => req.headers.authorization === `Bearer token-${name}`);
  if (req.path === "/users/@me" && signedIn) return { body: USERS[signedIn] };
  if (req.method === "POST" && req.path === "/users/@me/channels") return { body: { id: `dm${req.body.recipient_id}` } };
  if (req.method === "POST" && /^\/channels\/dm\d+\/messages$/.test(req.path)) return { body: { id: discord.nextId() } };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

// The mail sent, and how many sends fail next.
const sent: OutgoingMail[] = [];
const mail = { failing: 0 };
const mailer = { async send(message: OutgoingMail) { if (mail.failing > 0) { mail.failing--; throw new Error("mailer said no to someone@example.com"); } sent.push(message); } };
const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "emails-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  apps: { vault: new LocalTokenVault(randomBytes(32)) },
  issueReports: { from: "camel-bots@mail.example.com", mailer },
  ops: { watch: false },
  ownerNotices: { send: true, watch: false },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

const signIn = (name: string) => signInAt(node.url, name);
const call = async (cookie: string | null, method: string, path: string, json?: unknown, headers: Record<string, string> = { "x-requested-with": "fetch", origin: publicUrl }) => {
  const response = await fetch(`${node.url}${path}`, {
    method, headers: { ...(cookie ? { cookie } : {}), ...(method !== "GET" ? headers : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, headers: response.headers, body: await response.json() as any };
};
const cookies = Object.fromEntries(await Promise.all(Object.keys(USERS).map(async name => [name, await signIn(name)] as const)));
const askCode = (name: string, address: string) => call(cookies[name], "POST", "/api/me/email/code", { address });
const confirm = (name: string, code: string) => call(cookies[name], "POST", "/api/me/email/confirm", { code });
/** The code in the last email sent to `address`. */
const codeSentTo = (address: string) => /^Your camel bots code: (\d{6})$/.exec(sent.findLast(message => message.to[0] === address)!.subject)![1];
/** Another 6-digit code than `code`. */
const other = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");
/** As if `name`'s codes were asked for `minutes` ago (past the one-a-minute wait). */
const age = (name: string, minutes: number) => db.query("update email_codes set created_at = created_at - make_interval(mins => $2) where user_id = $1", [USERS[name].id, minutes]);
/** A Me's email, and where it came from. */
const emailIn = (me: { email: unknown; emailSource?: unknown }) => ({ email: me.email, emailSource: me.emailSource });

test("a code to the address, then the code back: it's their email (added), shown on /api/me, and only its hash is kept", async () => {
  assert.deepEqual(emailIn((await call(cookies.ana, "GET", "/api/me")).body), { email: "ana@example.com", emailSource: "discord" });
  assert.equal((await call(cookies.bo, "GET", "/api/me")).body.email, null);

  const asked = await askCode("ana", "  Ana.New@Example.com ");
  assert.equal(asked.status, 200);
  assert.deepEqual(asked.body, { address: "Ana.New@Example.com", expiresInSeconds: 900, resendInSeconds: 60 });
  const email = sent.at(-1)!;
  assert.deepEqual(email.to, ["Ana.New@Example.com"]);
  assert.equal(email.from, "camel bots <camel-bots@mail.example.com>");
  assert.equal(email.cc, undefined);
  const code = codeSentTo("Ana.New@Example.com");
  assert.equal(email.text, `Your camel bots code is ${code}. Enter it in camel bots to confirm this email. It expires in 15 minutes. If you didn't ask for it, you can ignore this email.\n`);
  assert.ok(email.html?.includes(`>${code}</p>`), "the code in the HTML too, as plain digits");
  assert.ok(email.html?.includes(`<img src="${publicUrl}/apple-touch-icon.png"`), "the logo from the app's URL (src/app/node.ts passes it)");
  const { rows: [stored] } = await db.query("select address, address_key, code_hash, attempts, expires_at - created_at as life from email_codes where user_id = $1", [USERS.ana.id]);
  assert.equal(stored.address_key, "ana.new@example.com");
  assert.match(stored.code_hash, /^[0-9a-f]{64}$/);
  assert.ok(!stored.code_hash.includes(code));
  assert.equal(stored.life.minutes, 15);

  const wrong = await confirm("ana", other(code));
  assert.equal(wrong.status, 400);
  assert.deepEqual(wrong.body, { error: { code: "code_wrong", message: "That code isn't right." } });
  const confirmed = await confirm("ana", code);
  assert.equal(confirmed.status, 200);
  assert.deepEqual(confirmed.body, { id: USERS.ana.id, name: "Ana", avatarUrl: null, email: "Ana.New@Example.com", emailSource: "added", notifyOffline: true, notifyTips: true, notifyReferrals: true, notifyCreditsLow: false, preferredLocale: null, rewards: true, ops: false, sharedActivity: false, termsAgreed: false, termsChanged: false, communityCard: null, announcements: [], tier: "free", tierLimits: TIER_LIMITS.free, ownApps: { counted: 0, unused: 0, limit: null } });
  assert.deepEqual(emailIn((await call(cookies.ana, "GET", "/api/me")).body), { email: "Ana.New@Example.com", emailSource: "added" });
  const { rows: [user] } = await db.query("select email, contact_email, contact_email_verified_at from users where id = $1", [USERS.ana.id]);
  assert.equal(user.email, "ana@example.com");
  assert.equal(user.contact_email, "Ana.New@Example.com");
  assert.ok(user.contact_email_verified_at);
  // Used: nothing is pending any more.
  assert.equal((await confirm("ana", code)).body.error.code, "code_expired");
});

test("signing in again never changes an email they added (Discord's own still follows Discord)", async () => {
  USERS.ana.email = "ana.changed@example.com";
  cookies.ana = await signIn("ana");
  const { rows: [user] } = await db.query("select email, contact_email, username from users where id = $1", [USERS.ana.id]);
  assert.deepEqual(user, { email: "ana.changed@example.com", contact_email: "Ana.New@Example.com", username: "ana" });
  assert.deepEqual(emailIn((await call(cookies.ana, "GET", "/api/me")).body), { email: "Ana.New@Example.com", emailSource: "added" });
});

test("five wrong tries lock the code: even the right one is refused then", async () => {
  await askCode("bo", "bo@example.com");
  const code = codeSentTo("bo@example.com");
  for (let i = 1; i <= 4; i++) assert.equal((await confirm("bo", other(code))).body.error.code, "code_wrong", `try ${i}`);
  const fifth = await confirm("bo", other(code));
  assert.equal(fifth.status, 410);
  assert.deepEqual(fifth.body, { error: { code: "code_locked", message: "Too many wrong tries. Send a new code." } });
  assert.equal((await confirm("bo", code)).body.error.code, "code_locked");
  assert.equal((await db.query("select attempts from email_codes where user_id = $1", [USERS.bo.id])).rows[0].attempts, 5);
  assert.equal((await call(cookies.bo, "GET", "/api/me")).body.email, null);
});

test("a code expires after 15 minutes; with none pending, confirm says so too", async () => {
  await askCode("cy", "cy@example.com");
  const code = codeSentTo("cy@example.com");
  await db.query("update email_codes set expires_at = now() - interval '1 second' where user_id = $1", [USERS.cy.id]);
  const expired = await confirm("cy", code);
  assert.equal(expired.status, 410);
  assert.deepEqual(expired.body, { error: { code: "code_expired", message: "That code expired. Send a new code." } });
  assert.equal((await confirm("dee", "123456")).body.error.code, "code_expired");
});

test("one code a minute per address: 429 code_cooldown with Retry-After; another address isn't held", async () => {
  await askCode("cy", "cy.two@example.com");
  const again = await askCode("cy", "cy.two@example.com");
  assert.equal(again.status, 429);
  const wait = Number(again.headers.get("retry-after"));
  assert.ok(Number.isInteger(wait) && wait >= 1 && wait <= 60, String(wait));
  assert.deepEqual(again.body, { error: { code: "code_cooldown", message: `You can ask for another code in ${wait} s.`, retryAfter: wait } });
  // "Use a different email": only the hour's limits hold it.
  assert.equal((await askCode("cy", "cy.three@example.com")).status, 200);
  // A minute on, the first address again.
  await age("cy", 2);
  assert.equal((await askCode("cy", "cy.two@example.com")).status, 200);
});

test("an address counts as its mailbox for the limits: any case, any +tag; the code still goes to it as typed", () => {
  assert.equal(addressKeyOf("Pat+Work@Example.COM"), "pat@example.com");
  assert.equal(addressKeyOf("pat+a+b@example.com"), "pat@example.com");
  assert.equal(addressKeyOf("pat@example.com"), "pat@example.com");
  assert.equal(addressKeyOf("+tag@example.com"), "+tag@example.com");
});

test("3 codes an hour per mailbox, whoever asks and however it's written; 10 an hour per user; each 429 says when", async () => {
  const typed = { dee: "shared@example.com", eve: "Shared+eve@Example.com", fay: "shared+fay@example.com" };
  for (const [name, address] of Object.entries(typed)) {
    assert.equal((await askCode(name, address)).status, 200, name);
    assert.deepEqual(sent.at(-1)!.to, [address]);
    await age(name, 10);
  }
  const { rows } = await db.query("select address, address_key from email_codes where address_key = 'shared@example.com' order by id");
  assert.deepEqual(rows.map(row => row.address), Object.values(typed));
  const limited = await askCode("bo", "SHARED+bo@example.com");
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error.code, "code_limit");
  // Until the oldest of the three is an hour old: about 50 minutes.
  const wait = limited.body.error.retryAfter;
  assert.ok(wait > 2900 && wait <= 3000, String(wait));
  assert.equal(Number(limited.headers.get("retry-after")), wait);
  assert.equal(limited.body.error.message, `Too many codes asked for. Try again in ${Math.ceil(wait / 60)} min.`);
  // Older than an hour, they don't count.
  await db.query("update email_codes set created_at = now() - interval '61 minutes' where address_key = 'shared@example.com'");
  assert.equal((await askCode("bo", "shared@example.com")).status, 200);

  // Ten a day per mailbox, whoever asked: each hour's three were fine.
  await db.query(`insert into email_codes (user_id, address, address_key, code_hash, expires_at, created_at)
    select $1, 'daily+' || n || '@example.com', 'daily@example.com', 'x', now(), now() - make_interval(hours => 2 + n) from generate_series(1, 10) n`, [USERS.dee.id]);
  const daily = await askCode("gus", "Daily@example.com");
  assert.equal(daily.status, 429);
  assert.equal(daily.body.error.code, "code_limit");
  // Until the oldest (12 hours ago) is a day old.
  assert.ok(daily.body.error.retryAfter > 11.9 * 3600 && daily.body.error.retryAfter <= 12 * 3600, String(daily.body.error.retryAfter));
  assert.equal(daily.body.error.message, "Too many codes asked for. Try again in 12 h.");
  await db.query("delete from email_codes where address_key = 'daily@example.com'");

  // Ten for one user, each to a different address.
  await db.query(`insert into email_codes (user_id, address, address_key, code_hash, expires_at, created_at)
    select $1, 'a' || n || '@example.com', 'a' || n || '@example.com', 'x', now(), now() - interval '5 minutes' from generate_series(1, 10) n`, [USERS.eve.id]);
  const user = await askCode("eve", "eve.new@example.com");
  assert.equal(user.status, 429);
  assert.equal(user.body.error.code, "code_limit");
  assert.ok(user.body.error.retryAfter > 3200 && user.body.error.retryAfter <= 3300);
  await db.query("delete from email_codes where user_id = $1", [USERS.eve.id]);
});

test("a new code replaces the user's older one", async () => {
  await askCode("eve", "eve.a@example.com");
  const first = codeSentTo("eve.a@example.com");
  await age("eve", 2);
  await askCode("eve", "eve.b@example.com");
  const second = codeSentTo("eve.b@example.com");
  if (first !== second) assert.equal((await confirm("eve", first)).body.error.code, "code_wrong");
  assert.deepEqual(emailIn((await confirm("eve", second)).body), { email: "eve.b@example.com", emailSource: "added" });
  const { rows } = await db.query("select address, superseded_at is not null as superseded, used_at is not null as used from email_codes where user_id = $1 order by id", [USERS.eve.id]);
  assert.deepEqual(rows, [{ address: "eve.a@example.com", superseded: true, used: false }, { address: "eve.b@example.com", superseded: false, used: true }]);
});

test("a resend that fails leaves the code they have working", async () => {
  await askCode("gus", "gus@example.com");
  const first = codeSentTo("gus@example.com");
  await age("gus", 2);
  mail.failing = 1;
  assert.equal((await askCode("gus", "gus.other@example.com")).status, 502);
  const confirmed = await confirm("gus", first);
  assert.equal(confirmed.status, 200);
  assert.deepEqual(emailIn(confirmed.body), { email: "gus@example.com", emailSource: "added" });
});

/**
 * A ContactEmails whose sends wait until the test lets each go (or fails it), so sends can overlap: `waiting` has each
 * send that reached the mailer, with its code.
 */
const gated = () => {
  const waiting: Array<{ code: string; pass: () => void; fail: () => void }> = [];
  const mailer = {
    send: (message: OutgoingMail) => new Promise<void>((resolve, reject) => {
      waiting.push({ code: /(\d{6})$/.exec(message.subject)![1], pass: resolve, fail: () => reject(new Error("mailer said no")) });
    }),
  };
  const emails = new ContactEmails({ db, secret: "a-session-secret-of-at-least-32-characters", mailer, from: "camel-bots@mail.example.com" });
  /** Until `count` sends are waiting. */
  const reached = async (count: number) => {
    for (const end = Date.now() + 5_000; waiting.length < count;) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  return { waiting, emails, reached };
};
/** A user of their own (never signed in: codes need only the row), and an address of theirs. */
let made = 0;
const newUser = async () => {
  const n = made++;
  const id = `4000000000000000${String(n).padStart(2, "0")}`;
  await db.query("insert into users (id, name) values ($1, 'Hal')", [id]);
  return { id, address: (tag: string) => `hal${n}.${tag}@example.com` };
};
/** The error code a call is refused with, or "ok". */
const outcome = (call: Promise<unknown>) => call.then(() => "ok", (error: ApiError) => error.code);
const codesOf = async (user: string) => (await db.query(
  "select address, sent_at is not null as sent, superseded_at is not null as superseded, used_at is not null as used from email_codes where user_id = $1 order by id", [user])).rows;
const contactEmailOf = async (user: string) => (await db.query("select contact_email from users where id = $1", [user])).rows[0].contact_email;

test("sends that overlap: the newer code wins, whichever email goes first; the older one is replaced", async () => {
  for (const order of ["older first", "newer first"]) {
    const { waiting, emails, reached } = gated();
    const user = await newUser();
    const older = emails.sendCode(user.id, user.address("a"));
    await reached(1);
    const newer = emails.sendCode(user.id, user.address("b"));
    await reached(2);
    const [a, b] = waiting;
    if (order === "older first") { a.pass(); await older; b.pass(); await newer; }
    else { b.pass(); await newer; a.pass(); await older; }
    // Both were sent (200), and the newer code is the live one.
    if (a.code !== b.code) assert.equal(await outcome(emails.confirm(user.id, a.code)), "code_wrong", order);
    assert.equal(await outcome(emails.confirm(user.id, b.code)), "ok", order);
    assert.equal(await contactEmailOf(user.id), user.address("b"));
    assert.deepEqual(await codesOf(user.id), [
      { address: user.address("a"), sent: true, superseded: true, used: false },
      { address: user.address("b"), sent: true, superseded: false, used: true },
    ], order);
  }
});

test("sends that overlap, one failing: the other's code works, and the code from before is replaced", async () => {
  for (const failing of ["older", "newer"]) {
    const { waiting, emails, reached } = gated();
    const user = await newUser();
    const before = emails.sendCode(user.id, user.address("before"));
    await reached(1);
    waiting[0].pass();
    await before;
    const older = emails.sendCode(user.id, user.address("a"));
    await reached(2);
    const newer = emails.sendCode(user.id, user.address("b"));
    await reached(3);
    const [, a, b] = waiting;
    // The newer one's email goes (or fails) first.
    if (failing === "older") { b.pass(); await newer; a.fail(); assert.equal(await outcome(older), "email_send_failed"); }
    else { b.fail(); assert.equal(await outcome(newer), "email_send_failed"); a.pass(); await older; }
    const kept = failing === "older" ? { tag: "b", code: b.code } : { tag: "a", code: a.code };
    assert.equal(await outcome(emails.confirm(user.id, kept.code)), "ok", failing);
    assert.equal(await contactEmailOf(user.id), user.address(kept.tag));
    // The one that failed isn't kept.
    assert.deepEqual(await codesOf(user.id), [
      { address: user.address("before"), sent: true, superseded: true, used: false },
      { address: user.address(kept.tag), sent: true, superseded: false, used: true },
    ], failing);
  }
});

test("a code still being sent can't be confirmed: until it goes, the one before it is the live one", async () => {
  const { waiting, emails, reached } = gated();
  const user = await newUser();
  const first = emails.sendCode(user.id, user.address("a"));
  await reached(1);
  // Its email hasn't gone: no code is pending, and the try counts against none.
  assert.equal(await outcome(emails.confirm(user.id, waiting[0].code)), "code_expired");
  assert.deepEqual(await codesOf(user.id), [{ address: user.address("a"), sent: false, superseded: false, used: false }]);
  waiting[0].pass();
  await first;
  // A new code under way: the sent one still answers (a wrong try is its), never the one being sent.
  const second = emails.sendCode(user.id, user.address("b"));
  await reached(2);
  if (waiting[1].code !== waiting[0].code) assert.equal(await outcome(emails.confirm(user.id, waiting[1].code)), "code_wrong");
  const { rows } = await db.query("select address, attempts from email_codes where user_id = $1 order by id", [user.id]);
  assert.deepEqual(rows.at(-1), { address: user.address("b"), attempts: 0 });
  waiting[1].pass();
  await second;
  assert.equal(await outcome(emails.confirm(user.id, waiting[1].code)), "ok");
  assert.equal(await contactEmailOf(user.id), user.address("b"));
});

test("a send that fails: 502, and the code isn't kept, so it holds up nothing", async () => {
  mail.failing = 1;
  const failed = await askCode("fay", "fay@example.com");
  assert.equal(failed.status, 502);
  assert.deepEqual(failed.body, { error: { code: "email_send_failed", message: "We couldn't send the code. Try again in a moment." } });
  assert.equal((await db.query("select count(*)::int as n from email_codes where user_id = $1 and address_key = 'fay@example.com'", [USERS.fay.id])).rows[0].n, 0);
  assert.equal((await askCode("fay", "fay@example.com")).status, 200);
});

test("signed out, cross-site, and bad input are refused; without a mailer, 503", async () => {
  assert.equal((await call(null, "POST", "/api/me/email/code", { address: "x@example.com" })).body.error.code, "unauthenticated");
  assert.equal((await call(null, "POST", "/api/me/email/confirm", { code: "123456" })).status, 401);
  const noHeader = await call(cookies.dee, "POST", "/api/me/email/code", { address: "x@example.com" }, { origin: publicUrl });
  assert.equal(noHeader.status, 403);
  assert.equal(noHeader.body.error.code, "csrf");
  assert.equal((await call(cookies.dee, "POST", "/api/me/email/confirm", { code: "123456" }, { "x-requested-with": "fetch", origin: "https://evil.example" })).body.error.code, "csrf");
  assert.deepEqual((await askCode("dee", "not an email")).body, { error: { code: "invalid_request", message: "address: Enter a valid email address" } });
  assert.deepEqual((await askCode("dee", `${"x".repeat(250)}@example.com`)).body.error.code, "invalid_request");
  assert.deepEqual((await confirm("dee", "12345")).body, { error: { code: "invalid_request", message: "code: The code is 6 digits" } });
  // Nothing refused was kept (Dee's one code is the shared address's, from before).
  assert.equal((await db.query("select count(*)::int as n from email_codes where user_id = $1 and address_key <> 'shared@example.com'", [USERS.dee.id])).rows[0].n, 0);

  const noMailer = new ContactEmails({ db, secret: "a-session-secret-of-at-least-32-characters" });
  await assert.rejects(noMailer.sendCode(USERS.dee.id, "x@example.com"), (error: unknown) => error instanceof ApiError && error.status === 503 && error.code === "email_unavailable");
});

test("offline notices go to the email they added", async () => {
  // Ana's own app, down 11 minutes.
  const app = "600000000000000001", bot = "b0000000000000001";
  await db.query("insert into discord_bots (bot, name, manifest) values ($1, 'toad', '{}')", [bot]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, USERS.ana.id]);
  await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status, gateway_state, gateway_since, updated_at)
    values ($1, $2, '1', 'Toad', 'ab', 'sealed', 'needs_token', 'offline', now() - interval '11 minutes', now() - interval '11 minutes')`, [app, USERS.ana.id]);
  await db.query("update discord_bots set app = $1 where bot = $2", [app, bot]);
  sent.length = 0;
  await node.ownerNotices!.run();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ["Ana.New@Example.com"]);
  assert.match(sent[0].subject, /@toad is offline/);
  // And the dry run names it (masked).
  const planned = (await node.ownerNotices!.plan()).notices.find(notice => notice.user.id === USERS.ana.id);
  assert.equal(planned?.email.address, "A******@Example.com");
});
