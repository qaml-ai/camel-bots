// Two nodes share the action ledger, chooser records and Discord's per-app DM stop.
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import type { BotEvent, MessageEvent } from "../src/types.ts";
import { CAMEL_APP_RULES as limits, camelRuleMessage, hasDmInvite, type CamelRule } from "../src/discord/camel-app-rules.ts";
import { TurnStream, type StreamState } from "../src/app/stream.ts";
import { expireDmStop } from "./discord/dm-stops.ts";
import { AppDmStops, AppDmsStopped } from "../src/discord/dm-stops.ts";
import { DiscordBotHost, HostError, SendLimiter, type DiscordHostOptions } from "../src/discord/host.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { DiscordRest, finalDmRefusal } from "../src/discord/rest.ts";
import { forgetEventMembers } from "../src/ops/events.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { appNews, ownerNoticeDm } from "../src/ops/owner-notices.ts";
import { classOf, dmAlerts, notify, reconcile } from "../src/ops/watcher.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool(), peer = pool();
const fake = await new FakeRest().start();
after(() => fake.stop());
const guild = snowflake(), elsewhere = snowflake(), channel = snowflake(), dm = snowflake(), app = snowflake();
const owner = snowflake(), ana = snowflake(), serverOwner = snowflake();
await db.query("insert into users (id, name) values ($1, 'Owner')", [owner]);
for (const bot of ["shared", "other", "own", "fleet"]) {
  await db.query("insert into discord_bots (bot, name) values ($1,$1)", [bot]);
  await db.query("insert into app_bots (bot, owner) values ($1,$2)", [bot, owner]);
  await db.query("insert into discord_bindings (bot, guild, channels) values ($1,$2,$3)", [bot, guild, [channel]]);
}
await db.query("insert into users (id, name) values ('fleet-owner','Other owner')");
await db.query("update app_bots set owner='fleet-owner' where bot='fleet'");
await db.query("insert into discord_guilds (guild, name, installed, owner_id) values ($1,'Cafe',true,$2)", [guild, serverOwner]);
await db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1,$2,$1,'Own app','ab','test','ready')", [app, owner]);
await db.query("update discord_bots set app = $1 where bot = 'own'", [app]);
const client = (pool: typeof db, key: string) => new DiscordRest({ token: "test", baseUrl: fake.url, dmStops: new AppDmStops(pool, key) });
const sharedRest = client(db, "camel"), peerRest = client(peer, "camel"), ownRest = client(peer, app);
let first: PgBotDirectory, second: PgBotDirectory;
beforeEach(async () => {
  await db.query("truncate discord_actions, camel_rule_hits, bot_choosers, app_dm_stops, ops_events, ops_findings");
  await db.query("delete from ops_state where key = 'camel_app_dm_ceiling'");
  first = new PgBotDirectory(db);
  second = new PgBotDirectory(peer);
  takeLimitHits();
  fake.requests.length = 0;
  fake.handler = req => {
    if (req.path === "/users/@me") return { body: { id: app } };
    if (req.path === "/users/@me/channels") return { body: { id: dm } };
    if (req.path.startsWith(`/guilds/${guild}?`)) return { body: { id: guild, name: "Cafe", owner_id: serverOwner } };
    return undefined;
  };
});
const event = (bot = "shared"): MessageEvent => ({
  kind: "message", bot, guild, channel, user: { id: ana, name: "Ana", bot: false }, at: Date.now(),
  message: { id: snowflake(), content: "hello", mentionsBot: false }, delivery: snowflake(),
});
function host(directory = first, e: BotEvent = event(), options: Partial<DiscordHostOptions> = {}) {
  return new DiscordBotHost({ event: e, directory, applicationId: app, ownApp: e.bot === "own",
    rest: e.bot === "own" ? ownRest : directory === first ? sharedRest : peerRest, capabilities: { messages: true, moderation: true },
    limiter: new SendLimiter({ limit: 1000 }), dmLimiter: new SendLimiter({ limit: 1000 }), moderationLimiter: new SendLimiter({ limit: 1000 }), ...options });
}
const refusal = (rule: CamelRule) => (error: unknown) => error instanceof HostError && error.message === camelRuleMessage[rule];
const sent = () => fake.find("POST", `/channels/${dm}/messages`).length;
async function seed(action: string, n: number, age = "1 minute", bot = "shared") {
  await db.query(`insert into discord_actions (bot,key,guild,action,target,at,done,public_server,camel_limited)
    select $1,$2::text || i,$3,$4,$5,now() - $6::interval,true,true,true from generate_series(1,$7::int) i`,
    [bot, snowflake(), elsewhere, action, ana, age, n]);
}
async function race(calls: Promise<unknown>[], rule: CamelRule) {
  const results = await Promise.allSettled(calls);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const denied = results.find(result => result.status === "rejected");
  assert.ok(denied?.status === "rejected" && refusal(rule)(denied.reason));
}

