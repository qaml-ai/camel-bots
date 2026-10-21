// Adding people to servers end to end on a real node (Postgres, v8-exec), with Discord faked at its HTTP boundary: a
// bot under its own app sends its authorize link from a command, Discord's screen comes back to the install callback,
// the bot's `authorized` handler adds them to its server with their token (which it never sees), and the callback
// refuses a state it didn't sign, an expired one, and a declined screen.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { DiscordApps, LocalTokenVault } from "../src/discord/index.ts";
import { sealWith } from "../src/api/auth.ts";
import { FakeApps, FakeRest, ed25519, signRequest, snowflake, until } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const SHARED = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const ANA = { id: "300000000000000001", username: "ana", global_name: "Ana" };
const BO = { id: "300000000000000002", username: "bo", global_name: "Bo", avatar: null };
const SECRET = "own-client-secret-0123456789";
const SESSION_SECRET = "a-session-secret-of-at-least-32-characters";
const publicUrl = "https://bots.example";

const source = `
  import type { Bot, Manifest } from "camel-bots";
  export const manifest = { joinServers: true, commands: [{ name: "join", description: "Join our server" }] } satisfies Manifest;
  export default {
    async command(event, ctx) {
      const { url } = await ctx.discord.authorizeLink({ data: event.guild! });
      await ctx.reply(url);
    },
    async authorized(event, ctx) {
      const { added } = await ctx.discord.addToServer(event.data!, event.user.id);
      await ctx.discord.send("${CHANNEL}", "welcome " + event.user.name + " " + added + " " + JSON.stringify(event.scopes));
    },
  } satisfies Bot;`;

