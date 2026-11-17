import { test } from "node:test";
import assert from "node:assert/strict";
import { Bots } from "../src/api/bots.ts";
import { PublicLinks } from "../src/api/public-links.ts";
import { Sharing } from "../src/api/sharing.ts";
import { botHistory } from "../src/api/bot-changes.ts";
import { Bans } from "../src/app/bans.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { testDatabase } from "./storage-helpers.ts";

// Everything that would turn a banned bot back on refuses it (src/app/bans.ts): resuming, releasing, rolling back,
// sharing, its public link and adding it to servers. Banning and unbanning, with the steps after.
const OWNER = "300000000000000001", BO = "300000000000000002", CY = "300000000000000003";
const GUILD = "100000000000000001", GUILD2 = "100000000000000002", CHANNEL = "200000000000000001";
const origin = "https://bots.example";
const BANNED = { status: 403, code: "bot_banned" };
const by = { by: "operator", via: "ops-api", reason: "spam" };

const db = (await testDatabase()).pool();
await db.query("insert into users (id, name, username) values ($1, 'Ana', 'ana'), ($2, 'Bo', 'bo'), ($3, 'Cy', 'cy')", [OWNER, BO, CY]);
let count = 0;
/** A released bot on the shared app with per-server storage (a public link can go on). */
async function newBot(): Promise<string> {
  const bot = `b${(++count).toString(16).padStart(16, "0")}`;
  await db.query("insert into discord_bots (bot, name) values ($1, $2)", [bot, `banbot${count}`]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, OWNER]);
  await db.query(`insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', '{"storage":"server"}')`, [bot]);
  await db.query("insert into bot_releases (bot, version) values ($1, 1)", [bot]);
  return bot;
}
const ban = (bot: string) => new Bans({ db }).banBot(bot, by);
const plainBots = () => new Bots({ db } as ConstructorParameters<typeof Bots>[0]);
/** A db whose first `n` ban checks say "not banned": a ban that lands right after the check. */
function racing(n: number) {
  let left = n;
  return { query: (text: string, values?: unknown[]) => text === "select banned_at from app_bots where bot = $1" && left-- > 0
    ? Promise.resolve({ rows: [{ banned_at: null }] }) : db.query(text, values), connect: () => db.connect() } as unknown as typeof db;
}
const paused = async (bot: string) => (await db.query("select paused from app_bots where bot = $1", [bot])).rows[0].paused as boolean;

test("a banned bot can't be resumed, nor a schedule of it; its picture still changes", async () => {
  const bot = await newBot(), bots = plainBots();
  await ban(bot);
  await assert.rejects(bots.update(OWNER, bot, { paused: false }), BANNED);
  await assert.rejects(bots.update(OWNER, bot, { resumeSchedule: "daily" }), BANNED);
  const after = await bots.update(OWNER, bot, { avatarEmoji: "🐫" });
  assert.equal(after.avatarEmoji, "🐫");
  assert.equal(after.status, "paused");
  assert.equal((after as { banned?: boolean }).banned, true);
  assert.equal(await paused(bot), true);
});

test("a ban that lands after the resume's check still keeps the bot paused", async () => {
  const bot = await newBot();
  await ban(bot);
  await new Bots({ db: racing(1) } as ConstructorParameters<typeof Bots>[0]).update(OWNER, bot, { paused: false });
  assert.equal(await paused(bot), true);
});

test("a banned bot is not released, rolled back or template-updated, before anything is made", async () => {
  const bot = await newBot(), releases: string[] = [];
  const untouched = () => { throw new Error("read before the ban check"); };
  const bots = new Bots({ db, release: async (id: string) => { releases.push(id); }, versions: { get: untouched, released: untouched, releasedMetadata: untouched },
    drafts: { saved: untouched } } as unknown as ConstructorParameters<typeof Bots>[0]);
  await ban(bot);
  await assert.rejects(bots.release(bot, undefined, OWNER), BANNED);
  await assert.rejects(bots.release(bot, 1, OWNER), BANNED);
  await assert.rejects(bots.rollback(bot, 1, OWNER), BANNED);
  await assert.rejects(bots.releaseSources(bot, {}, { expectedVersion: 1 }), BANNED);
  assert.deepEqual(releases, []);
  assert.equal((await db.query("select count(*)::int as n from bot_versions where bot = $1", [bot])).rows[0].n, 1);
});

test("publish refuses a bot banned after the release's own check", async () => {
  const bot = await newBot(), releases: string[] = [];
  const bots = new Bots({ db: racing(1), release: async (id: string) => { releases.push(id); },
    versions: { get: async () => ({ version: 1, script: "", manifest: { storage: "server" } }) } } as unknown as ConstructorParameters<typeof Bots>[0]);
  await ban(bot);
  await assert.rejects(bots.release(bot, 1, OWNER), BANNED);
  assert.deepEqual(releases, []);
});

