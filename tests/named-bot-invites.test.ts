// The migration and Sharing against embedded Postgres. HTTP, sign-in and concurrent joins are in shared-bots.test.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import type { Db } from "../src/db.ts";
import { Sharing } from "../src/api/sharing.ts";
import { BotInvitation } from "../src/api/schemas.ts";

const migration = readFileSync(new URL("../migrations/202611091738_named_bot_invites.sql", import.meta.url), "utf8");
const tokenOf = (url: string) => new URL(url).pathname.slice("/join/".length);
async function fixture(t: TestContext, legacy = false) {
  const pg = new PGlite();
  // A view that fails leaves the rest of its Promise.all queued, and PGlite's close() then waits behind them forever:
  // one failing test hung the whole file. Let the queued queries finish first.
  const inFlight = new Set<Promise<unknown>>();
  t.after(async () => {
    while (inFlight.size) await Promise.allSettled([...inFlight]);
    await pg.close();
  });
  await pg.exec(`create table users (id text primary key, name text, username text, avatar_url text);
    create table app_bots (bot text primary key, owner text not null references users(id), avatar_emoji text, avatar_color text, picture_hash text);
    create table discord_bots (bot text primary key references app_bots(bot), name text);
    create table bot_feeds (bot text, others boolean);
    create table twitch_follows (bot text, others boolean);
    create table bot_webhooks (bot text);
    create table nodes (node text, expires_at timestamptz);
    create table voice_calls (bot text, state text, session text, node text, updated_at timestamptz default now());
    create table bot_agents (bot text, name text, key text, agent_id text);
    create table credit_rewards (bot text, kind text);
    create table bot_ai_spend (bot text, day date, usd numeric);
    create table bot_releases (bot text primary key, version integer);
    create table bot_profiles (bot text);
    insert into users (id, name, username) values ('owner', 'Owner', 'rowan'), ('friend', 'Friend', 'Leo_Builds'), ('wrong', 'Wrong', 'kai_plays'), ('missing', 'Missing', null);
    insert into app_bots values ('mochi', 'owner', '🎲');
    insert into discord_bots values ('mochi', 'mochi');`);
  await pg.exec(readFileSync(new URL("../migrations/202611082035_shared_bots.sql", import.meta.url), "utf8"));
  const oldToken = randomBytes(32).toString("base64url");
  if (legacy) {
    await pg.exec("insert into bot_shares (bot) values ('mochi')");
    await pg.query(`insert into bot_invites (id, bot, token_hash, created_by, expires_at)
      values ('old', 'mochi', $1, 'owner', now() + interval '7 days')`, [createHash("sha256").update(oldToken).digest("hex")]);
  }
  await pg.exec(migration);
  await pg.exec(readFileSync(new URL("../migrations/202611091807_bot_changes.sql", import.meta.url), "utf8"));
  await pg.exec(readFileSync(new URL("../migrations/202611171744_bans.sql", import.meta.url), "utf8"));
  await pg.exec(readFileSync(new URL("../migrations/006_discord_apps.sql", import.meta.url), "utf8"));
  await pg.exec(readFileSync(new URL("../migrations/135_made_with_off.sql", import.meta.url), "utf8"));
  await pg.exec("alter table made_with_owners add column if not exists tier text;");
  await pg.exec(readFileSync(new URL("../migrations/140_bot_secrets.sql", import.meta.url), "utf8"));
  await pg.exec(readFileSync(new URL("../migrations/122_bot_installs.sql", import.meta.url), "utf8"));
  await pg.exec(readFileSync(new URL("../migrations/202611282219_bot_transfers.sql", import.meta.url), "utf8"));
  // A pending transfer's summary counts the credits charged in the last 7 days from the credit ledger.
  await pg.exec(readFileSync(new URL("../migrations/202611211800_local_end_user_credits.sql", import.meta.url), "utf8"));
  let inTransaction = false;
  const query = async (sql: string, params?: unknown[]) => {
    const running = params ? pg.query(sql, params) : pg.exec(sql).then(results => results.at(-1)!);
    inFlight.add(running);
    const result = await running.finally(() => inFlight.delete(running));
    if (sql === "begin") inTransaction = true;
    if (sql === "commit" || sql === "rollback") inTransaction = false;
    return { rows: result.rows, rowCount: result.rows.length || result.affectedRows };
  };
  const db = { query, connect: async () => ({ query, release() {} }) } as unknown as Db;
  let shared = 0;
  const sharing = new Sharing({ db, publicUrl: "https://bots.example", hooks: { shared: async (bot, owner) => {
    assert.equal(inTransaction, false);
    assert.deepEqual([bot, owner], ["mochi", "owner"]);
    shared++;
  } } });
  return { pg, db, sharing, oldToken, shared: () => shared };
}

