// What a new account's Discord servers say about where it came from (src/api/signup-context.ts, Auth.signupContext;
// migrations/112_signup_context.sql), read once as a web sign-in makes the account, and the ops readouts built on it and
// on use by people other than a bot's owner (src/ops/queries.ts signupsDaily, dashboardBots, usedByOthers, as
// src/ops/mcp.ts's tools answer them). Discord is faked at its HTTP boundary; Postgres is real, a schema of its own.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Auth } from "../src/api/auth.ts";
import { keepDeletedBot, rollUpBots } from "../src/ops/activity.ts";
import { opsTools } from "../src/ops/mcp.ts";
import { BOT_DAYS_SQL, OUTSIDE_KEPT_SQL, USAGE_SQL, usedByOthers } from "../src/ops/queries.ts";
import { chatsInDms, noServerHelp } from "../src/shared/no-server.ts";
import { testDatabase } from "./storage-helpers.ts";

const TEAM = "300000000000000900";
const ANA = "300000000000000001";
const NINA = { id: "300000000000000010", username: "nina", global_name: "Nina", avatar: null };
const OMAR = { id: "300000000000000011", username: "omar", global_name: null, avatar: null };
const PIA = { id: "300000000000000012", username: "pia", global_name: null, avatar: null };
const [QUINN, RAY, SAM] = ["quinn", "ray", "sam"].map((username, index) => ({ id: `30000000000000002${index}`, username, global_name: null, avatar: null }));
const PEOPLE: Record<string, { id: string; username: string; global_name: string | null; avatar: null }> = { nina: NINA, omar: OMAR, pia: PIA, quinn: QUINN, ray: RAY, sam: SAM };
/** Servers: camelBot with Ana's bot; camelBot with the team's alone; Ana's own app; the team's own app; camelBot with no bot; none of ours. */
const [G_ANA, G_TEAM, G_OWN, G_TEAM_OWN, G_EMPTY, G_ELSEWHERE] = ["100000000000000001", "100000000000000002", "100000000000000003", "100000000000000004", "100000000000000005", "100000000000000006"];

// Discord: OAuth (the code names the person), who they are, and their servers, as each person's are set below. A
// person's list of servers can fail (`status`; a 429 with a short wait), `times` times or until set back, or be held
// until released (`hold`).
type Listed = { id: string; name?: string; owner?: boolean; permissions?: string };
const servers: Record<string, Listed[]> = {};
let guildsAnswer: { status: number; hold?: Promise<void>; times?: number } | null = null;
let guildCalls = 0;
const discord = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (req.method === "POST" && req.url === "/oauth2/token") {
    return send(200, { access_token: `token-${new URLSearchParams(Buffer.concat(chunks).toString()).get("code")}`, expires_in: 3600 });
  }
  const who = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
  if (!who || !PEOPLE[who]) return send(401, { message: "401: Unauthorized", code: 0 });
  if (req.url === "/users/@me") return send(200, PEOPLE[who]);
  if (req.url === "/users/@me/guilds") {
    guildCalls++;
    const answer = guildsAnswer;
    if (answer?.times !== undefined && --answer.times <= 0) guildsAnswer = null;
    await answer?.hold;
    if (answer?.status === 429) return send(429, { message: "You are being rate limited.", retry_after: 0.05, global: false });
    if (answer && answer.status !== 200) return send(answer.status, { message: "Something broke", code: 0 });
    return send(200, (servers[who] ?? []).map(guild => ({ name: "A server", icon: null, ...guild })));
  }
  send(404, { message: "404: Not Found", code: 0 });
});
await new Promise<void>(resolve => discord.listen(0, "127.0.0.1", resolve));
after(() => discord.close());

const { pool } = await testDatabase();
const db = pool();
const auth = new Auth({
  db, team: [TEAM], publicUrl: "https://bots.example", clientId: "c", clientSecret: "s", sessionSecret: "x".repeat(32),
  apiBase: `http://127.0.0.1:${(discord.address() as AddressInfo).port}`,
});