test("a banned bot is not added to a server or channel", async () => {
  const bot = await newBot(), bots = plainBots();
  await ban(bot);
  await assert.rejects(bots.add(OWNER, bot, GUILD, CHANNEL), BANNED);
  await assert.rejects(bots.bind(bot, GUILD, CHANNEL, { by: OWNER }), BANNED);
  assert.equal((await db.query("select count(*)::int as n from discord_bindings where bot = $1", [bot])).rows[0].n, 0);
});

test("a banned bot's public link stays off, and nobody adds it through the link", async () => {
  const bot = await newBot(), bots = plainBots();
  const links = new PublicLinks({ db, bots, publicUrl: origin, mode: "on" });
  const code = new URL((await links.turnOn(bot, OWNER)).url!).pathname.split("/").at(-1)!;
  // Banned without the team's block on the link (publicLinkOff failed, say): each refuses on its own.
  await ban(bot);
  await assert.rejects(links.turnOn(bot, OWNER), BANNED);
  await assert.rejects(links.turnOn(bot, OWNER, true), BANNED);
  await assert.rejects(links.allowed(code, GUILD), BANNED);
  await assert.rejects(links.installed(code, GUILD, null, Date.now() + 60_000), BANNED);
  await assert.rejects(links.bind(code, GUILD, CHANNEL), BANNED);
  await assert.rejects(links.bindHere(bot, GUILD, CHANNEL, OWNER), BANNED);
  assert.equal((await db.query("select code from bot_public_links where bot = $1", [bot])).rows[0].code, code, "its code didn't change");
  assert.equal((await db.query("select count(*)::int as n from bot_public_adds where code = $1", [code])).rows[0].n, 0);
});

test("a banned bot isn't shared and makes no editor links; nobody joins it, and a banned person joins nothing", async () => {
  const sharing = new Sharing({ db, publicUrl: origin });
  const bot = await newBot();
  const { url } = await sharing.invite(OWNER, bot, { username: "bo" });
  await ban(bot);
  await assert.rejects(sharing.share(OWNER, bot), BANNED);
  await assert.rejects(sharing.invite(OWNER, bot, { username: "cy" }), BANNED);
  await assert.rejects(sharing.join(BO, url.split("/join/")[1]!), BANNED);
  assert.equal((await db.query("select count(*)::int as n from bot_collaborators where bot = $1", [bot])).rows[0].n, 0);
  assert.equal((await db.query("select count(*)::int as n from bot_shares where bot = $1", [bot])).rows[0].n, 0);

  const other = await newBot();
  const invited = await sharing.invite(OWNER, other, { username: "cy" });
  await db.query("update users set banned_at = now() where id = $1", [CY]);
  await assert.rejects(sharing.join(CY, invited.url.split("/join/")[1]!), { status: 403, code: "account_banned" });
  assert.equal((await db.query("select used_at from bot_invites where id = $1", [invited.invite.id])).rows[0].used_at, null);
  await db.query("update users set banned_at = null where id = $1", [CY]);
});

test("removeByTeam takes an editor off as the team, unsharing a bot left without editors", async () => {
  const removed: string[] = [], unshared: Array<[string, string, readonly string[]]> = [];
  const sharing = new Sharing({ db, publicUrl: origin, hooks: {
    removed: async (bot, person) => { removed.push(`${bot}:${person}`); },
    unshared: async (bot, owner, gone) => { unshared.push([bot, owner, gone]); },
  } });
  const bot = await newBot();
  await sharing.join(BO, (await sharing.invite(OWNER, bot, { username: "bo" })).url.split("/join/")[1]!);
  await sharing.join(CY, (await sharing.invite(OWNER, bot, { username: "cy" })).url.split("/join/")[1]!);

  await sharing.removeByTeam(bot, BO);
  assert.deepEqual((await db.query("select person from bot_collaborators where bot = $1", [bot])).rows.map(r => r.person), [CY]);
  assert.equal((await db.query("select count(*)::int as n from bot_shares where bot = $1", [bot])).rows[0].n, 1, "still shared with Cy");
  await sharing.removeByTeam(bot, CY);
  await sharing.removeByTeam(bot, CY); // Not on it any more: nothing changes, no error.
  assert.equal((await db.query("select count(*)::int as n from bot_collaborators where bot = $1", [bot])).rows[0].n, 0);
  assert.equal((await db.query("select count(*)::int as n from bot_shares where bot = $1", [bot])).rows[0].n, 0);
  assert.deepEqual(removed, [`${bot}:${BO}`, `${bot}:${CY}`]);
  assert.deepEqual(unshared, [[bot, OWNER, []]]);

  const { rows } = await db.query("select person, kind, detail from bot_changes where bot = $1 and kind in ('editor_removed', 'unshared') order by id", [bot]);
  assert.deepEqual(rows, [
    { person: null, kind: "editor_removed", detail: { editor: BO, byTeam: true } },
    { person: null, kind: "editor_removed", detail: { editor: CY, byTeam: true } },
    { person: null, kind: "unshared", detail: { lastEditorLeft: true } },
  ]);
  const history = await botHistory(db, OWNER, { bot, owner: OWNER, role: "owner" });
  const entries = history.items.filter(item => item.kind === "editor_removed");
  assert.equal(entries.length, 2);
  for (const entry of entries) assert.equal(entry.by, null);
  assert.deepEqual(entries.map(entry => (entry.detail.editor as { username: string }).username), ["cy", "bo"]);
});