test("a join and an unsolicited ephemeral DM are refused before Discord; a chosen person and the server owner can be reached", async () => {
  const e = event();
  const join: BotEvent = { ...e, kind: "member", channel: null, guild, action: "join", member: { bot: false } };
  await assert.rejects(host(first, join).dm(ana, "Welcome"), refusal("camel_app_dm_not_used"));
  // A member event has no reply channel. Neither form can turn a join into a private welcome.
  await assert.rejects(host(first, join).reply(join, { content: "Welcome", ephemeral: true }), /a member event has nothing to reply to/);
  await assert.rejects(host(first, join).send(channel, { content: "Welcome", ephemeral: true }), /a message posted in a channel is seen by everyone/);
  const warnings: string[] = [];
  const quiet = host(first, e, { log: (message, level) => { if (level === "warn") warnings.push(message); } });
  assert.deepEqual(await quiet.reply(e, { content: "Welcome", ephemeral: true }), { id: null });
  assert.ok(warnings[0]?.includes(camelRuleMessage.camel_app_dm_not_used));
  await assert.rejects(quiet.send(channel, { content: "Welcome", ephemeral: true }), refusal("camel_app_dm_not_used"));
  assert.equal(fake.requests.length, 0);
  await host(first, { ...e, dmChoice: true, message: { ...e.message, mentionsBot: true } }).dm(ana, "You asked");
  await host().dm(serverOwner, "Safety notice");
  await assert.rejects(host(second).dm(serverOwner, "Again"), /already DMed in the last 10 minutes/);
  await first.recordChoice("shared", ana, Date.now() - 6 * 86_400_000);
  await host(second).dm(ana, "Your update");
  await db.query("update bot_choosers set last_at = now() - interval '8 days'");
  await assert.rejects(host(second).dm(ana, "Old choice"), refusal("camel_app_dm_not_used"));
  const incoming = { ...e, channel: dm, guild: null };
  await host(first, incoming).reply(incoming, "Your reply");
  assert.equal(sent(), 4);
});

test("only recent choices count, and member retention and bot deletion clear chooser rows", async () => {
  await first.recordChoice("shared", ana, Date.now() - 31 * 86_400_000);
  await first.recordChoice("other", ana, Date.now());
  await forgetEventMembers(db);
  assert.deepEqual((await db.query("select bot from bot_choosers")).rows, [{ bot: "other" }]);
  await db.query("insert into discord_bots (bot,name) values ('gone','gone')");
  await first.recordChoice("gone", ana, Date.now());
  await db.query("delete from discord_bots where bot='gone'");
  assert.equal((await db.query("select 1 from bot_choosers where bot='gone'")).rowCount, 0);
});

test("a chooser upsert that another node already made is cached; a failed write is logged and retried", async t => {
  const at = Date.now();
  await first.recordChoice("shared", ana, at);
  let writes = 0;
  let fail = false;
  const directory = new PgBotDirectory({ query: (sql: string, values: unknown[]) => {
    writes++;
    if (fail) throw new Error("chooser unavailable");
    return peer.query(sql, values);
  } } as unknown as typeof peer);
  await directory.recordChoice("shared", ana, at + 1);
  await directory.recordChoice("shared", ana, at + 2);
  assert.equal(writes, 1);
  const log = t.mock.method(console, "error", (..._args: unknown[]) => {});
  fail = true;
  await directory.recordChoice("other", ana, at);
  assert.match(String(log.mock.calls.at(-1)?.arguments[0]), /bot_choice_failed/);
  fail = false;
  await directory.recordChoice("other", ana, at + 1);
  assert.equal(writes, 3);
  assert.equal((await first.dmRecipient("other", ana, guild)).chosen, true);
});

