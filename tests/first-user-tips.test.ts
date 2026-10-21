// The first real users' tips' guarantees (src/ops/first-user-notices.ts, src/api/first-users.ts; docs/operations/
// owner-notices.md, "Its tips"), on Postgres with Discord and the mailer faked: Stop these always turns tips off; an
// email only when Discord refused the DM; a follow-up moved two days at most; at most 5 idea calls a round; two rounds
// at once send each tip once; OWNER_TIPS=off sends none, and the problem notices go on; the win-back goes only when
// MCP_WIN_BACK=on, once, to people whose consent-page bot is built and who never came back.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { DiscordRest, type RawInteraction } from "../src/discord/index.ts";
import { FirstUsers, type HelloDraft } from "../src/api/first-users.ts";
import type { OutgoingMail } from "../src/api/mail.ts";
import { FIRST_USER_LIMITS, FirstUserNotices, type FirstUserNoticesOptions, type IdeaBot } from "../src/ops/first-user-notices.ts";
import { OwnerNotices, ownerNoticesFromEnv } from "../src/ops/owner-notices.ts";
import { FakeRest, until } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000002";
const GENERAL = "200000000000000002";
const publicUrl = "https://bots.example";
const HOUR = 3_600_000;

/** Postgres and a fake Discord: a DM to someone in `refuse` answers 50278 (no mutual server), in `fail` a 400. */
async function setup() {
  const discord = await new FakeRest().start();
  after(() => discord.stop());
  const { pool } = await testDatabase();
  const db = pool();
  const refuse = new Set<string>(), fail = new Set<string>();
  discord.handler = req => {
    if (req.method === "POST" && req.path === "/users/@me/channels") return { body: { id: `9${req.body.recipient_id}` } };
    const dm = /^\/channels\/9(\d+)\/messages$/.exec(req.path)?.[1];
    if (req.method === "POST" && dm && refuse.has(dm)) return { status: 403, body: { code: 50278, message: "Cannot send messages to this user due to having no mutual guilds" } };
    if (req.method === "POST" && dm && fail.has(dm)) return { status: 400, body: { code: 50035, message: "Invalid Form Body" } };
    return undefined;
  };
  const rest = new DiscordRest({ token: "bot-token", baseUrl: discord.url });
  const mail: OutgoingMail[] = [];
  let ideaCalls = 0;
  const draft = async (_owner: string, bot: string): Promise<HelloDraft> => ({
    bot: { id: bot, name: bot }, appName: null, text: `Hi, I'm ${bot}.`, guild: { id: GUILD, name: "Dice Goblins" }, channel: { id: GENERAL, name: "general" },
  });
  /** A node's tips: two of them share the database as two nodes would. */
  const tips = (options: Partial<FirstUserNoticesOptions> = {}) => new FirstUserNotices({
    db, rest, publicUrl, hellos: { draft } as never, mail: { mailer: { async send(message) { mail.push(message); } }, from: "camel-bots@mail.example.com" },
    idea: async (_bot: IdeaBot) => { ideaCalls++; return "custom welcome messages"; },
    recordSent: async () => {},
    ...options,
  });
  let users = 0;
  /** An owner (with an email address). */
  const owner = async () => {
    const id = `3000000000000001${String(++users).padStart(2, "0")}`;
    await db.query("insert into users (id, name, email) values ($1, $2, $3)", [id, `owner${users}`, `owner${users}@example.com`]);
    return id;
  };
  let bots = 0;
  /** A bot of `user`'s live since `liveAt`, in the test arm, its go-live row as `go` says. */
  const bot = async (user: string, liveAt: Date, go: Record<string, unknown> = {}) => {
    const id = `b0000000000000${String(++bots).padStart(3, "0")}`;
    await db.query("insert into discord_bots (bot, name, manifest) values ($1, $1, '{}')", [id]);
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [id, user]);
    await db.query("insert into first_users_owners (user_id, arm, bot) values ($1, 'test', $2) on conflict do nothing", [user, id]);
    await db.query(`insert into bot_go_lives (bot, owner, guild, channel, live_at, arm, notices, first_other_at, first_user_due_at, follow_up_due_at)
      values ($1, $2, $3, $4, $5, 'test', true, $6, $7, $8)`, [id, user, GUILD, GENERAL, liveAt, go.firstOtherAt ?? null, go.firstUserDueAt ?? null, go.followUpDueAt ?? null]);
    return id;
  };
  /** A bot whose first user besides its owner came a minute before `now`: its notice is due. */
  const firstUsed = (user: string, now: Date) => bot(user, new Date(now.getTime() - 2 * HOUR), { firstOtherAt: new Date(now.getTime() - 60_000), firstUserDueAt: new Date(now.getTime() - 60_000) });
  const rows = async (id: string) => (await db.query("select kind, via, result, answer from first_user_notices where bot = $1 order by kind, via", [id])).rows;
  const dmsTo = (user: string) => discord.requests.filter(req => req.method === "POST" && req.path === `/channels/9${user}/messages`);
  return { discord, db, rest, refuse, fail, mail, tips, owner, bot, firstUsed, rows, dmsTo, ideaCalls: () => ideaCalls };
}