test("a gate bot's authorize link, Discord's screen, and the authorized handler adding them with a token it never sees", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const v8 = new V8Exec({ prespawn: 1 });
  const keys = ed25519();
  const fakes = new FakeApps();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await discord.stop();
  });
  const app = fakes.add({ owner: ANA.id, redirects: [`${publicUrl}/auth/install/callback`] });
  discord.handler = async req => {
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const form = new URLSearchParams(String(req.body));
      const [client, secret] = Buffer.from(String(req.headers.authorization).replace(/^Basic /, ""), "base64").toString().split(":");
      if (client !== app.id || secret !== SECRET) return { status: 401, body: { error: "invalid_client" } };
      if (form.get("grant_type") === "client_credentials") return { body: { access_token: "cc", token_type: "Bearer", scope: "identify" } };
      if (form.get("grant_type") === "authorization_code" && form.get("code") === "good-code") {
        return { body: { access_token: "bo-access", refresh_token: "bo-refresh", expires_in: 604800, scope: "identify guilds.join", token_type: "Bearer" } };
      }
      return { status: 400, body: { error: "invalid_grant" } };
    }
    if (req.method === "GET" && req.path === "/users/@me" && req.headers.authorization === "Bearer bo-access") return { body: BO };
    if (req.method === "PUT" && req.path === `/guilds/${GUILD}/members/${BO.id}`) return { status: 201, body: { user: BO, roles: [] } };
    const handled = await fakes.handle(req);
    if (handled) return handled;
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };

  const { pool } = await testDatabase();
  const vault = new LocalTokenVault(randomBytes(32));
  node = await createNode({
    node: "join-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: SHARED, publicKey: keys.publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "k", dailyUsd: 1, configureCredits: false },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: SESSION_SECRET, oauthBase: "https://discord.test" },
    apps: { vault },
  });
  await node.db.query("insert into users (id, name) values ($1, 'Ana') on conflict do nothing", [ANA.id]);
  const apps = new DiscordApps({ db: node.db, vault, publicUrl, sharedApplicationId: SHARED, apiBase: discord.url });
  await apps.connect(ANA.id, app.token);
  await apps.setClientSecret(ANA.id, app.id, SECRET);
  await node.directory.upsertBot({ id: "gate", name: "gate" });
  await node.db.query("insert into app_bots (bot, owner) values ('gate', $1) on conflict do nothing", [ANA.id]);
  await node.directory.setApp("gate", app.id);
  await node.directory.bind("gate", GUILD, [CHANNEL]);
  const { script, manifest } = await bundleBot({ "bot.ts": source }, "bot.ts", { pool: v8 });
  await node.release("gate", (await node.versions.create("gate", script, manifest)).version);

  // /join: the bot answers with its authorize link.
  const interaction = {
    id: snowflake(), application_id: app.id, type: 2, token: `token-${snowflake()}`, guild_id: GUILD, channel_id: CHANNEL, member: { user: ANA, roles: [], permissions: "0" },
    authorizing_integration_owners: { "0": GUILD }, data: { id: "600000000000000001", name: "join", type: 1 },
  };
  const body = JSON.stringify(interaction);
  const answered = await fetch(`${node.url}/interactions/${app.id}`, { method: "POST", headers: { "content-type": "application/json", ...signRequest(app.keys.privateKey, body) }, body });
  assert.equal(answered.status, 200);
  const replies = () => discord.find("PATCH", `/webhooks/${app.id}/${interaction.token}/messages/@original`);
  await until(() => replies().length === 1, 15_000);
  const link = new URL(replies()[0]!.body.content as string);
  assert.equal(link.searchParams.get("client_id"), app.id);
  assert.equal(link.searchParams.get("scope"), "identify guilds.join");
  assert.equal(link.searchParams.get("redirect_uri"), `${publicUrl}/auth/install/callback`);
  const state = link.searchParams.get("state")!;
  const back = (query: string) => fetch(`${node!.url}/auth/install/callback?${query}`, { redirect: "manual" });
  const added = () => discord.find("PUT", `/guilds/${GUILD}/members/${BO.id}`);

  // A state it didn't sign (changed, or signed with another secret): refused, nothing exchanged or run.
  const [payload] = state.split(".");
  const changed = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"));
  const forged = Buffer.from(JSON.stringify({ ...changed, b: "someone-else" })).toString("base64url");
  for (const bad of [`${forged}.${state.split(".")[1]}`, sealWith("another-secret-of-at-least-32-characters!", forged)]) {
    const response = await back(`code=good-code&state=${encodeURIComponent(bad)}`);
    assert.equal(response.status, 400);
  }
  // Expired (signed, but past its 30 minutes), or declined on Discord's screen: a page saying so.
  const expired = sealWith(SESSION_SECRET, Buffer.from(JSON.stringify({ ...changed, e: Date.now() - 1000 })).toString("base64url"));
  assert.match(await (await back(`code=good-code&state=${encodeURIComponent(expired)}`)).text(), /This link expired/);
  assert.match(await (await back(`error=access_denied&state=${encodeURIComponent(state)}`)).text(), /Not authorized/);
  assert.equal(discord.find("POST", "/oauth2/token").filter(req => new URLSearchParams(String(req.body)).get("grant_type") === "authorization_code").length, 0);
  // A code Discord refuses: the page says so.
  assert.match(await (await back(`code=bad-code&state=${encodeURIComponent(state)}`)).text(), /no longer valid/);
  assert.equal(added().length, 0);

  // Allowed: their tokens are kept sealed, and the bot's authorized handler adds them with the token, never seeing it.
  const done = await back(`code=good-code&state=${encodeURIComponent(state)}`);
  assert.equal(done.status, 200);
  const page = await done.text();
  assert.match(page, /all set/);
  assert.ok(!page.includes("bo-access"));
  await until(() => discord.find("POST", `/channels/${CHANNEL}/messages`).length === 1, 15_000);
  assert.equal(added().length, 1);
  assert.deepEqual(added()[0]!.body, { access_token: "bo-access" });
  assert.equal(added()[0]!.headers.authorization, `Bot ${app.token}`);
  assert.equal(discord.find("POST", `/channels/${CHANNEL}/messages`)[0]!.body.content, 'welcome Bo true ["identify","guilds.join"]');
  const { rows } = await node.db.query(`select * from bot_authorizations where bot = 'gate'`);
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes("bo-access") && !JSON.stringify(rows).includes("bo-refresh"));
  // Nothing the bot saw or logged has the token.
  const events = await node.db.query(`select e.*, p.payload from bot_events e left join bot_event_payloads p on p.event_id = e.id where e.bot = 'gate'`);
  const logs = await node.db.query(`select message from bot_logs where bot = 'gate'`);
  assert.ok(!JSON.stringify(events.rows).includes("bo-access") && !JSON.stringify(logs.rows).includes("bo-access"));
  assert.ok(events.rows.some(row => row.kind === "authorized" && row.ok === true), JSON.stringify(events.rows.map(row => [row.kind, row.ok, row.error])));
});