test("invites in text, embeds and link buttons are refused, including ephemeral DMs; owner DMs are exempt", async () => {
  await first.recordChoice("shared", ana, Date.now());
  await assert.rejects(host().dm(ana, "Meet at DISCORD.GG/abc"), refusal("camel_app_dm_invite"));
  await assert.rejects(host().dm(ana, { embeds: [{ fields: [{ name: "Join", value: "discordapp.com/invite/abc" }] }] }), refusal("camel_app_dm_invite"));
  await assert.rejects(host().dm(ana, { content: "Join", components: [{ type: "row", components: [{ type: "button", label: "Go", url: "https://discord.com/invite/abc" }] }] }), refusal("camel_app_dm_invite"));
  const e = event();
  for (const content of ["discord.gg/abc", "Private update. ".repeat(160) + "discord.gg/abc"]) {
    assert.deepEqual(await host(first, e).reply(e, { ephemeral: true, content }), { id: null });
    await assert.rejects(host(first, e).send(channel, { ephemeral: true, content }), refusal("camel_app_dm_invite"));
  }
  assert.equal(fake.requests.length, 0);
  await seed("dm", limits.allDmsPerHour);
  await host().dm(owner, "Discord.gg/abc");
  assert.equal(sent(), 1);
  assert.equal((await db.query("select camel_limited from discord_actions where target=$1", [owner])).rows[0].camel_limited, false);
});

test("a DM channel's reply, send and edit refuse invites except for the owner or an own app", async () => {
  const e = { ...event(), guild: null, channel: dm };
  const responder = host(first, e);
  const message = (await responder.send(dm, "Original")).id;
  const attempts = fake.requests.length;
  const invite = "discord.gg/join";
  await assert.rejects(responder.reply(e, { embeds: [{ description: invite }] }), refusal("camel_app_dm_invite"));
  await assert.rejects(responder.send(dm, { content: "Room", components: [{ type: "row", components: [
    { type: "button", label: "Room", url: "https://dsc.gg/join" },
  ] }] }), refusal("camel_app_dm_invite"));
  await assert.rejects(responder.edit(dm, message, invite), refusal("camel_app_dm_invite"));
  const long = "Some news. ".repeat(210) + invite;
  await assert.rejects(responder.reply(e, long), refusal("camel_app_dm_invite"));
  await assert.rejects(responder.send(dm, long), refusal("camel_app_dm_invite"));
  assert.equal(fake.requests.length, attempts);
  for (const exempt of [{ ...e, user: { ...e.user, id: owner } }, { ...e, bot: "own" }]) {
    const allowed = host(first, exempt);
    const posted = await allowed.send(dm, invite);
    await allowed.edit(dm, posted.id, invite);
    assert.ok((await allowed.reply(exempt, invite)).id);
  }
});

test("refused DMs spend action room before checking the recipient and record each rule once per host", async t => {
  const e = event();
  const reads = t.mock.method(first, "dmRecipient");
  const limiter = new SendLimiter({ limit: 3 });
  const h = host(first, e, { limiter, maxActionsPerEvent: 2 });
  await assert.rejects(h.dm(ana, "Welcome"), refusal("camel_app_dm_not_used"));
  await assert.rejects(h.send(channel, { ephemeral: true, content: "Welcome" }), refusal("camel_app_dm_not_used"));
  await assert.rejects(h.dm(ana, "Welcome"), /at most 2 Discord actions/);
  const next = host(first, e, { limiter });
  await assert.rejects(next.send(channel, { ephemeral: true, content: "Welcome" }), /slow down/);
  assert.equal(reads.mock.callCount(), 2);
  assert.deepEqual((await db.query("select rule, pending from camel_rule_hits")).rows, [{ rule: "camel_app_dm_not_used", pending: 1 }]);
  assert.deepEqual(takeLimitHits().filter(hit => hit.limit.startsWith("camel_app_")).map(hit => hit.n), [1]);
  assert.equal(fake.requests.length, 0);
});

