// A bot's per-server profile on the camel app through the web API and camel-builder's set_bot_profile (behind the
// person's approval): owners only, image checks, the public picture, whose look a server shows and why, and what Discord
// is sent. A real node on Postgres, Discord faked at its HTTP boundary, camelRun at its API (tests/camelrun.ts).
import { ownerToolRouter } from "./owner-tools.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { LocalTokenVault, MADE_WITH_LINE, PROFILE_LIMITS } from "../src/discord/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeApps, FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000002";
const GENERAL = "200000000000000002";
const PLAYGROUND = "200000000000000003";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(200)]);
const png = (bytes: Buffer = PNG) => `data:image/png;base64,${bytes.toString("base64")}`;

test("a bot's server profile: owners only, checked images, a public picture, which bot's look a server shows and why, and set_bot_profile", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new V8Exec({ prespawn: 1 });
  const apps = new FakeApps();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  // camel without Change Nickname in the server: Discord refuses its name.
  let noNickname = false;
  discord.handler = async req => {
    const app = await apps.handle(req);
    if (app) return app;
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
      return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
    }
    const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    // Ana is the server's owner; Bo has no say over it.
    if (req.path === "/users/@me/guilds" && user) return { body: [{ id: GUILD, name: "Test server", icon: null, owner: user === "ana", permissions: user === "ana" ? "8" : "0" }] };
    if (req.path === `/guilds/${GUILD}/channels`) return { body: [{ id: GENERAL, name: "general", type: 0, position: 0 }, { id: PLAYGROUND, name: "playground", type: 0, position: 1 }] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    if (req.method === "PATCH" && req.path === `/guilds/${GUILD}/members/@me`) {
      if (noNickname && "nick" in req.body) return { status: 403, body: { message: "Missing Permissions", code: 50013 } };
      return { body: { nick: req.body.nick ?? null, roles: [] } };
    }
    return undefined;
  };
  const { pool } = await testDatabase();
  const db = pool();
  node = await createNode({
    node: "profile-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
    // The test applies due servers itself.
    serverProfilesTickMs: 3600_000,
  });
  const base = node.url;
  camelRun.serveTools(request => fetch(`${base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
  const signIn = (user: keyof typeof USERS) => signInAt(base, user);
  const [ana, bo] = [await signIn("ana"), await signIn("bo")];
  const api = async (cookie: string, method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };
  const apply = async () => {
    await db.query("update guild_bot_profiles set due_at = now() where due_at is not null");
    while (await node!.serverProfiles!.runDue()) await db.query("update guild_bot_profiles set due_at = now() where due_at is not null and attempts = 0");
  };
  const patches = () => discord.find("PATCH", `/guilds/${GUILD}/members/@me`).map(req => req.body);

  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Test server', true)", [GUILD]);
  const dice = (await api(ana, "POST", "/api/bots", { name: "dice", description: "Rolls dice", avatarEmoji: "🎲" })).body.id as string;
  const quiz = (await api(bo, "POST", "/api/bots", { name: "quiz", description: "Asks questions", avatarEmoji: "❓" })).body.id as string;

  // No profile yet, in no server.
  assert.deepEqual((await api(ana, "GET", `/api/bots/${dice}/profile`)).body, { profile: null, servers: [] });
  // Someone else's bot answers 404, as everywhere.
  for (const [method, json] of [["GET"], ["PUT", { bio: "x" }], ["DELETE"]] as Array<[string, unknown?]>) {
    assert.equal((await api(bo, method, `/api/bots/${dice}/profile`, json)).status, 404, method);
  }
  // Checked before anything is saved: the type its bytes say, the size, camel's own name, a token.
  const refused = async (json: unknown) => { const answer = await api(ana, "PUT", `/api/bots/${dice}/profile`, json); return [answer.status, answer.body.error.code]; };
  assert.deepEqual(await refused({ avatar: `data:image/webp;base64,${randomBytes(30).toString("base64")}` }), [400, "invalid_image"]);
  assert.deepEqual(await refused({ avatar: png().replace("image/png", "image/gif") }), [400, "invalid_image"]);
  assert.deepEqual(await refused({ banner: png(Buffer.concat([PNG, Buffer.alloc(PROFILE_LIMITS.imageBytes)])) }), [413, "image_too_large"]);
  assert.deepEqual(await refused({ displayName: "Camel" }), [400, "known_name"]);
  // A popular bot's name is refused, in plain words (src/shared/known-names.ts).
  const carl = await api(ana, "PUT", `/api/bots/${dice}/profile`, { displayName: "Carl Bot" });
  assert.deepEqual([carl.status, carl.body.error.code, carl.body.error.message],
    [400, "known_name", "Carl Bot is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one."]);
  assert.deepEqual(await refused({ bio: `my token ${Buffer.from("700000000000000099").toString("base64url")}.GaBcDe.${"x".repeat(31)}` }), [400, "token_in_text"]);
  assert.deepEqual(await refused({ displayName: "x".repeat(33) }), [400, "invalid_request"]);
  // A known name the profile has already (saved before the list had it) stays, sent again with the rest; a new one
  // like it doesn't.
  await db.query("insert into bot_profiles (bot, display_name, set_by) values ($1, 'Dyno', $2)", [dice, USERS.ana.id]);
  const kept = await api(ana, "PUT", `/api/bots/${dice}/profile`, { displayName: "Dyno", bio: "Rolls dice." });
  assert.deepEqual([kept.status, kept.body.profile?.displayName], [200, "Dyno"]);
  assert.deepEqual(await refused({ displayName: "dyno bot" }), [400, "known_name"]);
  await db.query("delete from bot_profiles where bot = $1", [dice]);
  // 150 characters, plus the made-with line Camel adds at the end.
  const long = await api(ana, "PUT", `/api/bots/${dice}/profile`, { bio: "x".repeat(151) });
  assert.deepEqual([long.status, long.body.error.message], [400, `About me fits 150 characters, plus the line Camel adds at the end: "${MADE_WITH_LINE}". This one has 151: cut 1.`]);
  assert.equal((await api(ana, "GET", `/api/bots/${dice}/profile`)).body.profile, null);

  // Saved: its picture is public, by its hash, and cached for good.
  const saved = await api(ana, "PUT", `/api/bots/${dice}/profile`, { displayName: "Dice Goblin", bio: "Rolls dice.", avatar: png() });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const { avatarUrl } = saved.body.profile;
  assert.deepEqual({ ...saved.body.profile, updatedAt: undefined }, { displayName: "Dice Goblin", bio: "Rolls dice.", avatarUrl, bannerUrl: null, updatedAt: undefined });
  const served = await fetch(`${base}${avatarUrl}`);
  assert.deepEqual([served.status, served.headers.get("content-type"), served.headers.get("cache-control"), served.headers.get("x-content-type-options")],
    [200, "image/png", "public, max-age=31536000, immutable", "nosniff"]);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG);
  assert.equal((await fetch(`${base}/bot-pictures/${dice}/${"0".repeat(32)}`)).status, 404);
  // Who set it is kept, for moderation.
  assert.equal((await db.query("select set_by from bot_profiles where bot = $1", [dice])).rows[0].set_by, USERS.ana.id);

  // Into a server: the first camel bot there with a profile is its identity, so camel looks like it there.
  assert.equal((await api(ana, "POST", `/api/bots/${dice}/release`, {})).status, 200);
  assert.equal((await api(ana, "POST", `/api/bots/${dice}/bindings`, { guildId: GUILD, channelId: GENERAL })).status, 201);
  await apply();
  // The bio with the made-with line after it; the profile keeps it as written.
  assert.deepEqual(patches(), [{ nick: "Dice Goblin", avatar: png(), bio: `Rolls dice.\n\n${MADE_WITH_LINE}` }]);
  assert.equal((await api(ana, "GET", `/api/bots/${dice}/profile`)).body.profile.bio, "Rolls dice.");
  const servers = (await api(ana, "GET", `/api/bots/${dice}/profile`)).body.servers;
  assert.deepEqual(servers.map((server: { guildName: string; identity: { name: string } | null; state: string; others: unknown[] }) => [server.guildName, server.identity?.name, server.state, server.others]),
    [["Test server", "dice", "applied", []]]);

  // Bo adds quiz there (he can't add from the web without Manage Server; /camel add in the channel does it), with a
  // profile of his own: dice stays the identity, and quiz's page says so.
  await db.query("insert into discord_bindings (guild, bot, channels) values ($1, $2, $3)", [GUILD, quiz, [PLAYGROUND]]);
  assert.equal((await api(bo, "PUT", `/api/bots/${quiz}/profile`, { displayName: "Quiz Master" })).status, 200);
  await apply();
  assert.equal(patches().length, 1);
  const theirs = (await api(bo, "GET", `/api/bots/${quiz}/profile`)).body.servers[0];
  assert.equal(theirs.reason, "first");
  assert.equal(theirs.why, "it was added here before any other bot with a look");
  assert.deepEqual([theirs.identity.name, theirs.identity.mine, theirs.others.map((other: { name: string; mine: boolean }) => [other.name, other.mine])], ["dice", false, [["quiz", true]]]);
  // quiz isn't shown: its page says why, and what would change that. There is no choosing.
  assert.equal(theirs.notShown, "This bot shows as dice here, because dice was added here first. To show this bot's look here, dice's owner can remove its look, or someone who manages this server can remove dice. Or connect your own Discord app for this bot.");
  assert.equal((await api(ana, "PUT", `/api/guilds/${GUILD}/identity`, { botId: quiz })).status, 404);

  // A bot under its own app has its app's profile everywhere: no server profile.
  const own = apps.add({ username: "Pebble" });
  const app = (await api(ana, "POST", "/api/apps", { token: own.token })).body.id as string;
  const pebble = (await api(ana, "POST", "/api/bots", { appId: app, description: "Own app" })).body.id as string;
  const ownApp = await api(ana, "PUT", `/api/bots/${pebble}/profile`, { displayName: "Pebble" });
  assert.deepEqual([ownApp.status, ownApp.body.error.code], [409, "own_app"]);

  // camel-builder: set_bot_profile waits for the owner's approval, takes a picture file from its files, and says
  // what each server shows. Opened, the bot's draft is at /bot.
  const tools = `${publicUrl}/builder/mcp`;
  const routed = ownerToolRouter(db, camelRun, base, tools);
  const identity = { subject: USERS.ana.id, context: { builder: "user" }, agent: (await api(ana, "POST", "/api/builder/session")).body.agentId as string };
  const call = async (name: string, args: Record<string, unknown>, options: { key?: string; approvedBy?: Record<string, unknown> } = {}) => {
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, ...(options.key ? { _meta: { "agent-runtime/idempotencyKey": options.key } } : {}) } };
    const caller = await routed(name, args, identity);
    const request = options.approvedBy
      ? new Request(tools, {
        method: "POST", body: JSON.stringify(message),
        headers: {
          "content-type": "application/json", accept: "application/json, text/event-stream",
          authorization: `Bearer ${await camelRun.runtime.token(caller, tools, { claims: { approval: { input: `in_${randomBytes(4).toString("hex")}`, by: options.approvedBy, at: Date.now() } } })}`,
        },
      })
      : await camelRun.runtime.request(tools, message, caller);
    const result = (await (await fetch(`${base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit)).json()).result;
    if (result.resultType === "input_required") return { asked: true, value: null as any };
    const text = (result.content[0] as { text: string }).text;
    return { asked: false, value: result.isError ? text : JSON.parse(text) };
  };
  assert.equal((await call("open_bot", { bot: "dice" })).asked, false);
  const draft = (await db.query("select draft_volume from app_bots where bot = $1", [dice])).rows[0].draft_volume as string;
  const banner = Buffer.concat([Buffer.from("GIF89a"), randomBytes(40)]);
  camelRun.volumes.get(draft)!.files.set("/banner.gif", { content: banner, version: 1 });
  camelRun.volumes.get(draft)!.files.set("/notes.md", { content: Buffer.from("not an image"), version: 1 });
  assert.equal((await call("set_bot_profile", { bot: dice, banner: "/bot/banner.gif" }, { key: "p-1" })).asked, true);
  assert.match(String((await call("set_bot_profile", { bot: dice, banner: "/bot/banner.gif" }, { key: "p-1", approvedBy: { via: "api", from: USERS.bo.id } })).value), /needs the person's own approval/);
  assert.match(String((await call("set_bot_profile", { bot: dice, avatar: "/bot/notes.md" }, { key: "p-2", approvedBy: { via: "api", from: USERS.ana.id } })).value), /a PNG, JPEG or GIF image/);
  // Too big a file: its limit as people say it, and where it's shrunk to fit (#174's words).
  camelRun.volumes.get(draft)!.files.set("/huge.png", { content: Buffer.alloc(700 * 1024 + 1), version: 1 });
  assert.match(String((await call("set_bot_profile", { bot: dice, avatar: "/bot/huge.png" }, { key: "p-5", approvedBy: { via: "api", from: USERS.ana.id } })).value), /That picture is over 700 KB\. Upload it in Settings → Picture instead: it's shrunk to fit there\./);
  assert.ok(String((await call("set_bot_profile", { bot: dice, bio: "x".repeat(151) }, { key: "p-2b", approvedBy: { via: "api", from: USERS.ana.id } })).value)
    .endsWith(": " + `About me fits 150 characters, plus the line Camel adds at the end: "${MADE_WITH_LINE}". This one has 151: cut 1.`));
  // A bio saved before the line, too long for it now (until the next start cuts it): a new name alone still saves.
  const old = `${"Rolls every die you can name, ".repeat(6)}twice`;
  await db.query("update bot_profiles set bio = $2 where bot = $1", [dice, old]);
  const renamed = (await call("set_bot_profile", { bot: dice, displayName: "Dice Goblin" }, { key: "p-2c", approvedBy: { via: "api", from: USERS.ana.id } })).value;
  assert.deepEqual([renamed.profile?.displayName, renamed.profile?.bio], ["Dice Goblin", old]);
  // The web's form sends only what changed: the same with the API.
  assert.equal((await api(ana, "PUT", `/api/bots/${dice}/profile`, { displayName: "Dice Goblin" })).status, 200);
  const set = (await call("set_bot_profile", { bot: dice, banner: "/bot/banner.gif", bio: "" }, { key: "p-3", approvedBy: { via: "api", from: USERS.ana.id } })).value;
  assert.deepEqual([set.bot, set.profile.displayName, set.profile.bio, typeof set.profile.bannerUrl], [{ id: dice, name: "dice" }, "Dice Goblin", null, "string"]);
  assert.deepEqual([set.servers[0].identity.name, set.servers[0].others[0].name, set.servers[0].notShown], ["dice", "quiz", null]);
  assert.deepEqual(Buffer.from(await (await fetch(`${base}${set.profile.bannerUrl}`)).arrayBuffer()), banner);
  // A known name, approved, is refused in the same words, with no name suggested.
  assert.match(String((await call("set_bot_profile", { bot: dice, displayName: "MEE6" }, { key: "p-5", approvedBy: { via: "api", from: USERS.ana.id } })).value),
    /MEE6 is already a well-known Discord bot\. Discord's rules don't allow using another bot's name\. Pick a different one\.$/);
  await apply();
  // list_installs says whose look each server shows, and why.
  const why = servers[0].why as string;
  assert.deepEqual((await call("list_installs", { bot: "dice" })).value.bots[0].servers[0].look, { shows: "@dice", why, state: "applied" });
  // Cleared: the bot has none, and quiz, the next added with a look, shows; list_installs says why dice's doesn't.
  assert.equal((await call("set_bot_profile", { bot: dice, clear: true }, { key: "p-4", approvedBy: { via: "api", from: USERS.ana.id } })).value.profile, null);
  await apply();
  assert.deepEqual(patches().at(-1), { nick: "Quiz Master", avatar: null, banner: null });
  const look = (await call("list_installs", { bot: "dice" })).value.bots[0].servers[0].look;
  assert.deepEqual([look.shows, look.why, look.notShown],
    ["@quiz (someone else's)", "it was added here before any other bot with a look", "This bot shows as quiz here, because quiz was added here first. To show this bot's look here, quiz's owner can remove its look, or someone who manages this server can remove quiz. Or connect your own Discord app for this bot."]);
  // A look for dice again: added first, so it's dice's again. Deleting it takes its profile; quiz's shows.
  assert.equal((await api(ana, "PUT", `/api/bots/${dice}/profile`, { displayName: "Dice" })).status, 200);
  await apply();
  assert.deepEqual(patches().at(-1), { nick: "Dice" });
  // Without Change Nickname there: all of it but the name goes. The page and list_installs say only the name is missing,
  // with Discord's screen that grants it; once granted (its role updated), the name goes by itself.
  noNickname = true;
  assert.equal((await api(ana, "PUT", `/api/bots/${dice}/profile`, { displayName: "Dice!", bio: "Rolls." })).status, 200);
  await apply();
  assert.deepEqual(patches().slice(-2), [{ nick: "Dice!", bio: `Rolls.\n\n${MADE_WITH_LINE}` }, { bio: `Rolls.\n\n${MADE_WITH_LINE}` }]);
  const partial = (await api(ana, "GET", `/api/bots/${dice}/profile`)).body.servers[0];
  const nameRefused = "About me updated here, name not yet. Someone who manages this server needs to let camelBot change its nickname. Then the name updates on its own.";
  assert.deepEqual([partial.state, partial.error], ["partial", nameRefused]);
  const grant = new URL(partial.grantUrl);
  assert.deepEqual([grant.searchParams.get("client_id"), grant.searchParams.get("guild_id"), (BigInt(grant.searchParams.get("permissions")!) & (1n << 26n)) !== 0n], [APP, GUILD, true]);
  assert.deepEqual((await call("list_installs", { bot: "dice" })).value.bots[0].servers[0].look,
    { shows: "@dice", why: partial.why, state: "partial", error: nameRefused, grantUrl: partial.grantUrl });
  noNickname = false;
  await node!.directory.rolesChanged!(GUILD, { role: GUILD });
  await apply();
  assert.deepEqual(patches().at(-1), { nick: "Dice!" });
  assert.equal((await api(ana, "GET", `/api/bots/${dice}/profile`)).body.servers[0].state, "applied");
  assert.equal((await api(ana, "DELETE", `/api/bots/${dice}`)).status, 204);
  await apply();
  assert.deepEqual(patches().at(-1), { nick: "Quiz Master", bio: MADE_WITH_LINE });
  assert.equal((await db.query("select count(*)::int as n from bot_profiles where bot = $1", [dice])).rows[0].n, 0);
});