test("Stop these always turns the tips off, on a card answered already with another button too", async () => {
  const { discord, db, rest, owner, bot } = await setup();
  const hellos = new FirstUsers({ db, publicUrl, rest, applicationId: APP, post: async () => ({ refused: [] }) });
  const user = await owner();
  const id = await bot(user, new Date(Date.now() - 4 * 24 * HOUR));
  // Its follow-up was answered Not now; the same card's Stop these is clicked later (a stale card, another device).
  await db.query("insert into first_user_notices (bot, user_id, kind, via, result, answer, answered_at) values ($1, $2, 'follow_up', 'dm', 'sent', 'dismissed', now())", [id, user]);
  const response = hellos.component({
    id: "800000000000000001", application_id: APP, type: 3, token: "t-stop", channel_id: `9${user}`, user: { id: user, username: "owner" },
    message: { id: "1", content: "card" }, data: { custom_id: `fu:s:f:${id}`, component_type: 2 },
  } as unknown as RawInteraction);
  assert.equal(((await response.json()) as { type: number }).type, 6);
  const settled = () => discord.requests.find(req => req.method === "PATCH" && req.path === `/webhooks/${APP}/t-stop/messages/@original`)?.body;
  await until(() => !!settled());
  assert.equal(settled().content, "card\n-# You won't get these tips anymore. To turn them back on, open camel bots and click your avatar.");
  assert.equal((await db.query("select notify_tips from users where id = $1", [user])).rows[0].notify_tips, false);
  // The tip's answer stays the first one.
  assert.equal((await db.query("select answer from first_user_notices where bot = $1", [id])).rows[0].answer, "dismissed");
});

test("an email only when Discord refused the DM: one that failed otherwise (it may have gone) gets none", async () => {
  const { refuse, fail, mail, tips, owner, firstUsed, rows } = await setup();
  const now = new Date();
  const refused = await owner(), failed = await owner();
  refuse.add(refused);
  fail.add(failed);
  const a = await firstUsed(refused, now), b = await firstUsed(failed, now);
  await tips().deliverFirstUsers(now);
  assert.deepEqual(await rows(a), [{ kind: "first_user", via: "dm", result: "unreachable", answer: null }, { kind: "first_user", via: "email", result: "sent", answer: null }]);
  assert.deepEqual(await rows(b), [{ kind: "first_user", via: "dm", result: "failed", answer: null }]);
  assert.deepEqual(mail.map(message => message.to), [[`owner1@example.com`]]);
});