test("invite hosts and paths are normalized in displayed URLs", () => {
  for (const url of ["www.discord.gg/join", "discord.com//invite/x", "discord.com/%2F/invite/x",
    "https://dsc.gg/abc", "discord.me/abc", "discord.io/abc", "invite.gg/abc",
    "https://www.disboard.org/server/join/123", "disboard.org//server//join/123", "https://discord.gg:443/abc", "https://discord.gg", "discord.gg!", "discord.com:443/invite/abc",
    "https://discord.com/./invite/abc", "https://discord.com/a/%2e%2e/%69nvite%2Fabc",
    "https://%64iscord.gg/abc", "discord%2Egg/abc", "canary.discordapp.com/INVITE/abc", "ptb.discord.com:8443/invite/abc"]) {
    assert.ok(hasDmInvite({ content: `[Join](${url})` }), url);
    assert.ok(hasDmInvite({ embeds: [{ fields: [{ value: url }] }] }), url);
    assert.ok(hasDmInvite({ components: [{ components: [{ url }] }] }), url);
  }
  for (const url of ["disboard.org/server/123", "disboard.org/server/joined/123", "invite.gg.example/abc", "notdsc.gg/abc", "https://notdiscord.gg/foo", "https://example.discord.gg/foo", "https://discord.com.example/invite/abc", "https://discordapp.com/about",
    "https://discord.com/invite/../help", "https://example.com/discord.gg/abc", "https://discord.gg@example.com"]) {
    assert.equal(hasDmInvite({ content: url }), false, url);
  }
  assert.equal(hasDmInvite({ components: [{ custom_id: "discord.gg/abc" }] }), false);
});

test("current choices can be answered at every cap, but invite and target checks still apply", async () => {
  await seed("dm", limits.dmPerDay);
  await seed("dm", limits.allDmsPerHour, "1 minute", "fleet");
  const e = event();
  await first.recordChoice("shared", serverOwner, Date.now());
  const interaction = { ...e, kind: "interaction" as const, customId: "ask", interaction: { id: snowflake(), token: "test" } };
  const reaction = { ...e, kind: "reaction" as const, action: "add" as const, emoji: "✅", dmChoice: true as const };
  for (const action of [{ ...e, dmChoice: true as const }, { ...e, guild: null }, interaction,
    { ...interaction, dmOpened: true as const, user: { id: ana, name: "Ana" } },
    { ...e, kind: "command" as const, name: "ask", options: {}, interaction: interaction.interaction }, reaction]) {
    const responder = host(first, { ...action, delivery: snowflake() });
    await assert.rejects(responder.dm(ana, "discord.gg/abc"), refusal("camel_app_dm_invite"));
    await responder.dm(ana, "You asked");
    await assert.rejects(responder.dm(serverOwner, "For someone else"), refusal("camel_app_dm_ceiling"));
  }
  assert.ok((await host(first, reaction).reply(reaction, { content: "Thanks", ephemeral: true })).id);
  assert.equal((await db.query("select count(*)::int as n from discord_actions where action='dm' and not camel_limited")).rows[0].n, 7);
});