/**
 * A sign-in with Discord as `who`, start to finish, as GET /auth/discord and its callback run it, back in the browser it
 * started in (its start cookie).
 */
async function signIn(who: string, ref?: string) {
  const authorize = await auth.start(undefined, ref ? { prompt: null, ref } : undefined);
  const callback = new URL(`https://bots.example/auth/discord/callback?code=${who}&state=${new URL(authorize).searchParams.get("state")}`);
  const signed = await auth.finish(callback, new Request(callback, { headers: { cookie: auth.startCookie(authorize)!.split(";")[0]! } }));
  assert.ok(!signed.held);
  return signed;
}

/** Runs `run` with console.log and console.error captured: their JSON lines. */
async function logged<T>(run: () => Promise<T>): Promise<{ result: T; lines: Array<Record<string, unknown>> }> {
  const lines: Array<Record<string, unknown>> = [];
  const [log, error] = [console.log, console.error];
  console.log = console.error = (line: string) => void lines.push(JSON.parse(line));
  try { return { result: await run(), lines }; }
  finally { [console.log, console.error] = [log, error]; }
}

const context = async (user: string) => ({
  manages: (await db.query("select manages_a_server from users where id = $1", [user])).rows[0]?.manages_a_server,
  servers: (await db.query("select guild_id from signup_servers where user_id = $1 order by guild_id", [user])).rows.map(row => row.guild_id),
});