test("migration revokes old links, moves the foreign key and keeps one pending invite per username", async t => {
  const { pg, sharing, oldToken } = await fixture(t, true);
  const old = (await pg.query<{ revoked_at: Date; for_username: null }>("select revoked_at, for_username from bot_invites where id = 'old'")).rows[0];
  assert.ok(old.revoked_at);
  assert.equal(old.for_username, null);
  assert.deepEqual(await sharing.invitation(oldToken, "friend"), { status: "ended" });
  await assert.rejects(sharing.join("friend", oldToken), { status: 404, code: "not_found" });
  await pg.exec("delete from bot_shares where bot = 'mochi'");
  assert.equal((await pg.query("select * from bot_invites where id = 'old'")).rows.length, 1);
  const made = await sharing.invite("owner", "mochi", { username: "leo_builds" });
  await assert.rejects(pg.query(`insert into bot_invites (id, bot, token_hash, created_by, for_username, expires_at)
    select 'duplicate', bot, 'different-hash', created_by, for_username, expires_at from bot_invites where id = $1`, [made.invite.id]), { code: "23505" });
  await sharing.join("friend", tokenOf(made.url));
  await pg.exec("delete from users where id = 'friend'");
  const used = (await pg.query<{ used_by: null; used_at: Date }>("select used_by, used_at from bot_invites where id = $1", [made.invite.id])).rows[0];
  assert.equal(used.used_by, null);
  assert.ok(used.used_at);
  await pg.exec("delete from discord_bots; delete from app_bots where bot = 'mochi'");
  assert.equal((await pg.query("select * from bot_invites")).rows.length, 0);
});

test("named joins share once after commit, reveal no details to the wrong account and cannot be reused after leaving", async t => {
  const { db, sharing, shared } = await fixture(t);
  const made = await sharing.invite("owner", "mochi", { username: " @LEO_BUILDS " });
  const token = tokenOf(made.url);
  assert.equal(made.invite.username, "leo_builds");
  assert.equal(shared(), 0);
  const before = await sharing.view("owner", "mochi");
  assert.deepEqual([before.shared, before.invites], [false, [made.invite]]);
  assert.deepEqual(await sharing.invitation(token, "wrong"), { status: "not_for_you", you: "kai_plays" });
  assert.deepEqual(await sharing.invitation(token, "missing"), { status: "not_for_you", you: null });
  await assert.rejects(sharing.join("wrong", token), { status: 403, code: "not_for_you", message: "This invite is for a different Discord account. You're signed in as @kai_plays." });
  await assert.rejects(sharing.join("missing", token), { status: 403, code: "not_for_you", message: "We couldn't check your Discord account. Sign out and back in, then open this link again." });
  assert.equal((await sharing.join("owner", token)).shared, false);
  assert.equal((await sharing.invitation(token, "owner")).status, "yours");
  const preview = BotInvitation.parse(await sharing.invitation(token, "friend"));
  assert.equal(preview.status, "ok");
  const joined = await sharing.join("friend", token);
  assert.equal(joined.shared, true);
  assert.deepEqual(joined.invites, []);
  assert.equal(joined.collaborators[0].username, "Leo_Builds");
  assert.equal(shared(), 1);
  await sharing.join("friend", token);
  await sharing.join("owner", token);
  assert.equal(shared(), 1);
  assert.equal((await sharing.invitation(token, "friend")).status, "joined");
  assert.deepEqual(await sharing.invitation(token, "owner"), { status: "used" });
  assert.deepEqual(await sharing.invitation(token, "wrong"), { status: "not_for_you", you: "kai_plays" });
  const row = (await db.query("select used_by, used_at, joined from bot_invites where id = $1", [made.invite.id])).rows[0];
  assert.equal(row.used_by, "friend");
  assert.ok(row.used_at);
  assert.equal(row.joined, 1);
  await assert.rejects(sharing.cancelInvite("owner", "mochi", made.invite.id), { status: 404 });
  await sharing.remove("friend", "mochi", "friend");
  await assert.rejects(sharing.join("friend", token), { status: 410, code: "invite_used" });
  assert.deepEqual(await sharing.invitation(token, "friend"), { status: "used" });
});