test("invalid ids, missing messages capability and missing public consent precede rule hits", async () => {
  const e = event();
  const target = host(first, e, { capabilities: {} });
  await assert.rejects(target.dm("bad-id", "Hi"), /user must be a Discord/);
  await assert.rejects(target.dm(ana, "Hi"), /dm needs `messages: true`/);
  const publicHost = host(first, e, { publicConsent: { name: "shared", url: null, servers: new Map([[guild, 0n]]) } });
  await assert.rejects(publicHost.dm(ana, "Hi"), /This server hasn't allowed shared to delete messages/);
  assert.deepEqual(takeLimitHits(), []);
  assert.equal((await db.query("select * from camel_rule_hits")).rowCount, 0);
});

test("one owner's bots share the last hourly and daily DM slots across nodes", async () => {
  assert.deepEqual([limits.ownerDmPerHour, limits.ownerDmPerDay], [40, 200]);
  assert.equal(camelRuleMessage.camel_app_dm_count, "Not sent: bots on Camel's app can send 20 DMs an hour and 100 a day, and one person's bots together 40 an hour and 200 a day. For more, move this bot to your own app: ask camel-builder.");
  await first.recordChoice("shared", ana, Date.now());
  await first.recordChoice("other", ana, Date.now());
  await seed("dm", limits.dmPerHour - 1);
  await seed("dm", limits.dmPerHour - 1, "1 minute", "other");
  // The same owner has a third bot. This was a counted DM before the bot moved to its own app.
  await seed("dm", 1, "1 minute", "own");
  await race([host().dm(ana, "From shared"), host(second, event("other")).dm(ana, "From other")], "camel_app_dm_count");
  await db.query("update discord_actions set at = now() - interval '2 hours'");
  await seed("dm", limits.ownerDmPerDay - limits.ownerDmPerHour - 1, "3 hours", "own");
  await race([host().dm(ana, "Last today"), host(second, event("other")).dm(ana, "Last today")], "camel_app_dm_count");
  assert.equal(sent(), 2);
});

test("two hosts admit the last hourly DM only once; the day still counts as its hours expire", async () => {
  await first.recordChoice("shared", ana, Date.now());
  await seed("dm", limits.dmPerHour - 1);
  await race([host().dm(ana,"first"), host(second).dm(ana,"second")], "camel_app_dm_count");
  assert.equal((await db.query("select count(*)::int n from discord_actions")).rows[0].n, limits.dmPerHour);
  await db.query("update discord_actions set at = now() - interval '2 hours'");
  await seed("dm", limits.dmPerDay - limits.dmPerHour - 1, "23 hours");
  await host().dm(ana, "Last today");
  await assert.rejects(host(second).dm(ana, "Over today"), refusal("camel_app_dm_count"));
  await db.query("update discord_actions set at = now() - interval '25 hours' where public_server");
  await host(second).dm(ana, "Room again");
  assert.equal(sent(), 3);
});

test("kicks and bans share both rolling limits across public and private servers; unbans still go through", async () => {
  await seed("kick", limits.kickBanPerHour - 1);
  await race([host().ban(guild,ana,{}), host(second).kick(guild,ana,{})], "camel_app_kick_ban");
  await db.query("update discord_actions set at = now() - interval '2 hours'");
  await seed("ban", limits.kickBanPerDay - limits.kickBanPerHour - 1, "23 hours");
  await host().kick(guild,ana,{});
  await assert.rejects(host(second).ban(guild,ana,{}), refusal("camel_app_kick_ban"));
  await host().unban(guild,ana,{});
});

test("the shared ceiling emits one critical finding per crossing; own apps have none of the rules", async () => {
  await first.recordChoice("shared", ana, Date.now());
  await seed("dm", limits.allDmsPerHour - 1, "1 minute", "fleet");
  await race([host().dm(ana,"last"),host(second).dm(ana,"last")], "camel_app_dm_ceiling");
  await assert.rejects(host().dm(ana,"again"), refusal("camel_app_dm_ceiling"));
  const alerts = await dmAlerts(db);
  assert.deepEqual(alerts.map(alert => [alert.check,alert.severity,classOf(alert)]), [["camel_app_dm_ceiling","critical","platform_fault"]]);
  await reconcile(db, alerts);
  const messages: unknown[] = [];
  const mail = { from: "ops@example.test", to: ["team@example.test"], mailer: { async send(message: unknown) { messages.push(message); } } };
  assert.equal((await notify(db, mail)).opened, 1);
  assert.equal((await notify(db, mail)).opened, 0);
  assert.equal(messages.length, 1);
  await seed("dm", limits.dmPerDay, "1 minute", "own");
  await seed("ban", limits.kickBanPerDay, "2 hours", "own");
  await host(second,event("own")).dm(ana,"discord.gg/abc");
  await host(second,event("own")).ban(guild,ana,{});
  await db.query("update discord_actions set at = now() - interval '2 hours' where public_server and action='dm'");
  await host().dm(ana,"Room again");
  await seed("dm", limits.allDmsPerHour - 2, "1 minute", "fleet");
  await assert.rejects(host().dm(ana,"New crossing"), refusal("camel_app_dm_ceiling"));
  assert.equal((await dmAlerts(db)).length, 2);
});

test("each refusal counts; builder news groups rules and claims counts once per day per bot and rule", async () => {
  for (let n = 0; n < 2; n++) await assert.rejects(host().dm(ana,"welcome"), refusal("camel_app_dm_not_used"));
  await first.recordChoice("shared", ana, Date.now());
  await assert.rejects(host().dm(ana,"discord.gg/abc"), refusal("camel_app_dm_invite"));
  assert.deepEqual(takeLimitHits().map(hit => [hit.limit,hit.n]), [["camel_app_dm_not_used",2],["camel_app_dm_invite",1]]);
  const news = () => appNews(db, owner, "https://bots.test");
  const claimed = (await Promise.all([news(),news()])).filter(Boolean);
  assert.equal(claimed.length, 1);
  assert.match(claimed[0]!, /shared is on Camel's app.*2 DMs to people who hadn't used it.*switch_app/);
  assert.match(claimed[0]!, /1 DM containing server invites/);
  await assert.rejects(host().dm(ana,"discord.gg/abc"), refusal("camel_app_dm_invite"));
  assert.equal(await news(), null);
  await db.query("update camel_rule_hits set told_at = now() - interval '25 hours'");
  assert.match((await news())!, /1 DM containing server invites/);
});

test("builder news skips a banned bot when offering to move bots that hit a limit", async () => {
  await first.recordCamelHit("shared", "camel_app_dm_invite");
  await first.recordCamelHit("other", "camel_app_dm_invite");
  await db.query("update app_bots set paused = true, banned_at = now() where bot = 'other'");
  try {
    const news = await appNews(db, owner, "https://bots.test");
    assert.match(news!, /shared is on Camel's app/);
    assert.doesNotMatch(news!, /other is on Camel's app/);
    assert.equal((await db.query("select pending from camel_rule_hits where bot = 'other'")).rows[0].pending, 1);
  } finally {
    await db.query("update app_bots set banned_at = null, paused = false where bot = 'other'");
  }
});

for (const code of [20026, 340002, 40004]) test(`Discord ${code} stops only that app across nodes, until the next hour`, async () => {
  const opening = code !== 340002;
  const path = opening ? "/users/@me/channels" : `/channels/${dm}/messages`;
  const stopped = opening ? sharedRest : ownRest;
  const other = opening ? ownRest : sharedRest;
  const key = opening ? "camel" : app;
  const expected = opening ? "Not sent: Discord isn't letting Camel's app send DMs right now. Try again later."
    : `Not sent: Discord isn't letting this bot's app send DMs right now (Discord's code ${code}). Try again later.`;
  fake.handler = req => req.path === path ? { status: 403, body: { code, message: "Denied" } } : undefined;
  await assert.rejects(stopped.post(path,{ dm: !opening }), { message: expected });
  fake.handler = () => undefined;
  // An independent node with a cold cache reads the persisted stop.
  const remoteDb = pool();
  const remote = client(remoteDb, key);
  await assert.rejects(ownerNoticeDm(remote, owner, "Notice"), { message: expected });
  await assert.rejects(remote.within({ dm: true }).post(`/channels/${dm}/messages`), { message: expected });
  await assert.rejects(host(second, event(opening ? "shared" : "own"), { rest: remote }).dm(owner,"Hello"), { message: expected });
  const incoming = { ...event(opening ? "shared" : "own"), guild: null, channel: dm };
  await assert.rejects(host(second, incoming, { rest: remote }).reply(incoming, "Your reply"), { message: expected });
  const state: StreamState = { target: { kind: "channel", channel: dm }, messages: [] };
  const stream = new TurnStream({ bot: incoming.bot, dm: true, rest: remote.within({ dm: true }), directory: second,
    state, save: async () => {} });
  await stream.finish("Your agent's answer");
  assert.equal(state.dmFailure, "failed");
  assert.equal(state.dmRefused, undefined);
  assert.equal(fake.requests.length, 1);
  await stopped.post(`/channels/${channel}/messages`);
  await other.post("/users/@me/channels");
  const [alert] = await dmAlerts(db);
  assert.equal(alert?.check, "app_dms_stopped");
  assert.equal(classOf(alert!), opening ? "platform_fault" : "user_fault");
  assert.equal(alert?.severity, opening ? "critical" : "warn");
  await reconcile(db, [alert!]);
  const messages: unknown[] = [];
  const mail = { from: "ops@example.test", to: ["team@example.test"], mailer: { async send(message: unknown) { messages.push(message); } } };
  assert.equal((await notify(db, mail)).opened, opening ? 1 : 0);
  assert.equal(messages.length, opening ? 1 : 0);
  await expireDmStop(remoteDb, key);
  await remote.post(path, { dm: !opening });
  fake.handler = () => ({ status: 403, body: { code, message: "Denied again" } });
  await assert.rejects(remote.post(path, { dm: !opening }), { message: expected });
  assert.equal((await dmAlerts(db)).length, 2);
  await expireDmStop(db, key);
  await expireDmStop(peer, key);
});

test("a cached clear lasts at most ten seconds; local stops and their deadlines are shared by clients", async t => {
  let reads = 0;
  const observed = new AppDmStops({ query: (sql: string, values: unknown[]) => {
    reads++;
    return peer.query(sql, values);
  } } as unknown as typeof db, "camel");
  const real = Date.now;
  let elapsed = 0;
  const clock = t.mock.method(Date, "now", () => real() + elapsed);
  await observed.check();
  await assert.rejects(new AppDmStops(db, "camel").stop(40004), AppDmsStopped);
  await assert.rejects(new AppDmStops(db, "camel").check(), AppDmsStopped);
  await observed.check();
  assert.equal(reads, 1);
  elapsed = 10_001;
  await assert.rejects(observed.check(), (error: unknown) => error instanceof AppDmsStopped && error.until.getTime() > Date.now());
  await assert.rejects(observed.check(), AppDmsStopped);
  assert.equal(reads, 2);
  clock.mock.restore();
  await expireDmStop(db);
});

test("a request that retries a Discord rate limit checks the app stop once", async t => {
  const stops = new AppDmStops(peer, app);
  const checks = t.mock.method(stops, "check");
  const rest = new DiscordRest({ token: "test", baseUrl: fake.url, dmStops: stops });
  let attempts = 0;
  fake.handler = () => ++attempts === 1 ? { status: 429, body: { retry_after: 0 } } : undefined;
  await rest.post("/users/@me/channels");
  assert.equal(attempts, 2);
  assert.equal(checks.mock.callCount(), 1);
});

test("a stop aborts the action and fails even a best-effort ephemeral reply; the delivery key works after the stop", async () => {
  const e = event();
  const reaction = { ...e, kind: "reaction" as const, action: "add" as const, dmChoice: true as const, emoji: "✅" };
  const normal = fake.handler;
  fake.handler = req => req.path === "/users/@me/channels" ? { status: 403, body: { code: 40004 } } : normal(req);
  await assert.rejects(host(first, reaction).dm(ana, "Hi"), AppDmsStopped);
  assert.equal((await db.query("select * from discord_actions")).rowCount, 0);
  const warnings: string[] = [];
  const responder = host(first, reaction, { log: (message, level) => { if (level === "warn") warnings.push(message); } });
  await assert.rejects(responder.reply(reaction, { ephemeral: true, content: "Hi" }), AppDmsStopped);
  await assert.rejects(responder.send(channel, { ephemeral: true, content: "Hi" }), AppDmsStopped);
  assert.equal(warnings.filter(message => message.includes("Discord isn't letting")).length, 2);
  assert.equal(takeLimitHits().find(hit => hit.limit === "app_dms_stopped")?.n, 2);
  fake.handler = normal;
  await expireDmStop(db);
  await host(first, reaction).dm(ana, "Hi");
  assert.equal(sent(), 1);
});

for (const code of [50007, 50278]) test(`Discord ${code} ends this queued delivery without stopping DMs to others`, async () => {
  await first.recordChoice("shared", ana, Date.now());
  fake.handler = req => req.path === "/users/@me/channels" ? { status: 403, body: { code, message: "Closed" } } : undefined;
  const queued = event();
  for (const directory of [first,second]) await assert.rejects(host(directory,queued).dm(ana,"Alert"), code === 50007 ? /turned off DMs/ : /50278/);
  assert.equal(fake.find("POST","/users/@me/channels").length, 1);
  await assert.rejects(ownerNoticeDm(peerRest,ana,"Notice"), finalDmRefusal);
  assert.equal((await db.query("select * from app_dm_stops")).rowCount, 0);
});