// Ana's bot on camelBot, in a channel of G_ANA; the team's in G_TEAM; Ana's own app in G_OWN, the team's in G_TEAM_OWN;
// camelBot alone in G_EMPTY.
await db.query("insert into users (id, name) values ($1, 'Ana'), ($2, 'Teammate')", [ANA, TEAM]);
await db.query("insert into discord_bots (bot, name, app) values ('b_ana', 'mochi', null), ('b_team', 'teambot', null), ('b_ana_own', 'pebble', null), ('b_team_own', 'helper', null)");
await db.query("insert into app_bots (bot, owner) values ('b_ana', $1), ('b_team', $2), ('b_ana_own', $1), ('b_team_own', $2)", [ANA, TEAM]);
await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values
  ('600000000000000001', $1, '600000000000000101', 'Pebble', 'ab', 'sealed', 'ready'), ('600000000000000002', $2, '600000000000000102', 'Helper', 'ab', 'sealed', 'ready')`, [ANA, TEAM]);
await db.query("update discord_bots set app = '600000000000000001' where bot = 'b_ana_own'");
await db.query("update discord_bots set app = '600000000000000002' where bot = 'b_team_own'");
await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Ana''s', true), ($2, 'Team''s', true), ($3, 'Empty', true)", [G_ANA, G_TEAM, G_EMPTY]);
await db.query("insert into discord_bindings (guild, bot, channels) values ($1, 'b_ana', '{200000000000000001}'), ($2, 'b_team', '{200000000000000002}')", [G_ANA, G_TEAM]);
await db.query("insert into app_guilds (app, guild, name, installed) values ('600000000000000001', $1, 'Own', true), ('600000000000000002', $2, 'Team own', true)", [G_OWN, G_TEAM_OWN]);

test("a new account: whether they manage a server, and only their servers where our apps have an outside camel bot", async () => {
  // A member of Ana's server and her own app's, owner of the team's, admin in camelBot's empty one, Manage Server in one
  // without us.
  servers.nina = [
    { id: G_ANA, permissions: "0" }, { id: G_OWN, permissions: "0" }, { id: G_TEAM, owner: true, permissions: "0" }, { id: G_TEAM_OWN, permissions: "0" },
    { id: G_EMPTY, permissions: "8" }, { id: G_ELSEWHERE, permissions: String(1 << 5) },
  ];
  const { result: signed, lines } = await logged(async () => {
    const signed = await signIn("nina", "discord-page");
    assert.equal(signed.isNew, true);
    await signed.signupContext;
    return signed;
  });
  assert.equal(signed.user.id, NINA.id);
  assert.deepEqual(await context(NINA.id), { manages: true, servers: [G_ANA, G_OWN] });
  // How many matched, never which.
  // And how many they manage (the team's, camelBot's empty one, the one without us), and in how many camelBot is.
  assert.deepEqual(lines, [{ type: "signup_context", user: NINA.id, managesAServer: true, servers: 2, managed: 3, managedWithCamelBot: 2 }]);

  // Her next sign-in makes no account: nothing is read or changed.
  const calls = guildCalls;
  servers.nina = [];
  const again = await signIn("nina");
  assert.equal(again.isNew, false);
  assert.equal(again.signupContext, null);
  assert.equal(guildCalls, calls);
  assert.deepEqual(await context(NINA.id), { manages: true, servers: [G_ANA, G_OWN] });

  // Deleted with the account.
  await db.query("delete from sessions where user_id = $1", [NINA.id]);
  await db.query("delete from users where id = $1", [NINA.id]);
  assert.equal((await db.query("select count(*)::int as n from signup_servers")).rows[0].n, 0);
});

test("someone who manages no server: a member alone, or Manage Channels alone, is no manager", async () => {
  servers.omar = [{ id: G_ANA, permissions: "0" }, { id: G_ELSEWHERE, permissions: String(1 << 4) }];
  await logged(async () => (await signIn("omar")).signupContext);
  assert.deepEqual(await context(OMAR.id), { manages: false, servers: [G_ANA] });
  // In no server at all.
  await db.query("delete from users where id = $1", [OMAR.id]);
  servers.omar = [];
  await logged(async () => (await signIn("omar")).signupContext);
  assert.deepEqual(await context(OMAR.id), { manages: false, servers: [] });
});

test("Discord failing to list their servers never holds up or fails the sign-in: it stays unknown", async () => {
  // Held: the sign-in finishes while the list is still on its way.
  let release!: () => void;
  guildsAnswer = { status: 503, hold: new Promise<void>(resolve => { release = resolve; }) };
  servers.pia = [{ id: G_ANA, owner: true }];
  const { result: signed, lines } = await logged(async () => {
    const signed = await signIn("pia");
    assert.equal(signed.isNew, true);
    assert.ok(signed.cookie);
    let settled = false;
    void signed.signupContext!.then(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(settled, false, "the sign-in didn't wait for it");
    release();
    await signed.signupContext;
    return signed;
  });
  guildsAnswer = null;
  assert.equal(signed.user.id, PIA.id);
  assert.deepEqual(await context(PIA.id), { manages: null, servers: [] });
  const failed = lines.find(line => line.type === "signup_context_failed");
  assert.deepEqual(failed, { type: "signup_context_failed", user: PIA.id, error: "discord_unavailable" });
  assert.ok(!JSON.stringify(lines).includes("token-pia"));
});

test("Discord's short rate limit on their servers is waited out once; again, and they stay unknown", async () => {
  // Once: asked again after the wait, and recorded.
  servers.quinn = [{ id: G_ANA, owner: true }];
  guildsAnswer = { status: 429, times: 1 };
  let calls = guildCalls;
  await logged(async () => (await signIn("quinn")).signupContext);
  assert.equal(guildCalls - calls, 2);
  assert.deepEqual(await context(QUINN.id), { manages: true, servers: [G_ANA] });
  // Twice: no third try; unknown, said with Discord's code.
  servers.ray = [{ id: G_ANA, owner: true }];
  guildsAnswer = { status: 429 };
  calls = guildCalls;
  const { lines } = await logged(async () => (await signIn("ray")).signupContext);
  guildsAnswer = null;
  assert.equal(guildCalls - calls, 2);
  assert.deepEqual(await context(RAY.id), { manages: null, servers: [] });
  assert.deepEqual(lines.find(line => line.type === "signup_context_failed"), { type: "signup_context_failed", user: RAY.id, error: "rate_limited" });
});

test("camel-builder's first message can wait a moment for a sign-up's servers (signupContextRead), never long", async () => {
  let release!: () => void;
  guildsAnswer = { status: 200, hold: new Promise<void>(resolve => { release = resolve; }) };
  servers.sam = [{ id: G_ELSEWHERE, permissions: "0" }];
  await logged(async () => {
    const signed = await signIn("sam");
    // Still being read: it gives up after `ms`.
    const started = Date.now();
    await auth.signupContextRead(SAM.id, 50);
    assert.ok(Date.now() - started < 1_000);
    assert.deepEqual(await context(SAM.id), { manages: null, servers: [] });
    // Read: it waits for it.
    const waiting = auth.signupContextRead(SAM.id);
    release();
    await waiting;
    assert.deepEqual(await context(SAM.id), { manages: false, servers: [] });
    await signed.signupContext;
  });
  guildsAnswer = null;
  // Nothing under way: at once.
  await auth.signupContextRead(SAM.id, 60_000);
  await auth.signupContextRead("300000000000000099", 60_000);
});

test("the readouts: sign-ups by day and source with their servers, people reached besides the owner, and new bots used by others", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const tools = opsTools(db, [TEAM]);
  const rows = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.find(entry => entry.name === name)!;
    return (await tool.run(tool.input.parse(args))).rows as any[];
  };
  const today = new Date().toISOString().slice(0, 10);
  const dayAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
  const at = (n: number, hour = 12) => `(((now() at time zone 'utc')::date - ${n} + time '${hour}:00') at time zone 'utc')`;

  // Sign-ups today: three direct (one manages a server and shares one with a camel bot, one manages none, one unknown),
  // one from the Discord page (unknown: made in camel-builder's DMs), and the team's (in no row).
  // The direct ones signed in on the website, which records their Discord @handle (without one, an account is one made
  // by DMing camelBot: SIGNUP_SOURCE_SQL's discord-dm).
  await db.query(`insert into users (id, name, signup_ref, manages_a_server, username) values
    ('u1', 'One', null, true, 'one'), ('u2', 'Two', null, false, 'two'), ('u3', 'Three', null, null, 'three'), ('u4', 'Four', 'discord-page', null, null), ($1, 'Teammate', null, true, 'teammate')`, [TEAM]);
  await db.query("insert into signup_servers (user_id, guild_id) values ('u1', $1), ('u1', $2), ($3, $1)", [G_ANA, G_OWN, TEAM]);
  // Where they are from and their language aren't recorded for these (tests/signup-country-locale.test.ts has them).
  const none = (count: number) => ({ countries: {}, country_unknown: count, locales: {}, locale_unknown: count });
  assert.deepEqual(await rows("signups_daily"), [
    { day: today, source: "direct", count: 3, manages_a_server: 1, shares_a_server: 1, unknown: 1, ...none(3) },
    { day: today, source: "discord-page", count: 1, manages_a_server: 0, shares_a_server: 0, unknown: 1, ...none(1) },
  ]);

  // Bots of u1's, all live 10 days ago but `late` (live 3 days ago): `shared` used by someone else in its first week;
  // `own` only by its owner then (and by someone else on day 8, too late); `quiet` by someone else, but quietly (an XP
  // count: nobody saw it do anything); `gone`, used by someone else, then deleted; the team's, used by others.
  for (const [bot, owner] of [["b_shared", "u1"], ["b_own", "u1"], ["b_quiet", "u1"], ["b_gone", "u1"], ["b_late", "u1"], ["b_teams", TEAM]]) {
    await db.query("insert into discord_bots (bot, name) values ($1, $1)", [bot]);
    await db.query(`insert into app_bots (bot, owner, created_at) values ($1, $2, ${at(12)})`, [bot, owner]);
    await db.query(`insert into bot_versions (bot, version, script, manifest, created_at) values ($1, 1, '', '{}', ${bot === "b_late" ? at(3) : at(10)})`, [bot]);
  }
  const event = (bot: string, user: string | null, when: string, kind = "command", acted: boolean | null = true, worked: boolean | null = null) =>
    db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, acted, worked, at) values ($1, 1, $2, true, 5, 'n', $3, $4, $5, ${when})`, [bot, kind, user, acted, worked]);
  await event("b_shared", "u1", at(10, 13));
  await event("b_shared", "reader-1", at(4));
  await event("b_own", "u1", at(9));
  await event("b_own", "reader-1", at(2));
  await event("b_quiet", "reader-2", at(9), "message", false, true);
  await event("b_gone", "reader-3", at(9));
  await event("b_late", "u1", "now() - interval '1 minute'");
  await event("b_teams", "reader-4", at(9));
  // This week: b_shared reached its owner and two others; b_own reader-1 alone; b_late its owner alone.
  await event("b_shared", "u1", at(1));
  await event("b_shared", "reader-5", at(1));
  const bots = await rows("bots");
  const reach = (name: string) => { const bot = bots.find(entry => entry.name === name); return [bot.people_reached_7d, bot.people_reached_others_7d]; };
  assert.deepEqual([reach("b_shared"), reach("b_own"), reach("b_late")], [[3, 2], [1, 1], [1, 0]]);

  // b_gone is deleted (Bots.remove keeps its days first); the watcher's rollup keeps bots' lives and days.
  await keepDeletedBot(db, "b_gone");
  for (const table of ["bot_events", "bot_releases", "bot_versions", "app_bots"]) await db.query(`delete from ${table} where bot = 'b_gone'`);
  while (!(await rollUpBots(db, { team: [TEAM] })).caughtUp);

  const used = await rows("used_by_others", { days: 12 });
  assert.equal(used.length, 12);
  assert.deepEqual(used.map(row => row.day), Array.from({ length: 12 }, (_, n) => dayAgo(11 - n)));
  const of = (n: number) => used.find(row => row.day === dayAgo(n));
  // Four outside bots live 10 days ago, gone among them: all in use in their first week; only b_shared used by
  // someone else then (b_gone was too, but its events went with it); 7 days are over.
  assert.deepEqual(of(10), { day: dayAgo(10), bots_first_live: 4, deleted: 1, used_7d: 4, used_by_others_7d: 1, complete: true });
  // b_late: used by its owner, its week not over.
  assert.deepEqual(of(3), { day: dayAgo(3), bots_first_live: 1, deleted: 0, used_7d: 1, used_by_others_7d: 0, complete: false });
  assert.deepEqual(of(5), { day: dayAgo(5), bots_first_live: 0, deleted: 0, used_7d: 0, used_by_others_7d: 0, complete: false });
  assert.equal(used.at(-1)!.day, today);
});

