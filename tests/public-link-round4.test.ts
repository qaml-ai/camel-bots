import { after, test } from "node:test";
import assert from "node:assert/strict";
import { Bots } from "../src/api/bots.ts";
import { PublicLinks } from "../src/api/public-links.ts";
import { Auth } from "../src/api/auth.ts";
import { createApi } from "../src/api/api.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { ServerProfiles } from "../src/discord/server-profiles.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { DiscordBotHost, SendLimiter } from "../src/discord/host.ts";
import { Versions } from "../src/app/versions.ts";
import { Dispatcher } from "../src/app/dispatcher.ts";
import { EventClock } from "../src/runtime/index.ts";
import { BOT_PERMISSIONS } from "../src/discord/install.ts";
import { FakeRest } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const OWNER = "300000000000000001", APP = "500000000000000001", GUILD = "100000000000000001", CHANNEL = "200000000000000001";
const origin = "https://bots.example";
async function fixture(leave = async (_bot: string, _guild: string | null) => ({ left: true })) {
  const db = (await testDatabase()).pool(), directory = new PgBotDirectory(db), synced: string[] = [];
  await db.query("insert into users (id, name) values ($1, 'Ana')", [OWNER]);
  await db.query(`insert into discord_bots (bot, name) values ('mochi', 'mochi')`);
  await db.query("insert into app_bots (bot, owner) values ('mochi', $1)", [OWNER]);
  await db.query(`insert into bot_versions (bot, version, script, manifest) values ('mochi', 1, '', '{"storage":"server","history":true,"recordVoice":true}')`);
  await db.query("insert into bot_releases (bot, version) values ('mochi', 1)");
  await directory.bind("mochi", GUILD, [CHANNEL]);
  const bots = { serverPermissions: async (_g: string, _b: string, p: bigint) => p, syncServer: async (_b: string, g: string) => { synced.push(g); } } as unknown as Bots;
  const links = new PublicLinks({ db, bots, publicUrl: origin, voice: { leave } });
  const auth = new Auth({ db, publicUrl: origin, clientId: APP, clientSecret: "test", sessionSecret: "s".repeat(32) });
  const fake = await new FakeRest().start(); after(() => fake.stop());
  fake.handler = req => req.path === "/oauth2/token" ? { body: { access_token: "test", guild: { id: GUILD, roles: [{ managed: true, tags: { bot_id: APP }, permissions: String(BOT_PERMISSIONS) }] } } }
    : req.path === "/users/@me" ? { body: { id: OWNER, username: "Ana" } } : undefined;
  const api = createApi({ auth, bots, ideas: {} as never, directory, publicUrl: origin, discord: { clientId: APP, clientSecret: "test", apiBase: fake.url }, publicLinks: links });
  const get = async (path: string, headers?: HeadersInit) => (await api(new Request(new URL(path, origin), { headers })))!;
  return { db, directory, links, auth, get, synced };
}
const codeOf = (url: string | null) => new URL(url!).pathname.split("/").at(-1)!;
const continueUrl = (html: string) => /href="([^"]+confirmed=[^"]+)"/.exec(html)![1].replaceAll("&amp;", "&");

test("round 4: bare adds require a page token, sealed to its release and code", async () => {
  const { links, auth, get, db } = await fixture();
  const code = codeOf((await links.turnOn("mochi", OWNER)).url);
  assert.equal((await get(`/b/${code}/add`)).headers.get("location"), `/b/${code}`);
  assert.equal((await get(`/b/${code}/add?t=forged`)).headers.get("location"), `/b/${code}`);
  const page = await (await get(`/api/public-bots/${code}`)).json();
  assert.ok(page.addUrl);
  await db.query(`update bot_versions set manifest = manifest || '{"members":true}'`);
  const next = await get(page.addUrl), state = new URL(next.headers.get("location")!).searchParams.get("state")!;
  const claim = JSON.parse(Buffer.from(auth.unseal(state)!, "base64url").toString());
  assert.deepEqual(claim.capabilities, ["history", "recordVoice"]);
  const url = new URL(page.addUrl, origin), marker = url.searchParams.get("t")!;
  const proof = JSON.parse(Buffer.from(auth.unseal(marker)!, "base64url").toString());
  proof.e = Date.now() - 1;
  url.searchParams.set("t", auth.seal(Buffer.from(JSON.stringify(proof)).toString("base64url")));
  assert.equal((await get(url.toString())).headers.get("location"), `/b/${code}`);
  const replacement = codeOf((await links.turnOn("mochi", OWNER, true)).url);
  assert.equal((await get(page.addUrl.replace(code, replacement))).headers.get("location"), `/b/${replacement}`);
});

test("round 4: callback redirects unconfirmed new abilities without merging consent", async () => {
  const { links, get, db } = await fixture();
  const code = codeOf((await links.turnOn("mochi", OWNER)).url);
  await db.query("insert into bot_public_servers (bot, guild, capabilities) values ('mochi', $1, '{history}')", [GUILD]);
  const page = await (await get(`/api/public-bots/${code}`)).json();
  const start = await get(page.addUrl ?? `/b/${code}/add`);
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const back = (state: string) => get(`/auth/install/callback?${new URLSearchParams({ state, code: 'test', guild_id: GUILD })}`);
  const response = await back(state);
  assert.equal(response.status, 302, await response.clone().text());
  assert.equal(response.headers.get("location"), `/b/${code}/add?guild=${GUILD}`);
  assert.deepEqual((await db.query("select capabilities from bot_public_servers")).rows[0].capabilities, ["history"]);
  const confirmed = await get(continueUrl(await (await get(response.headers.get("location")!)).text()));
  assert.equal((await back(new URL(confirmed.headers.get("location")!).searchParams.get("state")!)).status, 200);
  assert.deepEqual(new Set((await db.query("select capabilities from bot_public_servers")).rows[0].capabilities), new Set(["history", "recordVoice"]));
});

test("round 4: confirmation never looks up consent and lists every ability", async () => {
  const { links, get, db } = await fixture();
  const code = codeOf((await links.turnOn("mochi", OWNER)).url);
  await db.query("insert into bot_public_servers (bot, guild, capabilities) values ('mochi', $1, '{history,recordVoice}')", [GUILD]);
  const query = db.query.bind(db);
  db.query = ((sql: string, ...args: unknown[]) => { assert.ok(!sql.includes("bot_public_servers"), "no consent lookup before Discord"); return (query as Function)(sql, ...args); }) as typeof db.query;
  for (const guild of [GUILD, "100000000000000002"]) {
    const response = await get(`/b/${code}/add?guild=${guild}`), html = await response.text();
    assert.equal(response.status, 200); assert.match(html, /Read message history/); assert.match(html, /Record voice/);
    assert.doesNotMatch(html, /new abilities|do more/i); assert.ok(continueUrl(html));
  }
});

test("round 4: reserved display words are refused before and after link activation", async () => {
  const { db, links } = await fixture(), profiles = new ServerProfiles({ db, rest: {} as DiscordRest });
  for (const displayName of ["Server Admin", "Mod Team", "Support ✅", "Admin.", "Sérver ＡＤＭＩＮ", "Server-Admin", "Server Ticket-Tool", "Server Ad\u200bmin"]) {
    await profiles.save("mochi", OWNER, { displayName });
    await assert.rejects(links.turnOn("mochi", OWNER), /Pick a name/);
  }
  await profiles.save("mochi", OWNER, { displayName: "Modern helpers" });
  await links.turnOn("mochi", OWNER);
  for (const displayName of ["Server Admin", "Mod Team", "Support ✅", "Admin."]) await assert.rejects(profiles.save("mochi", OWNER, { displayName }), /Pick a name/);
});

test("round 4: unblock resyncs every remaining other server", async () => {
  const { db, links, synced } = await fixture();
  await links.turnOn("mochi", OWNER);
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1), ('mochi', '100000000000000002')", [GUILD]);
  await links.turnOff("mochi", "team", false, true); synced.length = 0;
  await links.unblock("mochi");
  assert.deepEqual(synced.sort(), [GUILD, "100000000000000002"]); assert.equal((await links.view("mochi")).on, false);
});