test("validation, replacement, cancellation, expiry and unsharing preserve the other named invites", async t => {
  const { db, sharing } = await fixture(t);
  for (const username of ["x", "a..b", "@@foo", "has spaces", "a".repeat(33)]) {
    await assert.rejects(sharing.invite("owner", "mochi", { username }), { status: 400, code: "invalid_username" });
  }
  await assert.rejects(sharing.invite("owner", "mochi", { username: " @ROWAN " }), { status: 400, code: "invalid_username", message: "That's your username. Type theirs." });
  const first = await sharing.invite("owner", "mochi", { username: "leo_builds" });
  const second = await sharing.invite("owner", "mochi", { username: "kai_plays" });
  const replacement = await sharing.invite("owner", "mochi", { username: "@LEO_BUILDS", days: 1 });
  assert.deepEqual((await sharing.view("owner", "mochi")).invites.map(invite => invite.id), [second.invite.id, replacement.invite.id]);
  assert.deepEqual(await sharing.invitation(tokenOf(first.url), "friend"), { status: "ended" });
  assert.deepEqual(await sharing.invitation(tokenOf(first.url), "owner"), { status: "ended" });
  await sharing.cancelInvite("owner", "mochi", second.invite.id);
  await assert.rejects(sharing.cancelInvite("owner", "mochi", second.invite.id), { status: 404, message: "No such invite" });
  assert.equal((await sharing.view("owner", "mochi")).invites.length, 1);
  await sharing.join("friend", tokenOf(replacement.url));
  await assert.rejects(sharing.invite("owner", "mochi", { username: "leo_builds" }), { status: 409, code: "already_editor", message: "@leo_builds is already an editor." });
  await assert.rejects(sharing.invite("friend", "mochi", { username: "kai_plays" }), { status: 403, code: "owner_only", message: "Only the bot's owner can add editors" });
  await assert.rejects(sharing.cancelInvite("friend", "mochi", second.invite.id), { status: 403, code: "owner_only", message: "Only the bot's owner can cancel invites" });
  const expired = await sharing.invite("owner", "mochi", { username: "kai_plays" });
  await db.query("update bot_invites set expires_at = now() - interval '1 second' where id = $1", [expired.invite.id]);
  assert.deepEqual(await sharing.invitation(tokenOf(expired.url), "wrong"), { status: "ended" });
  await assert.rejects(sharing.join("wrong", tokenOf(expired.url)), { status: 404 });
  assert.equal((await sharing.invitation(tokenOf(expired.url), "owner")).status, "ended");
  assert.equal((await sharing.invitation(tokenOf(expired.url), "friend")).status, "joined");
  const pending = await sharing.invite("owner", "mochi", { username: "kai_plays" });
  assert.deepEqual((await sharing.unshare("owner", "mochi")).invites, []);
  assert.deepEqual(await sharing.invitation(tokenOf(pending.url), "wrong"), { status: "ended" });
  const beforeSharing = await sharing.invite("owner", "mochi", { username: "kai_plays" });
  await sharing.unshare("owner", "mochi");
  await assert.rejects(sharing.join("wrong", tokenOf(beforeSharing.url)), { status: 404 });
  assert.deepEqual((await db.query("select kind, detail from bot_changes where kind = 'invite_cancelled' and detail->>'invite' = $1", [beforeSharing.invite.id])).rows,
    [{ kind: "invite_cancelled", detail: { invite: beforeSharing.invite.id } }]);
  for (const token of ["malformed", "x".repeat(43)]) {
    assert.deepEqual(await sharing.invitation(token, "wrong"), { status: "ended" });
    await assert.rejects(sharing.join("wrong", token), { status: 404 });
  }
});