test("used_by_others reads each bot's first week by event ids, and answers what reading every event answered", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  // A seeded random: the same world every run.
  let seed = 7;
  const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
  const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)];
  const owners = ["o1", "o2", "o3", "o4", TEAM];
  await db.query("insert into users (id, name) select unnest($1::text[]), 'Someone'", [owners]);
  const HOUR = 3_600_000, now = Date.now();
  const events: Array<{ bot: string; at: number; user: string | null; kind: string; acted: boolean | null; worked: boolean | null; ok: boolean }> = [];
  for (let n = 0; n < 40; n++) {
    const bot = `b_${n}`, owner = pick(owners), live = now - Math.floor(random() * 24 * 24) * HOUR;
    await db.query("insert into discord_bots (bot, name) values ($1, $1)", [bot]);
    await db.query("insert into app_bots (bot, owner, created_at) values ($1, $2, $3)", [bot, owner, new Date(live - 2 * HOUR)]);
    await db.query("insert into bot_versions (bot, version, script, manifest, created_at) values ($1, 1, '', '{}', $2)", [bot, new Date(live)]);
    for (let e = Math.floor(random() * 25); e > 0; e--) {
      const at = live - 2 * HOUR + Math.floor(random() * (now - live + 2 * HOUR));
      events.push({ bot, at, user: pick([owner, owner, "reader-1", "reader-2", null]), kind: pick(["command", "message", "message", "schedule"]), acted: pick([true, false, null]), worked: pick([true, false, null]), ok: random() > 0.1 });
    }
  }
  // Written in time order, as a node writes them, give or take seconds: ids follow `at` closely, not exactly.
  events.sort((a, b) => a.at - b.at);
  for (const e of events) {
    await db.query("insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, acted, worked, at) values ($1, 1, $2, $3, 5, 'n', $4, $5, $6, $7)",
      [e.bot, e.kind, e.ok, e.user, e.acted, e.worked, new Date(Math.min(now - 1_000, e.at + Math.floor(random() * 20_000) - 10_000))]);
  }
  for (const bot of ["b_3", "b_17"]) {
    await keepDeletedBot(db, bot);
    for (const table of ["bot_events", "bot_releases", "bot_versions", "app_bots"]) await db.query(`delete from ${table} where bot = $1`, [bot]);
  }
  while (!(await rollUpBots(db, { team: [TEAM] })).caughtUp);

  // What it answered before reading by ids: each bot's events through all of them.
  const today = "(now() at time zone 'utc')::date", first = `(${today} - ($2::int - 1))`;
  const { rows: before } = await db.query(`
    with span as (select d::date as day from generate_series(${first}, ${today}, interval '1 day') d),
    members as (
      select l.bot, l.owner, (l.first_live_at at time zone 'utc')::date as live, l.deleted_at is not null as deleted
      from bot_lifetimes l where l.first_live_at >= ${first}::timestamp at time zone 'utc' and ${OUTSIDE_KEPT_SQL("l.owner")}
    ),
    bot_days_now as (
      select bot, owner, day from bot_days where day >= ${first}
      union all select * from (${BOT_DAYS_SQL(`e.at >= ((${today} - 1)::timestamp at time zone 'utc')`)}) live
    ),
    counted as (
      select m.live as day, count(*)::int as bots, count(*) filter (where m.deleted)::int as deleted,
        count(*) filter (where exists (select 1 from bot_days_now n where n.bot = m.bot and n.day >= m.live and n.day < m.live + 7))::int as used,
        count(*) filter (where not m.deleted and exists (
          select 1 from bot_events e where e.bot = m.bot and e.at >= m.live::timestamp at time zone 'utc' and e.at < (m.live + 7)::timestamp at time zone 'utc'
            and e.user_id <> m.owner and ${USAGE_SQL("e")} = 'used'))::int as others
      from members m group by m.live
    )
    select to_char(s.day, 'YYYY-MM-DD') as day, coalesce(c.bots, 0) as bots_first_live, coalesce(c.deleted, 0) as deleted,
      coalesce(c.used, 0) as used_7d, coalesce(c.others, 0) as used_by_others_7d, s.day + 7 <= ${today} as complete
    from span s left join counted c using (day) order by s.day`, [[TEAM], 30]);
  const now30 = await usedByOthers(db, [TEAM], 30);
  assert.deepEqual(now30, before);
  // Not an empty world: some bots were used by others, some only by their owners, a deleted one among them.
  const sum = (key: "bots_first_live" | "used_7d" | "used_by_others_7d" | "deleted") => now30.reduce((total, row) => total + row[key], 0);
  assert.ok(sum("used_by_others_7d") > 0 && sum("used_by_others_7d") < sum("used_7d") && sum("deleted") > 0, JSON.stringify(now30));
});

test("the help for someone with no server: a bot that chats in DMs needs none, and they're told how to start there", () => {
  // As the API says (chatsInDms: on Camel's app, released with dmChat, a message handler, not paused).
  assert.equal(chatsInDms({ app: null, chatsInDms: true }), true);
  assert.equal(chatsInDms({ app: null, chatsInDms: false }), false);
  // An own app's bot: its DMs are its own app's, never camelBot's.
  assert.equal(chatsInDms({ app: { id: "1300000000000000077" }, chatsInDms: true }), false);
  assert.deepEqual(noServerHelp("mochi", false), [
    "Only a server's owner or admins can add bots. Ask whoever runs your server to add mochi, or make your own server in Discord. It's free. Until then, you can try it in its test channel here.",
  ]);
  // Not "until then": it is of use without a server, which it says first, in a paragraph of its own.
  assert.deepEqual(noServerHelp("mochi", true), [
    "You don't need a server to use mochi. You can use mochi in Discord by DMing camelBot.",
    "Only a server's owner or admins can add bots. Ask whoever runs your server to add mochi, or make your own server in Discord. It's free.",
  ]);
});