test("round 4: voice leave failure preserves successful removal and its audit and sync", async t => {
  for (const mode of ["remove", "turnOff"]) await t.test(mode, async () => {
    const { db, links, synced } = await fixture(async () => { throw new Error("gateway unavailable"); });
    await links.turnOn("mochi", OWNER);
    await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1)", [GUILD]);
    if (mode === "remove") await links.remove("mochi", GUILD, OWNER); else await links.turnOff("mochi", OWNER, true);
    assert.equal((await db.query("select 1 from bot_public_servers")).rowCount, 0);
    assert.equal((await db.query("select 1 from bot_changes where bot = 'mochi' and kind = $1", [mode === "remove" ? "public_server_removed" : "public_link_off"])).rowCount, 1);
    assert.deepEqual(synced, [GUILD]);
  });
});

test("round 4: DM replies retain the other server's budget without spending the owner's", async () => {
  const { db, directory } = await fixture();
  const { DiscordBotHost, SendLimiter } = await import("../src/discord/host.ts");
  const { publicServers } = await import("../src/discord/public-consent.ts");
  const { snowflake } = await import("./discord/fakes.ts");
  const dm = "200000000000000099", own = "100000000000000099", ownChannel = "200000000000000098";
  await directory.bind("mochi", own, [ownChannel]);
  await db.query("insert into bot_public_servers (bot, guild, capabilities) values ('mochi', $1, '{messages}')", [GUILD]);
  const fake = await new FakeRest().start(); after(() => fake.stop());
  fake.handler = req => req.path === "/users/@me/channels" ? { body: { id: dm } }
    : req.path.includes("/members/") ? { body: { user: { id: OWNER }, roles: [] } } : undefined;
  const rest = new DiscordRest({ token: "test", baseUrl: fake.url });
  const consent = await publicServers(db, "mochi", origin);
  const make = (guild: string | null, channel: string, limiter: InstanceType<typeof SendLimiter>, replyTo?: string) => new DiscordBotHost({ directory, rest, applicationId: APP, publicConsent: consent, capabilities: { messages: true }, limiter,
    event: { kind: "message", bot: "mochi", guild, channel, user: { id: OWNER, name: "Ana" }, at: Date.now(), message: { id: snowflake(), content: "hi", mentionsBot: true, ...(replyTo ? { replyTo } : {}) } } });
  const sent = await make(GUILD, CHANNEL, new SendLimiter({ limit: 100 })).dm(OWNER, "hello");
  for (const replyTo of [sent.id, undefined, snowflake()]) {
    const limiter = new SendLimiter({ limit: 1 });
    await make(own, ownChannel, limiter).send(ownChannel, "owner budget");
    await make(null, dm, limiter, replyTo).send(dm, "public reply budget");
    await assert.rejects(make(null, dm, limiter, replyTo).send(dm, "public budget exhausted"), /minute|rate|at most|slow down/);
  }
});