test("banBot pauses and bans, turns its link off, takes it out of every server; unbanBot leaves it paused", async () => {
  const directory = new PgBotDirectory(db), synced: string[] = [], voice: string[] = [];
  const unbinder = new Bots({ db, admin: { directory, registrar: { syncGuild: async (guild: string, bot: string) => { synced.push(`${guild}:${bot}`); return null; } } } } as unknown as ConstructorParameters<typeof Bots>[0]);
  const links = new PublicLinks({ db, bots: { syncServer: async () => {} } as unknown as Bots, publicUrl: origin, mode: "on" });
  const bans = new Bans({ db, unbindServer: (bot, guild) => unbinder.unbindServer(bot, guild), leaveVoice: async (bot, guild) => { voice.push(`${guild}:${bot}`); },
    publicLinkOff: (bot, reason) => links.turnOff(bot, "team", true, true, reason) });
  const bot = await newBot();
  await links.turnOn(bot, OWNER);
  await directory.bind(bot, GUILD, [CHANNEL]);
  await directory.bind(bot, GUILD2, [CHANNEL]);

  const result = await bans.banBot(bot, by);
  assert.equal(result.already, false);
  assert.equal(result.publicLink, "off");
  assert.deepEqual(result.servers, [GUILD, GUILD2]);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(synced, [`${GUILD}:${bot}`, `${GUILD2}:${bot}`], "its commands leave each server on the shared app");
  assert.deepEqual(voice, [`${GUILD}:${bot}`, `${GUILD2}:${bot}`]);
  assert.equal((await db.query("select count(*)::int as n from discord_bindings where bot = $1", [bot])).rows[0].n, 0);
  assert.ok((await db.query("select blocked_at from bot_public_links where bot = $1", [bot])).rows[0].blocked_at);
  const { rows: [row] } = await db.query("select paused, banned_at, ban_reason, banned_by from app_bots where bot = $1", [bot]);
  assert.equal(row.paused, true);
  assert.ok(row.banned_at);
  assert.equal(row.ban_reason, "spam");
  assert.equal(row.banned_by, "operator");
  assert.equal((await plainBots().get(OWNER, bot) as { banned?: boolean }).banned, true);

  // Again: a retry of the steps after, with no second ban row.
  assert.equal((await bans.banBot(bot, by)).already, true);
  await bans.unbanBot(bot, { by: "operator", via: "ops-api", reason: "appeal" });
  const { rows: [lifted] } = await db.query("select paused, banned_at, ban_reason from app_bots where bot = $1", [bot]);
  assert.deepEqual(lifted, { paused: true, banned_at: null, ban_reason: null });
  const { rows: history } = await db.query("select kind, target, action, reason, by, via, detail from bans where target = $1 order by id", [bot]);
  assert.deepEqual(history.map(({ detail, ...rest }) => rest), [
    { kind: "bot", target: bot, action: "ban", reason: "spam", by: "operator", via: "ops-api" },
    { kind: "bot", target: bot, action: "unban", reason: "appeal", by: "operator", via: "ops-api" },
  ]);
  assert.deepEqual(history[0].detail, { servers: [GUILD, GUILD2] });
  const { rows: changes } = await db.query("select person, kind, detail from bot_changes where bot = $1 and kind in ('banned', 'unbanned', 'channel_removed') order by id", [bot]);
  assert.deepEqual(changes, [
    { person: null, kind: "banned", detail: { byTeam: true, by: "operator", reason: "spam" } },
    { person: null, kind: "channel_removed", detail: { guild: GUILD, all: true, banned: true } },
    { person: null, kind: "channel_removed", detail: { guild: GUILD2, all: true, banned: true } },
    { person: null, kind: "unbanned", detail: { byTeam: true, by: "operator", reason: "appeal" } },
  ]);
  // Unbanned, its owner can resume it.
  const resumed = await plainBots().update(OWNER, bot, { paused: false });
  assert.notEqual(resumed.status, "paused");
  assert.equal((resumed as { banned?: boolean }).banned, undefined);
});