test("reconcile retires legacy empty shares through unshare once, after commit, with an audit row", async t => {
  const { db, sharing } = await fixture(t, true);
  const hooks: string[] = [];
  sharing.hooks.unshared = async (bot, owner, removed) => {
    assert.deepEqual([owner, removed], ["owner", []]);
    assert.equal((await db.query("select 1 from bot_shares where bot = $1", [bot])).rowCount, 0);
    hooks.push(bot);
  };
  const logs = t.mock.method(console, "log", () => {});
  await sharing.reconcile();
  await sharing.reconcile();
  assert.deepEqual(hooks, ["mochi"]);
  assert.equal((await sharing.view("owner", "mochi")).shared, false);
  assert.deepEqual((await db.query("select person, kind, detail from bot_changes where kind = 'unshared'")).rows,
    [{ person: "owner", kind: "unshared", detail: { editors: 0, why: "no_editors" } }]);
  assert.deepEqual(logs.mock.calls.map(call => JSON.parse(String(call.arguments[0]))),
    [{ type: "bot_unshared", bot: "mochi", owner: "owner", collaborators: 0, why: "no_editors" }]);
});

test("reconcile preserves an editor who joined after its scan and leaves active shares alone", async t => {
  const { db, sharing } = await fixture(t, true);
  const invite = await sharing.invite("owner", "mochi", { username: "leo_builds" });
  const unshare = sharing.unshare.bind(sharing);
  const calls = t.mock.method(sharing, "unshare", async (owner: string, bot: string, why?: "no_editors") => {
    await sharing.join("friend", tokenOf(invite.url));
    return unshare(owner, bot, why);
  });
  await sharing.reconcile();
  assert.equal(calls.mock.callCount(), 1);
  assert.equal((await sharing.view("owner", "mochi")).shared, true);
  await sharing.reconcile();
  assert.equal(calls.mock.callCount(), 1);
  assert.equal((await db.query("select 1 from bot_changes where kind = 'unshared'")).rowCount, 0);
});

test("reconcile logs a failed unshare and continues with the other empty shares", async t => {
  const { db, sharing } = await fixture(t, true);
  await db.query("insert into app_bots (bot, owner) values ('other', 'owner')");
  await db.query("insert into bot_shares (bot) values ('other')");
  const unshare = sharing.unshare.bind(sharing);
  t.mock.method(sharing, "unshare", async (owner: string, bot: string, why?: "no_editors") => {
    if (bot === "mochi") throw new Error("injected unshare failure");
    return unshare(owner, bot, why);
  });
  const logs = t.mock.method(console, "error", () => {});
  await sharing.reconcile();
  assert.deepEqual((await db.query("select bot from bot_shares")).rows, [{ bot: "mochi" }]);
  assert.deepEqual(logs.mock.calls.map(call => JSON.parse(String(call.arguments[0]))),
    [{ type: "bot_unshare_reconcile_failed", bot: "mochi", error: "injected unshare failure" }]);
});

test("the last editor leaving unshares the bot after commit; pending invites stay, and the next join shares it again", async t => {
  const { db } = await fixture(t);
  const calls: string[] = [];
  const sharing = new Sharing({ db, publicUrl: "https://bots.example", hooks: {
    shared: async bot => { calls.push(`shared:${bot}`); },
    unshared: async (bot, owner, removed) => { calls.push(`unshared:${bot}:${owner}:${removed.length}`); },
    removed: async (bot, person) => { calls.push(`removed:${bot}:${person}`); },
  } });
  await db.query("insert into users (id, name, username) values ('other', 'Other', 'sam_rolls')");
  const leo = await sharing.invite("owner", "mochi", { username: "leo_builds" });
  const sam = await sharing.invite("owner", "mochi", { username: "sam_rolls" });
  await sharing.join("friend", tokenOf(leo.url));
  await sharing.join("other", tokenOf(sam.url));
  await sharing.remove("owner", "mochi", "friend");
  assert.equal((await sharing.view("owner", "mochi")).shared, true);
  await sharing.remove("other", "mochi", "other");
  const after = await sharing.view("owner", "mochi");
  assert.deepEqual([after.shared, after.collaborators], [false, []]);
  assert.deepEqual(calls, ["shared:mochi", "removed:mochi:friend", "removed:mochi:other", "unshared:mochi:owner:0"]);
  const kai = await sharing.invite("owner", "mochi", { username: "kai_plays" });
  assert.equal((await sharing.view("owner", "mochi")).invites.length, 1);
  assert.equal((await sharing.join("wrong", tokenOf(kai.url))).shared, true);
  assert.equal(calls.at(-1), "shared:mochi");
});