test("final fixes: a page token from another site returns to the public page", async () => {
  const { links, get } = await fixture();
  const code = codeOf((await links.turnOn("mochi", OWNER)).url);
  const { addUrl } = await (await get(`/api/public-bots/${code}`)).json();
  for (const site of ["cross-site", "same-site", "none", ""]) {
    const response = await get(addUrl, { "sec-fetch-site": site });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), `/b/${code}`);
  }
  for (const headers of [undefined, { "sec-fetch-site": "same-origin" }]) {
    const response = await get(addUrl, headers);
    assert.equal(new URL(response.headers.get("location")!).origin, "https://discord.com");
  }
});

test("final fixes: a confirmation link from another site returns to the confirm page", async () => {
  const { links, get } = await fixture();
  const code = codeOf((await links.turnOn("mochi", OWNER)).url);
  // The confirm page: anyone can fetch it (bot code too), and its Continue link carries the marker.
  const page = await get(`/b/${code}/add?guild=${GUILD}`);
  const html = await page.text();
  const href = /href="([^"]*confirmed=[^"]*)"/.exec(html)?.[1]?.replaceAll("&amp;", "&");
  assert.ok(href, html);
  for (const site of ["cross-site", "same-site", "none"]) {
    const response = await get(href!, { "sec-fetch-site": site });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), `/b/${code}/add?guild=${GUILD}`, "back to the list, never straight to Discord");
  }
  const clicked = await get(href!, { "sec-fetch-site": "same-origin" });
  assert.equal(new URL(clicked.headers.get("location")!).origin, "https://discord.com");
});