test("a follow-up its owner's daily tip keeps off moves a day twice at most, then it's capped (a go-live on the hour too)", async () => {
  const { db, tips, owner, bot, rows, dmsTo } = await setup();
  const user = await owner();
  // Exactly on the hour, its follow-up exactly three days later; the owner's day always has a tip already (the hello's
  // DM card, kept in the future here).
  const liveAt = new Date(Math.floor(Date.now() / HOUR) * HOUR - 4 * 24 * HOUR);
  const due = new Date(liveAt.getTime() + FIRST_USER_LIMITS.followUpDays * 24 * HOUR);
  const id = await bot(user, liveAt, { followUpDueAt: due });
  await db.query("update first_users_owners set hello_dm_at = now() + interval '30 days' where user_id = $1", [user]);
  const node = tips();
  const dueAt = async () => ((await db.query("select follow_up_due_at from bot_go_lives where bot = $1", [id])).rows[0].follow_up_due_at as Date).getTime();
  await node.deliverFollowUps(due);
  assert.equal(await dueAt(), due.getTime() + 24 * HOUR);
  await node.deliverFollowUps(new Date(due.getTime() + 24 * HOUR));
  assert.equal(await dueAt(), due.getTime() + 48 * HOUR);
  assert.deepEqual(await rows(id), []);
  // A third time: capped, not moved again.
  await node.deliverFollowUps(new Date(due.getTime() + 48 * HOUR));
  assert.equal(await dueAt(), due.getTime() + 48 * HOUR);
  assert.deepEqual(await rows(id), [{ kind: "follow_up", via: "dm", result: "capped", answer: null }]);
  assert.equal(dmsTo(user).length, 0);
});

test("at most 5 idea calls a round: the rest wait for the next round", async () => {
  const { tips, owner, firstUsed, rows, ideaCalls } = await setup();
  const now = new Date();
  const ids: string[] = [];
  for (let n = 0; n < 7; n++) ids.push(await firstUsed(await owner(), now));
  const node = tips();
  assert.equal(await node.deliverFirstUsers(now), FIRST_USER_LIMITS.ideasPerRound);
  assert.equal(ideaCalls(), 5);
  const told = async () => (await Promise.all(ids.map(rows))).filter(found => found.length).length;
  assert.equal(await told(), 5);
  assert.equal(await node.deliverFirstUsers(now), 2);
  assert.equal(ideaCalls(), 7);
  assert.equal(await told(), 7);
});

test("two rounds at once (two nodes) send each tip once", async () => {
  const { tips, owner, bot, firstUsed, rows, dmsTo } = await setup();
  const now = new Date();
  const users = [await owner(), await owner(), await owner()];
  const first = await Promise.all(users.map(user => firstUsed(user, now)));
  // And a follow-up, its owner's only tip today.
  const another = await owner();
  const follow = await bot(another, new Date(now.getTime() - 3.5 * 24 * HOUR), { followUpDueAt: new Date(now.getTime() - HOUR) });
  const [a, b] = [tips(), tips()];
  const sent = await Promise.all([a.deliver(now), b.deliver(now), a.deliver(now), b.deliver(now)]);
  assert.equal(sent.reduce((sum, count) => sum + count, 0), 4);
  for (const user of [...users, another]) assert.equal(dmsTo(user).length, 1, user);
  for (const id of first) assert.deepEqual(await rows(id), [{ kind: "first_user", via: "dm", result: "sent", answer: null }]);
  assert.deepEqual(await rows(follow), [{ kind: "follow_up", via: "dm", result: "sent", answer: null }]);
});