const scheduled = { kind: "schedule", bot: "mochi", guild: null, channel: null, user: null, name: "tick", at: Date.now(), scheduledAt: Date.now(), firedAt: Date.now() } as const;

test("final fixes: private, disabled, blocked and own-app hosts do not probe public targets", async t => {
  for (const mode of ["private", "disabled", "blocked", "own-app"]) await t.test(mode, async () => {
    const { db, directory, links } = await fixture();
    if (mode !== "private") await links.turnOn("mochi", OWNER);
    if (mode === "disabled") await links.turnOff("mochi", OWNER, false);
    if (mode === "blocked") await links.turnOff("mochi", "team", false, true);
    const fake = await new FakeRest().start(); after(() => fake.stop());
    fake.handler = req => req.path === `/channels/${CHANNEL}` ? { body: { id: CHANNEL, guild_id: GUILD, type: 0 } } : undefined;
    const rest = new DiscordRest({ token: "test", baseUrl: fake.url });
    const versions = new Versions(db), metadata = await versions.releasedMetadata("mochi");
    const dispatcher = new Dispatcher({ db, versions, discord: { directory, rest, applicationId: APP, limiter: new SendLimiter() } } as never);
    const host = mode === "own-app"
      ? new DiscordBotHost({ directory, rest, applicationId: APP, ownApp: true, publicLinkOn: true, limiter: new SendLimiter(), event: scheduled })
      : (await dispatcher["discordHost"](scheduled, {}, [], new EventClock({ wallMs: 10_000 }), undefined, undefined, metadata?.hasOtherServers === true, metadata?.publicLinkOn === true)).host;
    const queries: string[] = [], query = db.query.bind(db);
    db.query = ((sql: string, ...args: unknown[]) => { queries.push(sql); return (query as Function)(sql, ...args); }) as typeof db.query;
    await host.send(CHANNEL, "scheduled send");
    await host.requirePublicChannelCapability("history", CHANNEL);
    assert.equal(fake.find("POST", `/channels/${CHANNEL}/messages`).length, 1);
    assert.equal(fake.find("GET", `/channels/${CHANNEL}`).length, 0, "no extra channel lookup");
    assert.deepEqual(queries.filter(sql => sql.includes("bot_public_servers")), [], "no public-server lookup");
    assert.deepEqual(queries.filter(sql => sql.includes("discord_created")), [], "no created-channel lookup");
  });
});

test("final fixes: released metadata reads whether the public link can gain servers", async () => {
  const { db, links } = await fixture(), versions = new Versions(db);
  assert.equal((await versions.releasedMetadata("mochi"))?.publicLinkOn, undefined);
  await links.turnOn("mochi", OWNER);
  assert.equal((await versions.releasedMetadata("mochi"))?.publicLinkOn, true);
  await links.turnOff("mochi", OWNER, false);
  assert.equal((await versions.releasedMetadata("mochi"))?.publicLinkOn, undefined);
  await db.query('update bot_public_links set "on" = true, blocked_at = now()');
  assert.equal((await versions.releasedMetadata("mochi"))?.publicLinkOn, undefined);
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1)", [GUILD]);
  assert.equal((await versions.releasedMetadata("mochi"))?.hasOtherServers, true);
});

test("final fixes: public target checks use known channel guilds before Discord", async t => {
  for (const known of ["event", "bot_channels", "binding", "created", "unknown"]) await t.test(known, async () => {
    const { db, directory, links } = await fixture();
    await links.turnOn("mochi", OWNER);
    const target = "200000000000000002";
    if (known === "bot_channels") await db.query("insert into bot_channels (channel, guild, name) values ($1, $2, 'logs')", [target, GUILD]);
    if (known === "binding") await directory.bind("mochi", GUILD, [CHANNEL, target]);
    if (known === "created") {
      await directory.startCreate("mochi", "logs", { guild: GUILD, parent: null, kind: "channel", name: "logs" });
      await directory.finishCreate("mochi", "logs", target);
    }
    const fake = await new FakeRest().start(); after(() => fake.stop());
    fake.handler = () => ({ body: { id: target, guild_id: GUILD, type: 0 } });
    const versions = new Versions(db), metadata = await versions.releasedMetadata("mochi");
    const dispatcher = new Dispatcher({ db, versions, discord: { directory, rest: new DiscordRest({ token: "test", baseUrl: fake.url }), applicationId: APP, limiter: new SendLimiter() } } as never);
    const event = { kind: "message", bot: "mochi", guild: GUILD, channel: CHANNEL, user: { id: OWNER, name: "Ana" }, at: Date.now(),
      message: { id: "600000000000000001", content: "hello", mentionsBot: true } } as const;
    const { host } = await dispatcher["discordHost"](event, {}, [], new EventClock({ wallMs: 10_000 }), undefined, undefined, metadata?.hasOtherServers === true, metadata?.publicLinkOn === true);
    await host.requirePublicChannelCapability("history", known === "event" ? CHANNEL : target);
    assert.equal(fake.find("GET", `/channels/${target}`).length, known === "unknown" ? 1 : 0);
  });
});

test("final fixes: probing a server before its public add does not cache permission to send", async () => {
  const { db, directory, links } = await fixture();
  await links.turnOn("mochi", OWNER);
  const versions = new Versions(db), metadata = await versions.releasedMetadata("mochi");
  const fake = await new FakeRest().start(); after(() => fake.stop());
  fake.handler = req => req.path === `/channels/${CHANNEL}` ? { body: { id: CHANNEL, guild_id: GUILD, type: 0 } } : undefined;
  const dispatcher = new Dispatcher({ db, versions, discord: { directory, rest: new DiscordRest({ token: "test", baseUrl: fake.url }), applicationId: APP, limiter: new SendLimiter() } } as never);
  const { host } = await dispatcher["discordHost"](scheduled, {}, [], new EventClock({ wallMs: 10_000 }), undefined, undefined, metadata?.hasOtherServers === true, metadata?.publicLinkOn === true);
  await host.requirePublicGuild(GUILD);
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1)", [GUILD]);
  await assert.rejects(host.send(CHANNEL, "must not send after the add"), /event in that same server/);
  await assert.rejects(host.requirePublicChannelCapability("history", CHANNEL), /event in that same server/);
  assert.equal(fake.find("POST", `/channels/${CHANNEL}/messages`).length, 0);
});

test("round 4: an event without a snapshot cannot read a new other server's recording", async () => {
  const { db, directory, links } = await fixture();
  await links.turnOn("mochi", OWNER);
  const { Dispatcher } = await import("../src/app/dispatcher.ts");
  const { DiscordBotHost, SendLimiter } = await import("../src/discord/host.ts");
  const event = { kind: "schedule", bot: "mochi", guild: null, channel: null, user: null, name: "tick", at: Date.now(), scheduledAt: Date.now(), firedAt: Date.now() } as const;
  const host = new DiscordBotHost({ directory, publicLinkOn: true, rest: new DiscordRest({ token: "test" }), applicationId: APP, limiter: new SendLimiter() , event });
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1)", [GUILD]);
  await db.query("insert into voice_recordings (id, bot, guild, channel, session, tracks, max_minutes) values ('recording', 'mochi', $1, $2, 'session', 'mixed', 60)", [GUILD, CHANNEL]);
  let fetched = false;
  const dispatcher = new Dispatcher({ db, voice: { recording: async () => { fetched = true; } } } as never);
  const voice = dispatcher["voiceHost"](event, { listen: true, recordVoice: true }, host, () => {}, async () => {});
  await assert.rejects(voice.record!.get("recording"), /event in that same server/);
  assert.equal(fetched, false);
});