test("OWNER_TIPS=off sends no tips, and the problem notices' round goes on", async () => {
  assert.deepEqual(ownerNoticesFromEnv({}), { send: true, tips: true, winBack: false });
  assert.deepEqual(ownerNoticesFromEnv({ OWNER_TIPS: "off" }), { send: true, tips: false, winBack: false });
  assert.deepEqual(ownerNoticesFromEnv({ OWNER_NOTICES: "off" }), { send: false, tips: true, winBack: false });
  assert.deepEqual(ownerNoticesFromEnv({ MCP_WIN_BACK: "on" }), { send: true, tips: true, winBack: true });
  const { db } = await setup();
  let delivered = 0;
  const fake = { deliver: async () => { delivered++; return 0; }, plan: async () => [] } as never;
  const ownership = { holds: () => true, acquire: async () => ({ claim: {} }) } as never;
  const off = new OwnerNotices({ db, ownership, rest: undefined as never, publicUrl, send: true, tips: fake, sendTips: false });
  assert.deepEqual(await off.run(), { down: 0, opened: 0, resolved: 0, sent: 0 });
  assert.equal(delivered, 0);
  assert.equal((await off.plan()).sendingTips, false);
  const on = new OwnerNotices({ db, ownership, rest: undefined as never, publicUrl, send: true, tips: fake, sendTips: true });
  await on.run();
  assert.equal(delivered, 1);
  assert.equal((await on.plan()).sendingTips, true);
});

test("the win-back: off unless MCP_WIN_BACK=on; then once, to whoever's consent-page bot is built and who never came back", async () => {
  const { db, tips, owner, bot, rows, dmsTo } = await setup();
  const now = new Date();
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  /** A first bot started on the consent page `minutes` ago, built (saved code) unless `built` is false. */
  const started = async (minutes: number, { built = true, claimed = false } = {}) => {
    const user = await owner();
    const id = await bot(user, ago(minutes));
    if (built) await db.query("update app_bots set saved_snapshot = 'snap' where bot = $1", [id]);
    await db.query("insert into mcp_first_builds (owner, bot, request_id, started_at, claimed_at) values ($1, $2, 'mcp_1', $3, $4)", [user, id, ago(minutes), claimed ? ago(minutes - 1) : null]);
    return { user, id };
  };
  const left = await started(40);
  const claimed = await started(40, { claimed: true });
  const wrote = await started(40);
  await db.query("insert into ops_events (kind, subject, at) values ('builder_send', $1, $2)", [wrote.user, ago(10)]);
  const tooSoon = await started(10);
  const unbuilt = await started(40, { built: false });
  const tooLate = await started(FIRST_USER_LIMITS.winBackHours * 60 + 5);

  assert.equal(await tips().deliverWinBacks(now), 0, "off by default");
  assert.equal(dmsTo(left.user).length, 0);
  // Listed either way: only the one who left, built, in time.
  const planned = (await tips().plan(now)).filter(tip => tip.kind === "win_back");
  assert.deepEqual(planned.map(tip => tip.user.id), [left.user, tooSoon.user]);
  assert.equal(planned[0]!.message.subject, `Your first bot, ${left.id}, is built.`);

  const on = tips({ winBack: true });
  assert.equal(await on.deliverWinBacks(now), 1);
  const [dm] = dmsTo(left.user);
  assert.match(dm!.body.content, /^\*\*Your first bot, \S+, is built\.\*\* camel-builder made it from what you wrote when you connected camelBots\./);
  assert.deepEqual(dm!.body.components[0].components.map((button: { url?: string; custom_id?: string }) => button.url ?? button.custom_id), [`${publicUrl}/bots/${left.id}`, `fu:s:w:${left.id}`]);
  assert.deepEqual(await rows(left.id), [{ kind: "win_back", via: "dm", result: "sent", answer: null }]);
  for (const other of [claimed, wrote, tooSoon, unbuilt, tooLate]) assert.equal(dmsTo(other.user).length, 0);
  // Once.
  await db.query("update users set tips_at = null where id = $1", [left.user]);
  await on.deliverWinBacks(new Date(now.getTime() + 60 * 60_000));
  assert.equal(dmsTo(left.user).length, 1);
  assert.equal(dmsTo(tooSoon.user).length, 1, "due once its 30 minutes passed");
});
