import { managerFixture } from "./manager-fixture.ts";
// camel-builder's settings tools (src/api/builder.ts): create_bot (once per call), update_bot, reset_test_data, and the
// person's own Discord apps (list_apps, switch_app, enable_message_content, update_app_profile), each for the agent's
// own person only; and what waits for the person's approval (publish_bot, rollback_bot, delete_bot). A real node on
// Postgres, with Discord (and its apps) faked at its HTTP boundary and camelRun at its API and identity tokens
// (tests/camelrun.ts). Only the last test runs bot code (bundling a release), so only it needs v8-exec.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { Builder, resumeId, TEMPLATE_OWNER_ONLY, TEMPLATE_PAGE_ONLY, TEMPLATE_PAGES_THEN, TEMPLATE_PAGES_WHAT, TEMPLATE_UNDO_WHAT } from "../src/api/builder.ts";
import { Bots, TEMPLATE, type BotsDeps } from "../src/api/bots.ts";
import { assembleTemplate, readCatalog, templateFiles } from "../src/templates/assemble.ts";
import { DASHBOARD_NEXT } from "../src/templates/draft.ts";
import { PAGE_NOT_ASKED, PAGE_TAKEN_OUT } from "../src/templates/update.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { DiscordApps, DiscordRest, PgBotDirectory, LocalTokenVault, MADE_WITH_LINE, MAX_APPS_PER_OWNER } from "../src/discord/index.ts";
import { MadeWithOff } from "../src/app/made-with-off.ts";
import { storeUrl, type PaidCredits, type Wallet } from "../src/app/credit-skus.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeApps, FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { HEAVY_REFUSED } from "./templates-pages-rig.ts";

/** bot.ts as the templates make it for a bot of dice alone (with the ui export, should dice have a page). */
const DICE_BOT = (await assembleTemplate(["dice"])).files["bot.ts"];

const APP = "500000000000000001";
const GUILD = "100000000000000002";
const CHANNEL = "200000000000000002";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new LocalWorkerdExec();
const apps = new FakeApps();
// Discord misbehaving, when a test says so: slow to take an app's commands, refusing them, or limiting renames.
const trouble = { slowCommands: 0, refuseCommands: false, limitRenames: false };
discord.handler = async req => {
  if (/^\/applications\/\d+\/commands$/.test(req.path.split("?")[0])) {
    if (trouble.slowCommands) await new Promise(resolve => setTimeout(resolve, trouble.slowCommands));
    if (trouble.refuseCommands) return { status: 400, body: { code: 50035, message: "Invalid Form Body" } };
  }
  if (trouble.limitRenames && req.method === "PATCH" && req.path === "/users/@me") return { status: 429, headers: { "retry-after": "1200" }, body: { message: "You are being rate limited.", retry_after: 1200, global: false } };
  const app = await apps.handle(req);
  if (app) return app;
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
    return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
  }
  const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
  if (req.path === "/users/@me" && user) return { body: USERS[user] };
  if (req.path === "/users/@me/guilds" && user) return { body: [{ id: GUILD, name: "Test server", icon: null, owner: true, permissions: "8" }] };
  if (req.path === `/guilds/${GUILD}/channels`) return { body: [{ id: CHANNEL, name: "general", type: 0, position: 0 }] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const { pool } = await testDatabase();
const db = pool();
const voiceQueries: URL[] = [];
let voiceLookupDown = false;
const voiceFixture = { provider: "elevenlabs", id: "cat_voice", name: "Cat", description: "fun ".repeat(100), previewUrl: "https://example.com/cat.mp3", publicOwnerId: "owner", labels: {}, category: "professional" };
const node: BotsNode = await createNode({
  node: "tools-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: async (url, init) => {
    if (new URL(String(url)).pathname === "/v1/voices/search") {
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${camelRun.apiKey}`);
      voiceQueries.push(new URL(String(url)));
      if (voiceLookupDown) return Response.json({ error: "offline" }, { status: 502 });
      return Response.json({ voices: [voiceFixture] });
    }
    return camelRun.fetch(url, init);
  } },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  apps: { vault: new LocalTokenVault(randomBytes(32)) },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

const signIn = (user: keyof typeof USERS) => signInAt(node.url, user);
const [ana, bo] = [await signIn("ana"), await signIn("bo")];
const api = async (cookie: string, method: string, path: string, json?: unknown) => {
  const response = await fetch(`${node.url}${path}`, {
    method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};

// The tools, as camelRun calls them: an identity token for the agent, and the call's idempotency key in _meta.
type Identity = { subject: string; context: Record<string, unknown>; agent: string; rootAgentId?: string; parentAgentId?: string };
const tools = `${publicUrl}/builder/mcp`;
const mcp = camelRun.recorded(request => fetch(`${node.url}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
const agentOf = async (cookie: string, user: keyof typeof USERS): Promise<Identity> =>
  ({ subject: USERS[user].id, context: { builder: "user" }, agent: (await api(cookie, "POST", "/api/builder/session")).body.agentId });
const asAna = await agentOf(ana, "ana");
const asBo = await agentOf(bo, "bo");
// `approvedBy`: the person camelRun says approved the call, as the approval claim in its identity token; `request`, the
// run it was made in.
const tool = async (name: string, args: Record<string, unknown>, options: { as?: Identity; key?: string; approvedBy?: Record<string, unknown>; request?: string; manager?: boolean } = {}) => {
  const params = { name, arguments: args, ...(options.key ? { _meta: { "agent-runtime/idempotencyKey": options.key } } : {}) };
  const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params };
  let as = options.as ?? asAna;
  if (options.manager) {
    const { rows: [opened] } = await db.query("select open_bot from builder_agents where owner = $1", [as.subject]);
    const fixture = await managerFixture(db, camelRun, as, opened.open_bot);
    as = fixture.identity;
    options = { ...options, request: fixture.request };
  }
  const request = options.approvedBy || options.request
    ? new Request(tools, {
      method: "POST", body: JSON.stringify(message),
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        authorization: `Bearer ${await camelRun.runtime.token(as, tools, { claims: { ...(options.approvedBy ? { approval: { input: `in_${randomBytes(4).toString("hex")}`, by: options.approvedBy, at: Date.now() } } : {}), ...(options.request ? { req: options.request } : {}) } })}`,
      },
    })
    : await camelRun.runtime.request(tools, message, as);
  const result = (await (await mcp(request)).json()).result;
  if (result.resultType === "input_required") return { error: false, inputRequired: result.inputRequests, value: null };
  const text = (result.content[0] as { text: string }).text;
  return { error: result.isError === true, value: result.isError ? text : JSON.parse(text) };
};
const named = async (bot: string) => (await api(ana, "GET", `/api/bots/${bot}`)).body;
const mountedAt = async (agent: string) => camelRun.agent(agent)!.mounts.find(mount => mount.path === "/bot")?.volumeId;
const draftVolume = async (bot: string) => (await db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0].draft_volume;

let dice = "";
let pebble = "";
const pebbleApp = apps.add({ username: "Pebble", owner: USERS.ana.id });

/** open_bot's and create_bot's testServer for a bot in no server (docs/test-server-copy.md). */
const MADE_UP = { madeUp: true, next: "A bot for one server: pick_test_server once, before writing code." };

test("create_bot: on the camel app by name, or under the person's own app; opened at once; once per call", async () => {
  // What calls kept is let go after two days.
  await db.query("insert into builder_calls (key, owner, tool, claim, result, created_at) values ('old:1', $1, 'create_bot', 'x', '{}', now() - interval '49 hours')", [USERS.ana.id]);
  const made = await tool("create_bot", { description: "Rolls dice", name: "Dice Roller", emoji: "🎲" }, { key: "call-1" });
  assert.equal(made.error, false, made.value);
  dice = made.value.bot.id;
  assert.deepEqual({ ...made.value, bot: undefined }, { bot: undefined, created: true, emoji: "🎲", opened: true, files: ["bot.ts"], notes: null, status: "draft", app: null, testServer: MADE_UP,
    inDiscord: { opens: false, app: "camelBot", nothingToSetUp: true, firstPage: null, pages: "none: it needs a page first (work_on_bot)", camelBotOff: true } });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await db.query("select count(*)::int as n from builder_calls where key = 'old:1'")).rows[0].n, 0);
  assert.equal(made.value.bot.name, "dice-roller");
  assert.equal(await mountedAt(asAna.agent), await draftVolume(dice));
  assert.equal((await db.query("select open_bot from builder_agents where owner = $1", [USERS.ana.id])).rows[0].open_bot, dice);
  assert.equal((await named(dice)).description, "Rolls dice");

  // Called again with the same key (camelRun after a lost connection), even twice at once: the same bot, not another.
  const again = await Promise.all([tool("create_bot", { description: "Rolls dice", name: "Dice Roller" }, { key: "call-1" }), tool("create_bot", { description: "Rolls dice", name: "Dice Roller" }, { key: "call-1" })]);
  assert.deepEqual(again.map(answer => answer.value.bot.id), [dice, dice]);
  assert.equal((await api(ana, "GET", "/api/bots")).body.length, 1);
  // What it keeps is small: the bot, not what it showed (files, notes).
  assert.deepEqual((await db.query("select tool, owner, result from builder_calls")).rows, [{ tool: "create_bot", owner: USERS.ana.id, result: { bot: { id: dice, name: "dice-roller" }, emoji: "🎲", app: null } }]);
  // Another call: the name is taken now. A call that failed leaves nothing behind: tried again, it runs again.
  assert.match((await tool("create_bot", { description: "More dice", name: "dice-roller" }, { key: "call-2" })).value, /already have a bot called dice-roller/);
  assert.equal((await db.query("select count(*)::int as n from builder_calls")).rows[0].n, 1);
  // A claim whose attempt died (nothing kept, long ago) is taken over, by one of two calls that come at once.
  await db.query("insert into builder_calls (key, owner, tool, claim, created_at) values ($1, $2, 'create_bot', 'dead', now() - interval '1 hour')", [`${asAna.agent}:call-stale`, USERS.ana.id]);
  const stale = await Promise.all([1, 2].map(() => tool("create_bot", { description: "Flips coins", name: "coins" }, { key: "call-stale" })));
  assert.deepEqual(stale.map(answer => [answer.error, answer.value.bot?.name]), [[false, "coins"], [false, "coins"]]);
  assert.equal(stale[0].value.bot.id, stale[1].value.bot.id);
  assert.equal((await db.query("select result->'bot'->>'name' as name from builder_calls where key = $1", [`${asAna.agent}:call-stale`])).rows[0].name, "coins");
  assert.equal((await api(ana, "DELETE", `/api/bots/${stale[0].value.bot.id}`)).status, 204);
  // A key another tool's call has: refused at once, not waited on.
  await db.query("insert into builder_calls (key, owner, tool, claim, result) values ($1, $2, 'publish_bot', 'x', '{}')", [`${asAna.agent}:call-other`, USERS.ana.id]);
  assert.match((await tool("create_bot", { description: "x", name: "other" }, { key: "call-other" })).value, /This call's key is another call's/);

  // Made, but not opened (camelRun too slow to mount its draft): kept as made, and answered so, never made twice.
  camelRun.delay((method, path) => method === "PUT" && path.endsWith("/mounts") ? 5_500 : 0);
  let half: { error: boolean; value: any };
  try { half = await tool("create_bot", { description: "Half done", name: "half" }, { key: "call-half" }); }
  finally { camelRun.delay(() => 0); }
  assert.deepEqual([half.error, half.value.created, half.value.opened, half.value.bot.name], [false, true, false, "half"]);
  assert.match(half.value.openError, /camelRun didn't answer \(in 5 s\).*open it with open_bot/);
  const halfAgain = await tool("create_bot", { description: "Half done", name: "half" }, { key: "call-half" });
  assert.deepEqual([halfAgain.value.bot, halfAgain.value.opened], [half.value.bot, true]);
  assert.equal((await api(ana, "DELETE", `/api/bots/${half.value.bot.id}`)).status, 204);

  // The arguments, by the tool's names.
  assert.match((await tool("create_bot", { description: "x", name: "Bad Name!" })).value, /^Error: name: 1-32 letters, digits, - or _/);
  assert.match((await tool("create_bot", { description: "x", name: "Carl Bot" })).value, /carl-bot is already a well-known Discord bot\. .*Pick a different one\.$/);
  assert.match((await tool("create_bot", { description: "x", name: "ok", emoji: "" })).value, /^Error: emoji: /);
  // A name (or "camel") in `app`: GLM 5.3 Flash resent this call hundreds of times while the error only said what app
  // is, and DeepSeek 1017 17 times once it said the fix (#361). So it is taken as meant: a bot on camel's app.
  const fix = /^Error: app is the id of one of the person's own Discord apps \(list_apps\)\. For a bot on camel's app, leave app out and pass name: /.source;
  const glm = await tool("create_bot", { description: "Rolls dice and flips coins with /roll and /coin", emoji: "🎲", app: "dicey" });
  assert.equal(glm.error, false, glm.value);
  assert.deepEqual([glm.value.bot.name, glm.value.app, glm.value.opened], ["dicey", null, true]);
  assert.match(glm.value.read, /"dicey" is none: this bot is on camel's app, named dicey$/);
  assert.match((await tool("create_bot", { description: "x", app: "Not A Name!" })).value, new RegExp(`${fix}"<its name>"$`));
  // A placeholder in `app` and no name: the call lost its name, so it is named from its description.
  const placeholder = await tool("create_bot", { description: "Counts votes in polls", app: "camel" });
  assert.deepEqual([placeholder.error, placeholder.value.bot?.name, placeholder.value.app], [false, "counts-votes-polls", null]);
  assert.match(placeholder.value.read, /no name or app was given/);
  const greeter = await tool("create_bot", { description: "Greets", name: "greeter", app: "camel" });
  assert.deepEqual([greeter.error, greeter.value.bot?.name, greeter.value.read], [false, "greeter", undefined]);
  const waver = await tool("create_bot", { description: "Waves", name: "waver", app: "wavy" });
  assert.deepEqual([waver.error, waver.value.bot?.name], [false, "waver"]);
  assert.match(waver.value.read, /"wavy" is none: this bot is on camel's app$/);
  for (const made of [glm, greeter, waver, placeholder]) assert.equal((await api(ana, "DELETE", `/api/bots/${made.value.bot.id}`)).status, 204);

  // Under the person's own app: named after it. Discord is slow to take its commands, and camelRun calls again
  // meanwhile: that call waits for the first, and answers as it does.
  assert.equal((await api(ana, "POST", "/api/apps", { token: pebbleApp.token })).status, 200);
  trouble.slowCommands = 600;
  const started = Date.now();
  let owns: Array<{ error: boolean; value: any }>;
  try {
    const first = tool("create_bot", { description: "A pebble", app: pebbleApp.id }, { key: "call-3" });
    await new Promise(resolve => setTimeout(resolve, 150));
    owns = await Promise.all([first, tool("create_bot", { description: "A pebble", app: pebbleApp.id }, { key: "call-3" })]);
  } finally { trouble.slowCommands = 0; }
  assert.ok(Date.now() - started >= 600);
  const own = owns[0];
  assert.equal(own.error, false, own.value);
  assert.deepEqual(owns[1].value.bot, own.value.bot);
  pebble = own.value.bot.id;
  assert.deepEqual([own.value.bot.name, own.value.app], ["pebble", { id: pebbleApp.id, name: "Pebble", status: "ready", messages: "connecting" }]);
  assert.equal(await mountedAt(asAna.agent), await draftVolume(pebble));
  // A camel bot now runs under the app: its About me on Discord ends with the made-with line (it had none: the line alone).
  assert.equal(pebbleApp.description, MADE_WITH_LINE);
  // An app that runs a bot already, or someone else's: refused.
  // The bot it runs is named, with what to do instead: "move that one back first" was resent to create_bot (#361's kin).
  const runs = new RegExp(`^Error: Pebble runs @pebble \\(${pebble}\\) already, and an app runs one bot\\. To change @pebble, open_bot it\\. .*Don't call create_bot with this app again\\.$`);
  assert.match((await tool("create_bot", { description: "x", app: pebbleApp.id })).value, runs);
  // The app's name in `app` is that app.
  assert.match((await tool("create_bot", { description: "x", app: "pebble" })).value, runs);
  const bosApp = apps.add({ username: "Bo App", owner: USERS.bo.id });
  assert.equal((await api(bo, "POST", "/api/apps", { token: bosApp.token })).status, 200);
  assert.match((await tool("create_bot", { description: "x", app: bosApp.id })).value, /No such Discord application/);
});

test("create_bot without name or app: on the camel app, named from its description, and the answer says so", async () => {
  const made = await tool("create_bot", { description: "Rolls the dice for a tabletop game", emoji: "🎲" }, { key: "call-noname-1" });
  assert.equal(made.error, false, String(made.value));
  assert.equal(made.value.bot.name, "rolls-dice-tabletop");
  assert.match(made.value.read, /no name or app was given: it is on camel's app, named rolls-dice-tabletop/);
  const again = await tool("create_bot", { description: "Rolls the dice for a tabletop game" }, { key: "call-noname-2" });
  assert.equal(again.value.bot.name, "rolls-dice-tabletop-2", "a name the person has is not taken twice");
  for (const bot of [made.value.bot.id, again.value.bot.id]) await db.query("delete from app_bots where bot = $1", [bot]);
});

test("the same error from one tool three times in a row says to stop resending the call", async () => {
  const errors = [];
  for (let at = 0; at < 4; at++) errors.push((await tool("update_bot", { bot: "b0000000000000000", emoji: "🎲" })).value as string);
  assert.doesNotMatch(errors[1], /in a row/);
  assert.match(errors[2], /This exact call has now failed 3 times in a row with this error/);
  assert.match(errors[3], /failed 4 times in a row/);
  assert.equal(errors[2].split("\n\n")[0], errors[0], "after the tool's own words");
});

test("update_bot: name, emoji, description, pause; under its own app a new name renames the app, and the bot follows", async () => {
  const renamed = (await tool("update_bot", { bot: "dice-roller", name: "Dicey", emoji: "🎯", description: "Rolls any dice" })).value;
  assert.deepEqual(renamed, { bot: { id: dice, name: "dicey" }, changed: ["name", "emoji", "description"], renamedFrom: "dice-roller", emoji: "🎯", description: "Rolls any dice", voice: "rachel", status: "draft", app: null });
  // Its voice in voice calls: one of the list (its Settings → Voice), else refused saying which.
  const voiced = (await tool("update_bot", { bot: "dicey", voice: "george" })).value as { changed: string[]; voice: string };
  assert.deepEqual([voiced.changed, voiced.voice], [["voice"], "george"]);
  assert.match((await tool("update_bot", { bot: "dicey", voice: "darth" })).value, /voice: one of rachel, aria/);
  assert.equal((await tool("update_bot", { bot: "dicey", paused: true })).value.status, "paused");
  assert.equal((await tool("update_bot", { bot: "dicey", paused: false })).value.status, "draft");
  assert.match((await tool("update_bot", { bot: "dicey", name: "pebble" })).value, /already have a bot called pebble/);
  assert.match((await tool("update_bot", { bot: "dicey" })).value, /Nothing to change/);
  // A known bot's name is refused in the API's words, with no name suggested: on the camel app, and under its own app
  // before Discord is asked.
  assert.match((await tool("update_bot", { bot: "dicey", name: "Dank Memer" })).value,
    /dank-memer is already a well-known Discord bot\. Discord's rules don't allow using another bot's name\. Pick a different one\.$/);
  assert.match((await tool("update_bot", { bot: "pebble", name: "MEE6" })).value, /MEE6 is already a well-known Discord bot\. .*Pick a different one\.$/);
  assert.equal(pebbleApp.username, "Pebble");

  pebbleApp.description = "A pebble";
  const own = (await tool("update_bot", { bot: "pebble", name: "Pebble Rock" })).value;
  assert.deepEqual([own.bot, own.renamedFrom, own.app], [{ id: pebble, name: "pebble-rock" }, "pebble", { id: pebbleApp.id, name: "Pebble Rock" }]);
  assert.equal(pebbleApp.username, "Pebble Rock");
  // A rename saves the app's profile: its About me gets the made-with line, if it hadn't it.
  assert.equal(pebbleApp.description, `A pebble\n\n${MADE_WITH_LINE}`);
  // Discord limiting renames comes back plainly, and nothing changed.
  trouble.limitRenames = true;
  try { assert.match((await tool("update_bot", { bot: "pebble-rock", name: "Pebble Stone" })).value, /limiting changes to this bot's name \(names can change about twice an hour\)\. Try again in 20 minutes/); }
  finally { trouble.limitRenames = false; }
  assert.equal((await named(pebble)).name, "pebble-rock");
  // bo's agent reaches none of ana's bots.
  assert.match((await tool("update_bot", { bot: dice, paused: true }, { as: asBo })).value, /No bot .* among this person's bots/);
  assert.equal((await named(dice)).status, "draft");
});

test("own apps: listed with their bots; a bot switched onto one (renamed, with the servers to add it to) and back", async () => {
  const diceyApp = apps.add({ username: "Dicey Bot", owner: USERS.ana.id, flags: 0, description: "Rolls dice." });
  assert.equal((await api(ana, "POST", "/api/apps", { token: diceyApp.token })).status, 200);
  const listed = (await tool("list_apps", {})).value.apps;
  assert.deepEqual(listed.map((app: { id: string; name: string; status: string; messageContent: boolean; bot: unknown }) => [app.id, app.name, app.status, app.messageContent, app.bot]).sort(),
    [[pebbleApp.id, "Pebble Rock", "ready", true, { id: pebble, name: "pebble-rock" }], [diceyApp.id, "Dicey Bot", "ready", false, null]].sort());
  for (const app of listed) {
    const invite = new URL(app.installUrl);
    assert.equal(invite.searchParams.get("client_id"), app.id);
    assert.equal(invite.searchParams.has("guild_id"), false);
    assert.ok(invite.searchParams.get("scope")?.includes("bot"));
    if (app.bot) {
      const response = await api(ana, "GET", `/api/apps/${app.id}`);
      assert.equal(app.installUrl, response.body.installUrl);
    }
  }
  assert.deepEqual((await tool("list_apps", {}, { as: asBo })).value.apps.map((app: { name: string }) => app.name), ["Bo App"]);

  // dicey is in a channel of a server its new app isn't in yet.
  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Test server', true) on conflict (guild) do update set installed = true", [GUILD]);
  assert.equal((await api(ana, "POST", `/api/bots/${dice}/bindings`, { guildId: GUILD, channelId: CHANNEL })).status, 201);
  const moved = (await tool("switch_app", { bot: "dicey", app: diceyApp.id })).value;
  assert.deepEqual({ ...moved, needsAdding: undefined }, { bot: { id: dice, name: "dicey-bot" }, renamedFrom: "dicey", app: { id: diceyApp.id, name: "Dicey Bot", status: "ready" }, needsAdding: undefined });
  assert.deepEqual(moved.needsAdding.map((server: { guildId: string; guildName: string }) => [server.guildId, server.guildName]), [[GUILD, "Test server"]]);
  // Moved onto it: its About me gets the made-with line, its owner's text kept.
  assert.equal(diceyApp.description, `Rolls dice.\n\n${MADE_WITH_LINE}`);
  const link = new URL(moved.needsAdding[0].installUrl);
  assert.deepEqual([link.searchParams.get("client_id"), link.searchParams.get("guild_id")], [diceyApp.id, GUILD]);
  // Once the app is in that server, nothing to add.
  diceyApp.guilds = [{ id: GUILD, name: "Test server" }];
  assert.deepEqual((await tool("switch_app", { bot: "dicey-bot", app: diceyApp.id })).value.needsAdding, []);
  // An app that runs another bot: refused.
  assert.match((await tool("switch_app", { bot: "dicey-bot", app: pebbleApp.id })).value, /already runs another bot/);
  // Back on the camel app it keeps its name; camel is in that server.
  const back = (await tool("switch_app", { bot: "dicey-bot", app: null })).value;
  assert.deepEqual(back, { bot: { id: dice, name: "dicey-bot" }, app: null, needsAdding: [] });
  // No camel bot runs under the app now: its made-with line goes, the owner's text stays.
  assert.equal(diceyApp.description, "Rolls dice.");
  // Discord refusing its commands under the app: the move stands, and the answer says so (moving it there again retries).
  trouble.refuseCommands = true;
  let partly: { error: boolean; value: any };
  try { partly = await tool("switch_app", { bot: "dicey-bot", app: diceyApp.id }); }
  finally { trouble.refuseCommands = false; }
  assert.deepEqual([partly.error, partly.value.app?.id], [false, diceyApp.id]);
  assert.equal(partly.value.incomplete, "The bot moved, but its Discord app didn't take its commands. Discord said: Invalid Form Body. Move it there again to retry.");
  assert.equal((await tool("switch_app", { bot: "dicey-bot", app: diceyApp.id })).value.incomplete, undefined);
  assert.equal((await tool("switch_app", { bot: "dicey-bot", app: null })).value.app, null);
  assert.match((await tool("switch_app", { bot: "dicey-bot", app: "not-an-id" })).value, /^Error: app: a Discord id/);

  // Across people: bo's agent reaches none of ana's bots, and ana's none of bo's apps.
  const bosApp = [...apps.apps.values()].find(app => app.username === "Bo App")!;
  assert.match((await tool("switch_app", { bot: dice, app: null }, { as: asBo })).value, /No bot .* among this person's bots/);
  assert.match((await tool("switch_app", { bot: "dicey-bot", app: bosApp.id })).value, /No such Discord application/);
  assert.match((await tool("enable_message_content", { bot: dice }, { as: asBo })).value, /No bot .* among this person's bots/);
  assert.match((await tool("update_app_profile", { bot: pebble, description: "mine now" }, { as: asBo })).value, /No bot .* among this person's bots/);
  assert.match((await tool("update_app_profile", { app: pebbleApp.id, description: "mine now" }, { as: asBo })).value, /No Discord app .* among this person's apps/);
  assert.match((await tool("update_app_profile", { app: bosApp.id, description: "mine now" })).value, /No Discord app .* among this person's apps/);
  assert.equal(bosApp.description, "");

  // Message Content, on the bot's own app or one named; the camel app's bots have it.
  assert.match((await tool("enable_message_content", { bot: "dicey-bot" })).value, /runs on Camel's app, which has Message Content already/);
  const content = (await tool("enable_message_content", { app: diceyApp.id })).value;
  assert.deepEqual([content.app.id, content.app.messageContent], [diceyApp.id, true]);
  assert.match((await tool("enable_message_content", { bot: "dicey-bot", app: diceyApp.id })).value, /not both/);
  assert.match((await tool("enable_message_content", { app: diceyApp.id }, { as: asBo })).value, /No Discord app .* among this person's apps/);

  // Server Members: only with the person's approval (it lets the app see who is in its servers), on a bot's own app.
  const asked = await tool("enable_server_members", { bot: pebble }, { key: "members-1" });
  assert.ok(asked.inputRequired, JSON.stringify(asked));
  assert.equal(pebbleApp.flags & (1 << 15), 0, "nothing switched on before the click");
  const approved = { via: "api", from: USERS.ana.id };
  const members = await tool("enable_server_members", { bot: pebble }, { key: "members-1", approvedBy: approved });
  assert.equal(members.error, false, members.value);
  assert.deepEqual([members.value.bot, members.value.app.id, members.value.app.serverMembers], [{ id: pebble, name: "pebble-rock" }, pebbleApp.id, true]);
  assert.equal(pebbleApp.flags & (1 << 15), 1 << 15);
  assert.match((await tool("enable_server_members", { bot: dice }, { key: "members-2", approvedBy: approved })).value, /runs on Camel's app, whose Server Members intent is Camel's to ask Discord for/);
  assert.match((await tool("enable_server_members", { bot: pebble }, { as: asBo, key: "members-3", approvedBy: { via: "api", from: USERS.bo.id } })).value, /No bot/);
  assert.match((await tool("enable_server_members", { bot: pebble }, { key: "members-4", approvedBy: { via: "api", from: USERS.bo.id } })).value, /needs the person's own approval/);

  // What Discord shows of it: About me and custom status (empty clears it).
  const profile = (await tool("update_app_profile", { bot: "pebble-rock", description: "A pebble that talks", activity: "Rolling along" })).value;
  assert.deepEqual([profile.bot, profile.app.description, profile.app.activity], [{ id: pebble, name: "pebble-rock" }, "A pebble that talks", "Rolling along"]);
  // Discord gets the made-with line after it; the tool says the text as written. 360 characters leave room for the line.
  assert.equal(pebbleApp.description, `A pebble that talks\n\n${MADE_WITH_LINE}`);
  assert.ok(String((await tool("update_app_profile", { app: pebbleApp.id, description: "x".repeat(361) })).value).endsWith(": " + `About me fits 360 characters, plus the line Camel adds at the end: "${MADE_WITH_LINE}". This one has 361: cut 1.`));
  assert.equal(pebbleApp.description, `A pebble that talks\n\n${MADE_WITH_LINE}`);
  assert.equal((await tool("update_app_profile", { app: pebbleApp.id, activity: "" })).value.app.activity, null);
  assert.match((await tool("update_app_profile", { app: pebbleApp.id })).value, /Nothing to change/);
  // Its presence: status, the activity's kind, and a stream's link.
  const streaming = (await tool("update_app_profile", { app: pebbleApp.id, status: "dnd", activityType: "streaming", activity: "Rock climbing", url: "https://youtube.com/@pebble" })).value;
  assert.deepEqual([streaming.app.status, streaming.app.activityType, streaming.app.activity, streaming.app.url], ["dnd", "streaming", "Rock climbing", "https://youtube.com/@pebble"]);
  assert.match((await tool("update_app_profile", { app: pebbleApp.id, url: "" })).value, /needs its stream's link/);
  const playing = (await tool("update_app_profile", { app: pebbleApp.id, activityType: "playing" })).value.app;
  assert.deepEqual([playing.activityType, playing.url], ["playing", null]);
  // On the camel app its look is set_bot_profile's, and its presence is camel's.
  assert.match((await tool("update_app_profile", { bot: "dicey-bot", status: "idle" })).value, /runs on Camel's app: .* set with set_bot_profile; its status and activity are camelBot's, shared by every Camel bot/);
  assert.match((await tool("update_app_profile", { bot: "dicey-bot", description: "x" })).value, /runs on Camel's app: its name, picture, banner and About me in its servers are its look, set with set_bot_profile/);
  assert.match((await tool("update_app_profile", { description: "x" })).value, /Pass bot .* or app \(list_apps\)$/);
});

test("reset_test_data starts a bot's preview database afresh, for its owner's agent only", async () => {
  const generation = async () => (await db.query("select preview_generation from app_bots where bot = $1", [dice])).rows[0].preview_generation;
  const before = await generation();
  assert.deepEqual((await tool("reset_test_data", { bot: "dicey-bot" })).value, { bot: { id: dice, name: "dicey-bot" }, reset: true });
  assert.equal(await generation(), before + 1);
  assert.match((await tool("reset_test_data", { bot: dice }, { as: asBo })).value, /No bot/);
  assert.equal(await generation(), before + 1);
});

const skipV8 = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const byAna = { via: "api", from: USERS.ana.id };

test("publish_bot, rollback_bot and delete_bot wait for the person's approval, take ids, and act once per call", async () => {
  // Not approved yet: the tool server asks for it (camelRun then shows the person the call), and nothing happens.
  const version = await node.versions.create(dice, "export default {}", { commands: [], storage: "server" });
  const asked = await tool("publish_bot", { bot: dice, version: version.version }, { key: "pub-1" });
  assert.ok(asked.inputRequired, JSON.stringify(asked));
  assert.equal((await named(dice)).releasedVersion, null);
  // Approved by someone else than the agent's person (another one, or no one named): refused.
  for (const by of [{ via: "api", from: USERS.bo.id }, { via: "api", actor: USERS.bo.id }, { via: "api" }]) {
    assert.match((await tool("publish_bot", { bot: dice, version: version.version }, { key: "pub-1", approvedBy: by })).value, /needs the person's own approval/);
  }
  assert.equal((await named(dice)).releasedVersion, null);
  // By the bot's name: refused (a rename between the card and the click could point it at another bot).
  assert.match((await tool("publish_bot", { bot: "dicey-bot", version: version.version }, { key: "pub-2", approvedBy: byAna })).value, /Pass the bot's id/);

  // Approved by the person: released, once, however often camelRun calls with that key.
  const published = await tool("publish_bot", { bot: dice, version: version.version, summary: "First release", label: "1.0" }, { key: "pub-1", approvedBy: byAna });
  assert.equal(published.error, false, published.value);
  assert.deepEqual([published.value.bot, published.value.version.version, published.value.version.released, published.value.unsavedDraft], [{ id: dice, name: "dicey-bot" }, version.version, true, false]);
  // Its label, given with the release (#499).
  assert.equal(published.value.version.label, "1.0");
  assert.equal((await named(dice)).releasedVersion, version.version);
  assert.deepEqual([published.value.channels, published.value.nowhere], [1, undefined]);
  // In no channel: it answers nobody yet, which the result says, and that the app's card adds it.
  const bindings = (await db.query("select guild, channels from discord_bindings where bot = $1", [dice])).rows;
  await db.query("delete from discord_bindings where bot = $1", [dice]);
  try {
    const nowhere = (await tool("publish_bot", { bot: dice, version: version.version }, { key: "pub-0", approvedBy: byAna })).value;
    assert.equal(nowhere.channels, 0);
    assert.match(nowhere.nowhere, /^It is in no channel, so it answers nobody yet: a bot only answers in the channels it's added to\. .*don't call request_install unless they ask/);
    // One that chats in DMs answers there with no server: the result never says it needs one for that, only that nobody
    // in a server can use it yet. Try it here only from a camelBot DM's turn (its run, or the one resuming it after the
    // card), where camelBot posts it after this.
    const chats = await node.versions.create(dice, "export default {}", { storage: "server", commands: [], dmChat: true }, { handlers: ["message"] });
    const web = (await tool("publish_bot", { bot: dice, version: chats.version }, { key: "pub-dm-1", approvedBy: byAna, request: "chat_web1" })).value;
    assert.match(web.nowhere, /^It chats in DMs, so they can talk to it in their Discord DMs with camelBot\. It is in no channel yet, so nobody in a server can use it\. Say both in one line\. .*don't call request_install unless they ask/);
    assert.doesNotMatch(web.nowhere, /Try it here|answers nobody/);
    await db.query("insert into builder_dm_turns (id, owner, agent, channel, request, state) values ('dm_try1', $1, $2, '700000000000000001', 'dm_try1', 'waiting')", [USERS.ana.id, asAna.agent]);
    try {
      for (const [key, request] of [["pub-dm-2", "dm_try1"], ["pub-dm-3", resumeId("dm_try1")]]) {
        const dm = (await tool("publish_bot", { bot: dice, version: chats.version }, { key, approvedBy: byAna, request })).value;
        assert.match(dm.nowhere, /^It chats in DMs, so they can talk to it in their Discord DMs with camelBot \(camelBot's Try it here card after this switches them to it in this DM\)\. It is in no channel yet, so nobody in a server can use it\. Say both in one line\./, key);
      }
    } finally {
      await db.query("delete from builder_dm_turns where id = 'dm_try1'");
    }
  } finally {
    for (const row of bindings) await db.query("insert into discord_bindings (guild, bot, channels) values ($1, $2, $3)", [row.guild, dice, row.channels]);
  }
  // In a server as a voice bot (every channel by the install), a version that reads channels: the result asks the
  // person to pick its channels there, with the page's picker; one that reads none says nothing of it.
  await db.query("update discord_bindings set channels = '{}', all_channels = true, all_auto = true where bot = $1", [dice]);
  try {
    const voice = await node.versions.create(dice, "export default {}", { storage: "server", commands: [], listen: true }, { handlers: ["command", "speech"] });
    const quiet = (await tool("publish_bot", { bot: dice, version: voice.version }, { key: "pub-v1", approvedBy: byAna })).value;
    assert.equal(quiet.pickChannels, undefined, JSON.stringify(quiet));
    const reads = await node.versions.create(dice, "export default {}", { storage: "server", commands: [], listen: true }, { handlers: ["command", "speech", "message"] });
    const asks = (await tool("publish_bot", { bot: dice, version: reads.version }, { key: "pub-v2", approvedBy: byAna })).value;
    assert.match(asks.pickChannels, /went into a server as a voice bot, with no channel picked\. This version reads messages, reactions or edits/);
    assert.ok(asks.pickChannels.includes(`/bots/${dice}?installed=1&guildId=${bindings[0]!.guild}`), asks.pickChannels);
    // The page says so too, on the binding.
    const listed = (await api(ana, "GET", `/api/bots/${dice}`)).body.bindings;
    assert.deepEqual(listed.map((binding: { allChannels?: true; auto?: true; pickChannels?: true }) => [binding.allChannels, binding.auto, binding.pickChannels]), [[true, true, true]]);
  } finally {
    await db.query("delete from discord_bindings where bot = $1", [dice]);
    for (const row of bindings) await db.query("insert into discord_bindings (guild, bot, channels) values ($1, $2, $3)", [row.guild, dice, row.channels]);
    await node.versions.release(dice, version.version);
  }
  assert.deepEqual((await tool("publish_bot", { bot: dice, version: version.version }, { key: "pub-1", approvedBy: byAna })).value, published.value);
  // Kept once, and small: the bot and the version's number.
  assert.deepEqual((await db.query("select result from builder_calls where key = $1", [`${asAna.agent}:pub-1`])).rows, [{ result: { bot: { id: dice, name: "dicey-bot" }, version: version.version } }]);
  // Changed and taken off later, without a card; a bad one is the tool's error.
  assert.equal((await tool("label_version", { bot: dice, version: version.version, label: "1.0-rc" })).value.version.label, "1.0-rc");
  assert.match((await tool("label_version", { bot: dice, version: version.version, label: "10" })).value, /isn't only digits/);
  assert.match((await tool("label_version", { bot: dice, version: version.version, label: "1.0" }, { as: asBo })).value, /No bot/);
  assert.equal((await tool("label_version", { bot: dice, version: version.version, label: null })).value.version.label, null);
  // An actor's approval is the person's too; the draft has changes it leaves out.
  const draft = camelRun.volumes.get(await draftVolume(dice))!;
  draft.files.set("/bot.ts", { content: Buffer.from("// changed"), version: ++draft.seq });
  assert.equal((await tool("publish_bot", { bot: dice, version: version.version }, { key: "pub-3", approvedBy: { via: "api", actor: USERS.ana.id } })).value.unsavedDraft, true);
  // Another person's agent, approved by them: not their bot.
  assert.match((await tool("publish_bot", { bot: dice, version: version.version }, { as: asBo, key: "pub-4", approvedBy: { via: "api", from: USERS.bo.id } })).value, /No bot/);

  // Ids only, never a name. No name may look like an id (the API, the builder, an app's name)...
  assert.match((await tool("update_bot", { bot: dice, name: "b0000000000000000" })).value, /looks like a bot's id/);
  assert.match((await tool("create_bot", { description: "x", name: "b0000000000000000" })).value, /looks like a bot's id/);
  assert.deepEqual((await api(ana, "PATCH", `/api/bots/${dice}`, { name: pebble })).body.error.code, "invalid_request");
  assert.equal((await named(dice)).name, "dicey-bot");
  // ...and one that did (made before this rule, or by hand) never stands for a bot: the id does.
  await db.query("update discord_bots set name = $2 where bot = $1", [dice, pebble]);
  try {
    const target = await tool("publish_bot", { bot: pebble, version: version.version }, { key: "pub-5", approvedBy: byAna });
    assert.match(target.value, /No version/, "the bot whose id it is (pebble), not the one named so (dice)");
    await db.query("update discord_bots set name = 'b0000000000000000' where bot = $1", [dice]);
    assert.match((await tool("delete_bot", { bot: "b0000000000000000" }, { key: "del-0", approvedBy: byAna })).value, /No bot "b0000000000000000"/);
    assert.equal((await api(ana, "GET", `/api/bots/${dice}`)).status, 200);
  } finally { await db.query("update discord_bots set name = 'dicey-bot' where bot = $1", [dice]); }
  // Another person's agent, approved by them, reaches none of these bots.
  const asBoApproved = { as: asBo, approvedBy: { via: "api", from: USERS.bo.id } };
  assert.match((await tool("rollback_bot", { bot: dice, version: version.version }, { ...asBoApproved, key: "rb-bo" })).value, /No bot/);
  assert.match((await tool("delete_bot", { bot: dice }, { ...asBoApproved, key: "del-bo" })).value, /No bot/);
  assert.equal((await api(ana, "GET", `/api/bots/${dice}`)).status, 200);

  // Delete: asked first; approved, gone (its draft leaves the agent); called again, the same answer.
  assert.ok((await tool("delete_bot", { bot: pebble }, { key: "del-1" })).inputRequired);
  await tool("open_bot", { bot: pebble });
  const deleted = await tool("delete_bot", { bot: pebble }, { key: "del-1", approvedBy: byAna });
  assert.deepEqual(deleted.value, { deleted: { id: pebble, name: "pebble-rock" } });
  assert.equal((await api(ana, "GET", `/api/bots/${pebble}`)).status, 404);
  assert.equal(await mountedAt(asAna.agent), undefined);
  assert.deepEqual((await tool("delete_bot", { bot: pebble }, { key: "del-1", approvedBy: byAna })).value, deleted.value);
  // Asked about again, it hears it deleted it, with the person's approval (its own deletions never lead their next
  // message: only those on a bot's page, `via` page).
  assert.match((await tool("delete_bot", { bot: pebble }, { key: "del-2", approvedBy: byAna })).value,
    new RegExp(`^Error: You deleted @pebble-rock \\(${pebble}\\) at \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC with delete_bot, which the person approved\\. Its code, versions and data are gone, as they chose\\.`));
  assert.deepEqual((await db.query("select via, name from deleted_bots where bot = $1", [pebble])).rows, [{ via: "builder", name: "pebble-rock" }]);
});

test("publish_bot makes one version per call from the saved code; rollback_bot one from an earlier version", { skip: skipV8 }, async () => {
  const versions = async () => (await db.query("select count(*)::int as n from bot_versions where bot = $1", [dice])).rows[0].n as number;
  const before = await versions();
  // Called twice at once with one key (camelRun after a lost connection): one version.
  const first = await Promise.all([1, 2].map(() => tool("publish_bot", { bot: dice }, { key: "pub-new", approvedBy: byAna })));
  assert.equal(first[0].error, false, first[0].value);
  assert.deepEqual(first[1].value, first[0].value);
  assert.equal(await versions(), before + 1);
  const second = await tool("publish_bot", { bot: dice }, { key: "pub-new-2", approvedBy: byAna });
  assert.equal(second.error, false, second.value);
  assert.equal(await versions(), before + 2);

  const back = first[0].value.version.version;
  assert.ok((await tool("rollback_bot", { bot: dice, version: back }, { key: "rb-1" })).inputRequired);
  const rolled = await Promise.all([1, 2].map(() => tool("rollback_bot", { bot: dice, version: back }, { key: "rb-1", approvedBy: byAna })));
  assert.equal(rolled[0].error, false, rolled[0].value);
  assert.deepEqual(rolled[1].value, rolled[0].value);
  assert.deepEqual([rolled[0].value.version.version, rolled[0].value.version.rolledBackFrom], [second.value.version.version + 1, back]);
  assert.equal(await versions(), before + 3);
  assert.equal((await named(dice)).releasedVersion, second.value.version.version + 1);
});

test("an app deleted on Discord: list_apps marks it and doesn't count it; remove_app, once approved, frees it, its bot kept", async () => {
  const gone = apps.add({ username: "Gone App", owner: USERS.ana.id });
  assert.equal((await api(ana, "POST", "/api/apps", { token: gone.token })).status, 200);
  const made = await api(ana, "POST", "/api/bots", { description: "Pings", appId: gone.id });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const bot = made.body.id as string;
  const files = (await api(ana, "GET", `/api/bots/${bot}/files`)).body;
  // Deleted in the portal; its gateway's token check found the token refused, and the lookup that it's gone.
  apps.deleteApp(gone);
  await db.query("update discord_apps set status = 'needs_token' where application_id = $1", [gone.id]);
  const checker = new DiscordApps({ db, vault: new LocalTokenVault(randomBytes(32)), publicUrl, sharedApplicationId: APP, apiBase: discord.url });
  assert.equal(await checker.checkGone(gone.id), "deleted");

  const listed = (await tool("list_apps", {})).value;
  const entry = listed.apps.find((app: { id: string }) => app.id === gone.id);
  assert.deepEqual([entry.status, entry.messages, entry.bot], ["deleted", "not arriving", { id: bot, name: made.body.name }]);
  assert.match(entry.problem, /was deleted on Discord.*remove_app/);
  assert.equal(entry.tokenPage, undefined, "no token to paste");
  assert.equal(entry.installUrl, undefined, "no invite for an app that is not ready");
  assert.deepEqual([listed.counted, listed.max], [listed.apps.filter((app: { status: string }) => app.status !== "deleted").length, MAX_APPS_PER_OWNER]);
  assert.ok(listed.counted < listed.apps.length);

  // Only once the person approves it, and only their own app.
  assert.ok((await tool("remove_app", { app: gone.id }, { key: "rm-1" })).inputRequired);
  assert.equal((await api(ana, "GET", `/api/apps/${gone.id}`)).status, 200);
  assert.match((await tool("remove_app", { app: gone.id }, { key: "rm-1", approvedBy: { via: "api", from: USERS.bo.id } })).value, /needs the person's own approval/);
  assert.match((await tool("remove_app", { app: gone.id }, { as: asBo, key: "rm-bo", approvedBy: { via: "api", from: USERS.bo.id } })).value, /No Discord app .* among this person's apps/);
  const removed = await tool("remove_app", { app: gone.id }, { key: "rm-1", approvedBy: byAna });
  assert.equal(removed.error, false, removed.value);
  assert.deepEqual(removed.value.removed, { id: gone.id, name: "Gone App", status: "deleted" });
  assert.deepEqual([removed.value.bot.id, removed.value.bot.app, removed.value.max], [bot, null, MAX_APPS_PER_OWNER]);
  assert.equal(removed.value.aboutMe, undefined, "a deleted app has no About me left to change");
  // Called again with the same key: the same answer, not "no such app".
  assert.deepEqual((await tool("remove_app", { app: gone.id }, { key: "rm-1", approvedBy: byAna })).value.removed, removed.value.removed);
  assert.match((await tool("remove_app", { app: gone.id }, { key: "rm-2", approvedBy: byAna })).value, /No Discord app/);
  // The app is gone; its bot is on the camel app, in no server, with its code.
  assert.equal((await api(ana, "GET", `/api/apps/${gone.id}`)).status, 404);
  const after = (await api(ana, "GET", `/api/bots/${bot}`)).body;
  assert.deepEqual([after.app, after.bindings], [null, []]);
  assert.deepEqual((await api(ana, "GET", `/api/bots/${bot}/files`)).body, files);

  // Removed while Discord doesn't take its token: the line Camel added can't be taken off, and camel-builder is told so.
  const stale = apps.add({ username: "Stale App", owner: USERS.ana.id, description: `Old\n\n${MADE_WITH_LINE}` });
  assert.equal((await api(ana, "POST", "/api/apps", { token: stale.token })).status, 200);
  await db.query("update discord_apps set status = 'needs_token' where application_id = $1", [stale.id]);
  const unreachable = (await tool("remove_app", { app: stale.id }, { key: "rm-3", approvedBy: byAna })).value;
  // Either line: an app not saved since the line changed still has the one before.
  assert.equal(unreachable.aboutMe, `Camel couldn't reach Stale App to remove the line Camel adds to its About me. Tell the person: if the app's About me still ends with "Made with camelAI · bots.camelai.com" (or the older "Made with camelBots · bots.camelai.com"), they can delete that line in Discord's developer portal, on the app's General Information page.`);
});

test("a known name a bot has already (its app's, Automod): update_bot keeps it with the rest; remove_app renames it, and says so", async () => {
  const automod = apps.add({ username: "Automod", owner: USERS.ana.id });
  assert.equal((await api(ana, "POST", "/api/apps", { token: automod.token })).status, 200);
  const made = await api(ana, "POST", "/api/bots", { description: "Keeps the peace", appId: automod.id });
  assert.deepEqual([made.status, made.body.name], [201, "automod"]);
  const bot = made.body.id as string;
  // Its name sent again, as camel-builder writes it, with another change: the same name, so both go through.
  const kept = await tool("update_bot", { bot, name: "automod", description: "Keeps the peace in voice chat" });
  assert.equal(kept.error, false, kept.value);
  assert.deepEqual([kept.value.bot.name, kept.value.description, kept.value.app.name], ["automod", "Keeps the peace in voice chat", "automod"]);
  // Another known one is still refused, before Discord is asked.
  assert.match((await tool("update_bot", { bot, name: "Wick" })).value, /Wick is already a well-known Discord bot\. .*Pick a different one\.$/);
  assert.equal(automod.username, "automod");
  // Removed, the bot is back on the camel app, where its name is its command: it's named after what it does, and the
  // answer says what it was.
  const removed = await tool("remove_app", { app: automod.id }, { key: "rm-automod", approvedBy: byAna });
  assert.equal(removed.error, false, removed.value);
  assert.deepEqual([removed.value.bot.id, removed.value.bot.name, removed.value.bot.renamedFrom, removed.value.bot.app], [bot, "keeps-peace", "automod", null]);
  assert.equal(removed.value.bot.renamed, "automod is a name Discord uses for itself, so on Camel's app your bot is now keeps-peace, and its command is /keeps-peace. You can change it in Settings.");
  assert.equal((await named(bot)).name, "keeps-peace");
});


test("a camel-looking name from its own app: back to Camel's app with its link on is refused; Remove app renames it (T1)", async () => {
  const own = apps.add({ username: "Camelai Official", owner: USERS.ana.id });
  assert.equal((await api(ana, "POST", "/api/apps", { token: own.token })).status, 200);
  const made = await api(ana, "POST", "/api/bots", { description: "Rolls dice for the table", appId: own.id });
  assert.deepEqual([made.status, made.body.name], [201, "camelai-official"]);
  const bot = made.body.id as string;
  // Its link was on from before the move: on Camel's app that name would be its page's.
  await db.query(`insert into bot_public_links (bot, code, made_by, "on") values ($1, 'camelmoveaa', $2, true)`, [bot, USERS.ana.id]);
  const back = await api(ana, "PUT", `/api/bots/${bot}/app`, { appId: null });
  assert.deepEqual([back.status, back.body.error.code], [409, "name_reserved"]);
  assert.match(back.body.error.message, /^Pick a name that doesn't look like camelBot's, Discord's or another bot's\. Rename your bot in Settings first/);
  assert.equal((await named(bot)).app?.id, own.id);
  // Removed: named after what it does, as a known name is, and back on Camel's app.
  assert.equal((await api(ana, "DELETE", `/api/apps/${own.id}`)).status, 204);
  const after = await named(bot);
  assert.equal(after.app, null);
  assert.notEqual(after.name, "camelai-official");
  assert.match(after.name, /^[a-z0-9-]+$/);
});

test("search_voices defaults to ElevenLabs, returns compact metadata and reports lookup failures", async () => {
  const result = await tool("search_voices", { query: "fun cat", category: "professional" });
  assert.equal(result.error, false);
  assert.deepEqual(result.value, { voices: [{ name: "Cat", id: "cat_voice", description: voiceFixture.description.slice(0, 180), previewUrl: voiceFixture.previewUrl, provider: "elevenlabs", publicOwnerId: "owner" }] });
  assert.equal(voiceQueries.at(-1)!.searchParams.get("provider"), "elevenlabs");
  assert.equal(voiceQueries.at(-1)!.searchParams.get("q"), "fun cat");
  await tool("search_voices", { query: "ara", provider: "grok" });
  assert.equal(voiceQueries.at(-1)!.searchParams.get("provider"), "grok");
  voiceLookupDown = true;
  try { assert.equal((await tool("search_voices", { query: "cat" })).error, true); }
  finally { voiceLookupDown = false; }
});


test("check and save warn about ElevenLabs access and preserve searched ownership", { skip: !workerdAvailable() }, async () => {
  const made = await tool("create_bot", { name: "voice-check", description: "Voice validation" });
  assert.equal(made.error, false);
  const bot = made.value.bot.id;
  const volume = (await db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0].draft_volume;
  const files = camelRun.volumes.get(volume)!;
  const write = (id: string) => files.files.set("/bot.ts", { content: Buffer.from(`export const manifest = { storage: "server", voiceCharacter: { provider: "elevenlabs", id: "${id}", name: "Cat", publicOwnerId: "owner" } }; export default { async message() {} };`), version: ++files.seq });
  write("retired");
  const checked = await tool("check", { bot });
  assert.equal(checked.value.ok, true);
  assert.ok(checked.value.warnings.some((warning: string) => warning.includes("checked when the call starts")));
  assert.equal((await tool("save", {}, { manager: true })).error, false);
  write("cat_voice");
  assert.equal((await tool("save", {}, { manager: true })).error, false);
  const snapshot = (await db.query("select saved_snapshot from app_bots where bot = $1", [bot])).rows[0].saved_snapshot;
  const savedSource = files.snapshots.get(snapshot)!.files.get("/bot.ts")!.content.toString();
  assert.match(savedSource, /publicOwnerId: "owner"/);
  assert.match(savedSource, /id: "cat_voice"/);
  voiceLookupDown = true;
  try {
    write("retired");
    const saved = await tool("save", {}, { manager: true });
    assert.equal(saved.error, false);
    assert.ok(saved.value.warnings.some((warning: string) => warning.includes("checked when the call starts")));
  } finally { voiceLookupDown = false; }
});

test("use_template, and create_bot's templates: modules written into the open bot's draft, never over a file it changed", async () => {
  const volume = async (bot: string) => camelRun.volumes.get(await draftVolume(bot))!;
  const text = async (bot: string, path: string) => (await volume(bot)).files.get(`/${path}`)?.content.toString();
  const owned = async () => (await db.query("select count(*)::int as n from app_bots where owner = $1", [USERS.ana.id])).rows[0].n;
  // Its description is the catalog, read when the tools were made; create_bot takes templates too.
  const listed = (await (await mcp(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, asAna))).json()).result.tools as Array<{ name: string; description: string; inputSchema: { required?: string[]; properties: Record<string, unknown> } }>;
  const use = listed.find(entry => entry.name === "use_template")!;
  for (const entry of readCatalog()) assert.equal(use.description.includes(`\n- ${entry.id}: ${entry.summary}`), entry.offered !== false, entry.id);
  assert.deepEqual([...use.inputSchema.required ?? []].sort(), ["bot", "templates"]);
  const create = listed.find(entry => entry.name === "create_bot")!;
  assert.ok(create.inputSchema.properties.templates);
  // The templates marked "offered": false appear nowhere in the tools: not the description, the ids parameter, nor create_bot's.
  const unoffered = readCatalog().filter(entry => entry.offered === false);
  const offeredIds = readCatalog().filter(entry => entry.offered !== false).map(entry => entry.id).join(", ");
  assert.equal((use.inputSchema.properties.templates as { description: string }).description, `Template ids: ${offeredIds}`);
  assert.equal((create.inputSchema.properties.templates as { description: string }).description, `Template ids: ${offeredIds}`);
  for (const entry of unoffered) assert.ok(!JSON.stringify(listed).includes(entry.summary.slice(0, 40)), entry.id);

  // An id the catalog lacks makes no bot, and nor does one that is not offered (the answer lists the offered ones only).
  const before = await owned();
  assert.match((await tool("create_bot", { description: "Rolls", name: "roller-bad", templates: ["dicee"] })).value, /templates: no "dicee"; the templates are ([a-z-]+, )*dice\b/);
  for (const entry of unoffered) {
    const refused = await tool("create_bot", { description: "Rolls", name: `no-${entry.id}`, templates: ["dice", entry.id] });
    assert.equal(refused.error, true, entry.id);
    assert.equal(refused.value, `Error: templates: no "${entry.id}"; the templates are ${offeredIds}`);
  }
  assert.equal(await owned(), before);

  // Made from templates: opened showing their files and NOTES.md.
  const made = await tool("create_bot", { description: "Rolls", name: "roller", templates: ["dice"] }, { key: "tpl-1" });
  assert.equal(made.error, false, made.value);
  const roller = made.value.bot.id;
  assert.deepEqual([made.value.opened, made.value.template.modules, made.value.template.botTs], [true, ["dice"], "bot.ts composes dice"]);
  assert.deepEqual(made.value.template.added[0].commands, ["fun roll", "fun rolls", "fun coinflip", "fun pick"]);
  assert.ok(made.value.files.includes("lib/core/index.ts") && made.value.files.includes("lib/dice/README.md"), made.value.files.join());
  assert.match(made.value.notes, /^# Notes\n\n## Modules\n/);
  assert.equal(await text(roller, "bot.ts"), DICE_BOT);
  assert.equal(await text(roller, "lib/dice/index.ts"), templateFiles("dice")["lib/dice/index.ts"]);
  // Made again (the call's key): the same bot, and nothing written twice.
  const seq = (await volume(roller)).seq;
  const again = await tool("create_bot", { description: "Rolls", name: "roller", templates: ["dice"] }, { key: "tpl-1" });
  assert.deepEqual([again.value.bot.id, again.value.template.already, again.value.template.written], [roller, ["dice"], 0]);
  assert.equal((await volume(roller)).seq, seq);

  // use_template on a bot made from the starter: made from the templates whole. The open bot only.
  const plain = (await tool("create_bot", { description: "Plain", name: "plainy" })).value.bot.id;
  assert.match((await tool("use_template", { bot: "roller", templates: ["dice"] }, { manager: true })).value, /your own bot only, not roller/);
  const used = await tool("use_template", { bot: "plainy", templates: ["dice"] }, { manager: true });
  assert.equal(used.error, false, used.value);
  assert.equal(used.value.botTs, "bot.ts composes dice");
  assert.equal(await text(plain, "bot.ts"), DICE_BOT);
  // A template that is not offered is refused before anything is written.
  const seqBefore = (await volume(plain)).seq;
  for (const entry of unoffered) {
    const refused = await tool("use_template", { bot: "plainy", templates: [entry.id] }, { manager: true });
    assert.equal(refused.error, true, entry.id);
    assert.equal(refused.value, `Error: No template "${entry.id}": the catalog has ${offeredIds}`);
  }
  assert.equal((await volume(plain)).seq, seqBefore);

  // A bot of its own (not the starter) whose core file the agent changed: the files it lacks are written, bot.ts and
  // that file are left as they are, and it is told how to compose its own code.
  const own = (await tool("create_bot", { description: "Own", name: "owny" })).value.bot.id;
  const draft = await volume(own);
  const mine = TEMPLATE.replace("Say hello", "Wave");
  draft.files.set("/bot.ts", { content: Buffer.from(mine), version: ++draft.seq });
  draft.files.set("/lib/core/text.ts", { content: Buffer.from("// mine\n"), version: ++draft.seq });
  draft.files.set("/NOTES.md", { content: Buffer.from("# Notes\n\nWaves at people.\n"), version: ++draft.seq });
  const added = await tool("use_template", { bot: own, templates: ["dice"] }, { manager: true });
  assert.equal(added.error, false, added.value);
  assert.deepEqual(added.value.conflicts.files, ["lib/core/text.ts"]);
  assert.match(added.value.botTs.how, /bot\.ts doesn't compose modules yet/);
  assert.equal(await text(own, "bot.ts"), mine);
  assert.equal(await text(own, "lib/core/text.ts"), "// mine\n");
  assert.equal(await text(own, "lib/core/index.ts"), templateFiles("core")["lib/core/index.ts"]);
  assert.match((await text(own, "NOTES.md"))!, /^# Notes\n\nWaves at people\.\n\n## Modules\n/);

  // A file the agent changes while it is being written (its file tools, at once): its change stays, and it's a conflict.
  const racing = (await tool("create_bot", { description: "Race", name: "racy" })).value.bot.id;
  const held = camelRun.hold("PUT", /^\/v1\/volumes\/vol_[0-9a-f]{24}\/files\/bot\.ts$/);
  const call = tool("use_template", { bot: racing, templates: ["dice"] }, { manager: true });
  await held.arrived;
  const raced = await volume(racing);
  raced.files.set("/bot.ts", { content: Buffer.from("// the agent's\n"), version: ++raced.seq });
  held.release();
  const result = await call;
  assert.equal(result.error, false, result.value);
  assert.ok(result.value.conflicts.files.includes("bot.ts"), JSON.stringify(result.value));
  // (A page of dice's would add the ui export's lines after these.)
  assert.match(result.value.botTs.add, /^import dice from "\.\/lib\/dice\/index\.ts";\n\/\/ and in compose\(\[\.\.\.\]\), before the bot's own module: dice(\n|$)/);
  assert.equal(await text(racing, "bot.ts"), "// the agent's\n");
});

test("use_template when camelRun refuses a file: nothing is taken after it, bot.ts and NOTES.md stay as they were, the answer says what was written, and calling again finishes", async () => {
  const volume = async (bot: string) => camelRun.volumes.get(await draftVolume(bot))!;
  const text = async (bot: string, path: string) => (await volume(bot)).files.get(`/${path}`)?.content.toString();
  const template = { ...templateFiles("core"), ...templateFiles("dice") };
  const refuse = (path: string) => camelRun.fail("PUT", new RegExp(`^/v1/volumes/vol_[0-9a-f]{24}/files/${path.replace(/[./]/g, "\\$&")}$`), 500);
  const finished = async (bot: string, call: Awaited<ReturnType<typeof tool>>) => {
    assert.equal(call.error, false, call.value);
    assert.deepEqual([call.value.modules, call.value.botTs, call.value.conflicts], [["dice"], "bot.ts composes dice", undefined]);
    assert.equal(await text(bot, "bot.ts"), DICE_BOT);
    for (const [path, content] of Object.entries(template)) assert.equal(await text(bot, path), content, path);
    assert.match((await text(bot, "NOTES.md"))!, /## Modules\n[\s\S]*\*\*Dice\*\*/);
  };

  // A module's file refused: no module's index.ts, bot.ts or NOTES.md is written (a module with its index.ts counts as
  // there, so a retry would never offer its missing file; bot.ts and NOTES.md say what the bot is made of).
  const half = (await tool("create_bot", { description: "Half", name: "halfway" })).value.bot.id;
  refuse("lib/dice/notation.ts");
  const stopped = await tool("use_template", { bot: "halfway", templates: ["dice"] }, { manager: true });
  assert.equal(stopped.error, true);
  assert.equal(await text(half, "bot.ts"), TEMPLATE);
  assert.doesNotMatch((await text(half, "NOTES.md")) ?? "", /## Modules/);
  assert.equal(await text(half, "lib/dice/index.ts"), undefined);
  assert.equal(await text(half, "lib/dice/notation.ts"), undefined);
  assert.match(stopped.value, /^Error: Writing the draft stopped at lib\/dice\/notation\.ts: .*\. Written: lib\/core\/.*\. Not written: NOTES\.md, bot\.ts, .*\. Call use_template again with the same templates: it writes what is missing\.$/);
  // Called again (a bot still at the starter is made from the template whole), it writes what is missing.
  await finished(half, await tool("use_template", { bot: "halfway", templates: ["dice"] }, { manager: true }));

  // bot.ts refused, after every module file: the answer says the modules are not composed.
  const late = (await tool("create_bot", { description: "Late", name: "latecomer" })).value.bot.id;
  refuse("bot.ts");
  const uncomposed = await tool("use_template", { bot: "latecomer", templates: ["dice"] }, { manager: true });
  assert.equal(uncomposed.error, true);
  assert.match(uncomposed.value, /Not written: bot\.ts\./);
  assert.match(uncomposed.value, /The modules' files are there but bot\.ts doesn't compose them yet\. Call use_template again with the same templates; if it says the modules are already there, add them to bot\.ts by hand\.$/);
  assert.equal(await text(late, "bot.ts"), TEMPLATE);
  assert.equal(await text(late, "lib/dice/index.ts"), template["lib/dice/index.ts"]);
  await finished(late, await tool("use_template", { bot: "latecomer", templates: ["dice"] }, { manager: true }));

  // NOTES.md refused, after the rest: the bot composes the module, and the answer says NOTES.md is the one thing left.
  const noted = (await tool("create_bot", { description: "Noted", name: "noted" })).value.bot.id;
  refuse("NOTES.md");
  const unlisted = await tool("use_template", { bot: "noted", templates: ["dice"] }, { manager: true });
  assert.equal(unlisted.error, true);
  assert.match(unlisted.value, /Not written: NOTES\.md\. The modules' files are there, but NOTES\.md doesn't list them yet: add them to its ## Modules section by hand\.$/);
  assert.equal(await text(noted, "bot.ts"), DICE_BOT);

  // create_bot's templates: the bot is made, and its answer says what was written.
  refuse("lib/dice/notation.ts");
  const made = await tool("create_bot", { description: "Made", name: "madeup", templates: ["dice"] });
  assert.equal(made.error, false, made.value);
  assert.equal(made.value.opened, true);
  assert.match(made.value.template.error, /^The bot is made\. Writing the draft stopped at lib\/dice\/notation\.ts: /);
  assert.equal(await text(made.value.bot.id, "bot.ts"), TEMPLATE);
});

test("use_template and create_bot's templates refuse a set that wouldn't load in plain words, and write nothing", async () => {
  // Each refusal's words, and which modules they name, are proved with test-only modules in tests/templates-draft.test.ts:
  // here, the real catalog's heaviest set through the tools, whichever limit it's past as its modules grow. The words
  // reach the builder as they are, nothing is written, and the sandbox's own words ("Invalid or oversized code") never come.
  const volume = async (bot: string) => camelRun.volumes.get(await draftVolume(bot))!;
  const text = async (bot: string, path: string) => (await volume(bot)).files.get(`/${path}`)?.content.toString();
  const bot = (await tool("create_bot", { description: "Heavy", name: "heavyweight" })).value.bot.id;
  const seq = (await volume(bot)).seq;
  const heavy = ["moderation", "welcome", "tickets", "giveaways", "character", "helpdesk", "trivia", "voice"];
  const refused = await tool("use_template", { bot: "heavyweight", templates: heavy }, { manager: true });
  assert.equal(refused.error, true);
  const words = String(refused.value).replace(/^Error: /, "");
  assert.match(words, HEAVY_REFUSED);
  assert.doesNotMatch(words, /oversized|invalid/i);
  assert.equal((await volume(bot)).seq, seq, "nothing was written");
  // create_bot's templates: the bot is made from the starter, and the same words say why its templates aren't there.
  const made = await tool("create_bot", { description: "Heavier", name: "heavier", templates: heavy });
  assert.equal(made.error, false, made.value);
  assert.equal(made.value.template.error, `${words.replace(/\.$/, "")}. The bot is made, from the starter: call use_template once that is fixed`);
  assert.equal(await text(made.value.bot.id, "bot.ts"), TEMPLATE);
});

test("template update tools explain manual merges, enforce ownership and use the approval card once", async t => {
  const made = await tool("create_bot", { name: "template-tools", description: "Template tool checks" }, { key: "template-tools-create" });
  assert.equal(made.error, false, made.value);
  const bot = made.value.bot.id;
  const updates = node.templateUpdates!;
  const preview = t.mock.method(updates, "preview", async () => ({
    state: "blocked", owner: USERS.ana.id, pending: [{ version: 4, kind: "safety", summary: "Check who can change settings." }],
    files: [{ path: "lib/core/panel.ts", action: "edited", manualMerge: true, preview: "--- owner/lib/core/panel.ts\n-owner's text\n+++ templates/lib/core/panel.ts\n+template's text" },
      { path: "lib/core/deleted.ts", action: "deleted", manualMerge: true, preview: "--- owner/lib/core/deleted.ts\n+++ templates/lib/core/deleted.ts" },
      { path: "lib/core/other.ts", action: "update", manualMerge: false, preview: "+fix" }],
    draftInProgress: false, reason: "These files need a manual merge.",
  } as never));
  t.mock.method(updates, "lastUpdate", async () => ({ date: new Date("2026-10-30T00:00:00Z"), from: 7, to: 8, canUndo: false }));
  const before = (await db.query("select count(*)::int as n from template_updates")).rows[0].n;
  const seen = await tool("template_updates", { bot });
  assert.equal(seen.error, false, seen.value);
  assert.deepEqual(seen.value.pending, [{ version: 4, kind: "safety", summary: "Check who can change settings." }]);
  assert.deepEqual(seen.value.files.map((file: any) => file.whatHappens), ["you edited it", "you deleted it", "will change"]);
  assert.match(seen.value.files[0].why, /manual merge/);
  assert.match(seen.value.files[0].preview, /owner's text[\s\S]*template's text/);
  assert.equal(seen.value.canApply, false);
  assert.match(seen.value.why, /manual merge/);
  assert.deepEqual(seen.value.lastUpdate, { date: "2026-10-30T00:00:00.000Z", from: 7, to: 8, canUndo: false });
  assert.equal((await db.query("select count(*)::int as n from template_updates")).rows[0].n, before);
  assert.equal((await tool("template_updates", { bot }, { as: asBo })).error, true);
  assert.equal(preview.mock.callCount(), 1);

  const applied = t.mock.method(updates, "apply", async () => ({ status: "applied", row: { to_version: 9 } } as never));
  const undone = t.mock.method(updates, "undo", async () => ({ version: 10, restoredVersion: 7 } as never));
  for (const name of ["update_templates", "undo_template_update"]) {
    assert.ok((await tool(name, { bot }, { key: `template-${name}` })).inputRequired);
    assert.match((await tool(name, { bot }, { key: `template-${name}-wrong`, approvedBy: { via: "api", from: USERS.bo.id } })).value, /needs the person's own approval/);
    assert.equal((await tool(name, { bot }, { as: asBo, key: `template-${name}-other`, approvedBy: { via: "api", from: USERS.bo.id } })).error, true);
  }
  assert.equal(applied.mock.callCount(), 0);
  assert.equal(undone.mock.callCount(), 0);
  const by = { via: "api", from: USERS.ana.id };
  const approved = await Promise.all([1, 2].map(() => tool("update_templates", { bot }, { key: "template-apply", approvedBy: by })));
  assert.equal(applied.mock.callCount(), 1);
  assert.deepEqual(applied.mock.calls[0].arguments, [bot, { mode: "request", user: USERS.ana.id, pages: [] }]);
  assert.deepEqual(approved[0].value, approved[1].value);
  assert.equal(approved[0].value.version, 9);
  const undo = await tool("undo_template_update", { bot }, { key: "template-undo", approvedBy: by });
  assert.equal(undo.value.version, 10);
  assert.equal(undo.value.restoredVersion, 7);
  assert.deepEqual((await tool("undo_template_update", { bot }, { key: "template-undo", approvedBy: by })).value, undo.value);
  assert.equal(undone.mock.callCount(), 1);
  assert.deepEqual(undone.mock.calls[0].arguments, [bot, USERS.ana.id]);

  applied.mock.restore();
  const results = [
    { status: "blocked", plan: { files: [{ path: "lib/core/panel.ts", action: "edited" }] }, reason: "Edited files." },
    { status: "skipped", reason: "The draft is in progress. Publish or discard it first." },
    { status: "failed", reason: "Type error in lib/core/panel.ts." },
    { status: "nothing", reason: "The live template files are current." },
  ];
  for (const [i, result] of results.entries()) {
    const call = t.mock.method(updates, "apply", async () => result as never);
    const answer = await tool("update_templates", { bot }, { key: `template-reason-${i}`, approvedBy: by });
    assert.equal(answer.error, false, answer.value);
    assert.match(answer.value.whatHappened, [/manual merge: lib\/core\/panel.ts/, /draft is in progress/, /failed its checks/, /files are current/][i]);
    call.mock.restore();
  }
});

test("template update tools say which module pages an update adds, why any isn't, and where the dashboard is after", async t => {
  const made = await tool("create_bot", { name: "template-pages", description: "Template page checks" }, { key: "template-pages-create" });
  assert.equal(made.error, false, made.value);
  const bot = made.value.bot.id;
  const updates = node.templateUpdates!;
  const how = "Ui in the camel-bots type import and this export: export const ui = bot.ui satisfies Ui;";
  const pages = {
    add: ["ui/moderation.tsx"], botTs: "added", generated: true,
    skipped: [{ path: "ui/tickets.tsx", reason: "bot_ts", why: "bot.ts has a ui export of its own.", add: how },
      { path: "ui/welcome.tsx", reason: "deleted", why: PAGE_TAKEN_OUT }],
  };
  const manifestChanges = { added: { ui: { data: ["moderation_cases"], methods: ["moderation_close"] } }, removed: {}, changed: {} };
  t.mock.method(updates, "preview", async () => ({
    state: "held", owner: USERS.ana.id, pending: [], manifestChanges, pages, draftInProgress: false, reason: "A module's dashboard page can be added.",
    files: [{ path: "bot.ts", action: "export", manualMerge: false, preview: `+${how}` }, { path: "ui/moderation.tsx", action: "page", manualMerge: false, preview: "+page" }],
  } as never));
  t.mock.method(updates, "lastUpdate", async () => null);
  const seen = await tool("template_updates", { bot });
  assert.equal(seen.error, false, seen.value);
  assert.equal(seen.value.canApply, true);
  assert.deepEqual(seen.value.files.map((file: any) => [file.path, file.whatHappens]),
    [["bot.ts", "gets the two lines its dashboard page needs (Ui in the type import, and the ui export)"], ["ui/moderation.tsx", "adds its module's dashboard page"]]);
  assert.deepEqual(seen.value.manifestChanges.added.ui, manifestChanges.added.ui, "the handlers by name, as preview gives them");
  // By module id, as update_templates' `pages` takes them.
  assert.deepEqual(seen.value.pages, {
    add: ["moderation"],
    notAdded: [
      { module: "tickets", why: "bot.ts has a ui export of its own.", add: how, then: TEMPLATE_PAGES_THEN },
      { module: "welcome", why: PAGE_TAKEN_OUT },
    ],
    what: TEMPLATE_PAGES_WHAT,
  });
  // The words say who sees what on the page, and that a module of the bot's own is handed over too, not only where it's kept.
  assert.match(TEMPLATE_PAGES_WHAT, /where it shows the module's data to the people the page lets in \(server managers, or members too/);
  assert.match(TEMPLATE_PAGES_WHAT, /every composed module's page handlers, a module of the bot's own included\. Where the data is kept doesn't change\./);
  assert.doesNotMatch(TEMPLATE_PAGES_WHAT, /data and where it is kept don't change/);
  // The words say a page goes in only when named, and what an undo takes out.
  assert.match(TEMPLATE_PAGES_WHAT, /A page goes in only when its module id is in update_templates' pages, with the owner's yes: left out or \[\], the fixes go alone\./);
  assert.match(TEMPLATE_PAGES_WHAT, /takes the whole update out, its fixes too, and those come back only when the owner asks/);

  // A plan with no page to add or skip says nothing about pages.
  t.mock.method(updates, "preview", async () => ({ state: "current", pending: [], files: [], pages: { add: [], botTs: null, skipped: [] }, manifestChanges: null, draftInProgress: false, reason: "Current." } as never));
  assert.equal("pages" in (await tool("template_updates", { bot })).value, false);

  const by = { via: "api", from: USERS.ana.id };
  const applied = t.mock.method(updates, "apply", async () => ({ status: "applied", row: { to_version: 4 }, manifestChanges, plan: { pages } } as never));
  const answer = await tool("update_templates", { bot, pages: ["moderation"] }, { key: "template-pages-apply", approvedBy: by });
  assert.equal(answer.error, false, answer.value);
  assert.equal(applied.mock.callCount(), 1);
  assert.deepEqual(applied.mock.calls[0].arguments, [bot, { mode: "request", user: USERS.ana.id, pages: ["moderation"] }]);
  assert.deepEqual(answer.value.pages.added, ["moderation"]);
  assert.deepEqual(answer.value.pages.notAdded.map((skip: any) => skip.module), ["tickets", "welcome"]);
  assert.equal(answer.value.whatHappened, `The bot is live at version 4. ${DASHBOARD_NEXT}`);
  // The owner's no to the pages: [] goes to apply as it is, and the fixes alone are live.
  const declined = { add: [], botTs: null, skipped: [{ path: "ui/moderation.tsx", reason: "not_asked", why: PAGE_NOT_ASKED }] };
  applied.mock.mockImplementation(async () => ({ status: "applied", row: { to_version: 6 }, plan: { pages: declined } } as never));
  const fixes = await tool("update_templates", { bot, pages: [] }, { key: "template-pages-none", approvedBy: by });
  assert.deepEqual(applied.mock.calls[1].arguments, [bot, { mode: "request", user: USERS.ana.id, pages: [] }]);
  assert.equal(fixes.value.whatHappened, "The bot is live at version 6.");
  assert.deepEqual(fixes.value.pages, { added: [], notAdded: [{ module: "moderation", why: PAGE_NOT_ASKED }] });
  // pages left out is none, never every page: the same call as [] (code review finding 1), and the fixes alone go.
  const unnamed = await tool("update_templates", { bot }, { key: "template-pages-unnamed", approvedBy: by });
  assert.deepEqual(applied.mock.calls[2].arguments, [bot, { mode: "request", user: USERS.ana.id, pages: [] }]);
  assert.deepEqual(unnamed.value.pages, fixes.value.pages);
  // A page the click's plan has that template_updates didn't show: apply leaves it out, and the answer says so.
  const later = { add: ["ui/moderation.tsx"], botTs: "added", skipped: [{ path: "ui/tickets.tsx", reason: "not_asked", why: PAGE_NOT_ASKED }] };
  applied.mock.mockImplementation(async () => ({ status: "applied", row: { to_version: 8 }, plan: { pages: later } } as never));
  const shown = await tool("update_templates", { bot, pages: ["moderation"] }, { key: "template-pages-shown", approvedBy: by });
  assert.deepEqual(applied.mock.calls[3].arguments, [bot, { mode: "request", user: USERS.ana.id, pages: ["moderation"] }]);
  assert.deepEqual(shown.value.pages, { added: ["moderation"], notAdded: [{ module: "tickets", why: PAGE_NOT_ASKED }] });
  assert.match(PAGE_NOT_ASKED, /isn't among the pages the owner said yes to, so it isn't added/);
  applied.mock.restore();
  // undo says the whole update goes, its fixes too.
  const undone = t.mock.method(updates, "undo", async () => ({ version: 7, restoredVersion: 3 } as never));
  const undo = await tool("undo_template_update", { bot }, { key: "template-pages-undo", approvedBy: by });
  assert.equal(undone.mock.callCount(), 1);
  assert.equal(undo.value.whatHappened, `The bot went back to the code from version 3, live at version 7. ${TEMPLATE_UNDO_WHAT}`);
  assert.match(TEMPLATE_UNDO_WHAT, /^The whole update goes, its fixes too, and any page it added\. The fixes come back only when the owner asks/);
  // And the way to take a page out alone, which keeps the fixes (code review finding 3), in both places.
  for (const words of [TEMPLATE_UNDO_WHAT, TEMPLATE_PAGES_WHAT]) assert.ok(words.endsWith(TEMPLATE_PAGE_ONLY), words);
  assert.match(TEMPLATE_PAGE_ONLY, /^To take only a page out, the owner asks camel-builder to remove that page: .* and the fixes stay\.$/);

  // The check refused the page, so the fixes went alone: no dashboard line, and the page says why.
  const dropped = { add: [], botTs: null, skipped: [{ path: "ui/moderation.tsx", reason: "check", why: "The update didn't pass the check with the page, so the fixes went without it: ui/moderation.tsx:3: Unknown part" }] };
  t.mock.method(updates, "apply", async () => ({ status: "applied", row: { to_version: 5 }, plan: { pages: dropped }, pagesDropped: { pages: ["ui/moderation.tsx"], problem: "ui/moderation.tsx:3: Unknown part" } } as never));
  const alone = await tool("update_templates", { bot }, { key: "template-pages-dropped", approvedBy: by });
  assert.equal(alone.value.whatHappened, "The bot is live at version 5.");
  assert.deepEqual(alone.value.pages, { added: [], notAdded: [{ module: "moderation", why: "The update didn't pass the check with the page, so the fixes went without it: ui/moderation.tsx:3: Unknown part" }] });

  // An editor reads the same plan, and isn't shown a yes only the owner can give (security review B9): no canApply, no then.
  await db.query("insert into bot_shares (bot) values ($1) on conflict do nothing", [bot]);
  await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [bot, USERS.bo.id]);
  t.mock.method(updates, "preview", async () => ({
    state: "held", owner: USERS.ana.id, pending: [], manifestChanges, pages, draftInProgress: false, reason: "A module's dashboard page can be added.",
    files: [{ path: "bot.ts", action: "export", manualMerge: false, preview: `+${how}` }, { path: "ui/moderation.tsx", action: "page", manualMerge: false, preview: "+page" }],
  } as never));
  // An undo too (code review finding 6): the last update is told as it is, and canUndo is the owner's.
  t.mock.method(updates, "lastUpdate", async () => ({ date: new Date("2026-11-18T00:00:00Z"), from: 3, to: 4, canUndo: true }));
  const editor = await tool("template_updates", { bot }, { as: asBo });
  assert.equal(editor.error, false, editor.value);
  assert.deepEqual([editor.value.canApply, editor.value.why], [false, TEMPLATE_OWNER_ONLY]);
  assert.deepEqual(editor.value.lastUpdate, { date: "2026-11-18T00:00:00.000Z", from: 3, to: 4, canUndo: false });
  assert.deepEqual(editor.value.pages.notAdded[0], { module: "tickets", why: "bot.ts has a ui export of its own.", add: how });
  const mine = await tool("template_updates", { bot });
  assert.deepEqual([mine.value.canApply, mine.value.pages.notAdded[0].then, mine.value.lastUpdate.canUndo], [true, TEMPLATE_PAGES_THEN, true]);
});


test("set_made_with: approved owner calls, prices, retries, plan places and batched list_bots", { timeout: 60_000 }, async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const owner = USERS.ana.id;
  const directory = new PgBotDirectory(db);
  let balance = 300, reads = 0, charges = 0, walletDown = false;
  let plan: Wallet["plan"] = null;
  const spent = new Set<string>();
  const credits: PaidCredits = {
    applicationId: APP, skus: { sku: { pack500: "1", pack1000: "2", pack2500: "3", plan: "4" }, product: new Map() },
    wallet: async () => { reads++; if (walletDown) throw new Error("wallet offline"); return { credits: balance, plan }; },
    spend: async (_owner, amount, key) => {
      if (spent.has(key)) return true;
      if (balance < amount) return false;
      balance -= amount; charges++; spent.add(key); return true;
    },
  };
  const madeWith = new MadeWithOff({ db, paidCredits: credits });
  const bots = new Bots({ db, admin: { directory }, rest: new DiscordRest({ token: "bot-token", baseUrl: discord.url }), madeWith } as unknown as BotsDeps);
  for (const as of [asAna, asBo]) {
    await db.query("insert into users (id, name) values ($1, $2)", [as.subject, as.subject === owner ? "Ana" : "Bo"]);
    await db.query("insert into builder_agents (owner, agent, setup) values ($1, $2, '')", [as.subject, as.agent]);
  }
  const make = async (id: string, name: string, look = true, person = owner) => {
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [id, person]);
    await directory.createBot({ id, name });
    if (look) await bots.profiles.save(id, person, { bio: name });
    return id;
  };
  const paidBot = await make("b00000000000000c1", "paid-bot");
  const bare = await make("b00000000000000c2", "bare-bot", false);
  const planBot = await make("b00000000000000c3", "plan-bot");
  const shortBot = await make("b00000000000000c4", "short-bot");
  const shared = await make("b00000000000000c5", "shared-bot", true, USERS.bo.id);
  await db.query("insert into bot_shares (bot) values ($1)", [shared]);
  await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [shared, owner]);
  const config = { db, bots, auth: null as never, credits: null as never, publicUrl, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch } };
  const builder = new Builder({ ...config, madeWithOff: true });
  assert.equal((builder.toolset() as Record<string, { needsApproval?: unknown }>).set_made_with?.needsApproval, true);
  let handler = await builder.toolServer();
  const listTools = async (as: Identity, serve = handler) => (await (await serve(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, as))).json()).result.tools as Array<{ name: string }>;
  assert.ok((await listTools(asAna)).some(tool => tool.name === "set_made_with"));
  assert.ok(!(await listTools(asAna, await new Builder(config).toolServer())).some(tool => tool.name === "set_made_with"));
  for (const context of [{ builder: "worker" }, { builder: "worker", heal: true }, { builder: "manager" }]) {
    const tools = await listTools({ ...asAna, context });
    for (const name of ["set_made_with", "bot_page", "invite_editor", "remove_bot_secret", "turn_off_public_link"]) {
      assert.ok(!tools.some(tool => tool.name === name), name);
    }
  }
  const call = async (name: string, args: Record<string, unknown>, options: { key?: string; as?: Identity; approved?: boolean; by?: string; request?: string; manager?: boolean } = {}) => {
    let as = options.as ?? asAna;
  if (options.manager) {
    const { rows: [opened] } = await db.query("select open_bot from builder_agents where owner = $1", [as.subject]);
    const fixture = await managerFixture(db, camelRun, as, opened.open_bot);
    as = fixture.identity;
    options = { ...options, request: fixture.request };
  }
    const token = await camelRun.runtime.token(as, tools, { claims: {
      ...(options.approved === false ? {} : { approval: { input: "in_made_with", by: { via: "api", from: options.by ?? as.subject }, at: Date.now() } }),
      ...(options.request ? { req: options.request } : {}),
    } });
    const response = await handler(new Request(tools, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "agent-runtime/idempotencyKey": options.key ?? randomBytes(8).toString("hex") } },
    }) }));
    const result = (await response.json()).result;
    if (result.resultType === "input_required") return { waiting: true, error: false, value: null };
    return { waiting: false, error: result.isError === true, value: result.isError || name === "read_guide" ? result.content[0].text : JSON.parse(result.content[0].text) };
  };
  await db.query(`insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt)
    values ('made-with-brief', $1, 'manager', $2, $3, 'request', 'manager-notice', 'task', 'prompt')`, [paidBot, owner, asAna.agent]);
  for (const [name, args] of [
    ["invite_editor", { bot: paidBot, username: "leo" }], ["remove_bot_secret", { bot: paidBot, name: "SCORE_KEY" }],
    ["turn_off_public_link", { bot: paidBot }],
  ] as const) {
    assert.equal((await call(name, args, { approved: false })).waiting, true);
    assert.match((await call(name, args, { by: USERS.bo.id })).value, /needs the person's own approval/);
    const notice = await call(name, args, { request: "manager-notice" });
    assert.equal(notice.error, true, name);
    assert.match(notice.value, /This turn answers a manager agent's answer/, name);
  }
  const set = (args: Record<string, unknown>, options?: Parameters<typeof call>[2]) => call("set_made_with", args, options);
  assert.equal((await set({ bot: paidBot, shown: false, credits: 100 }, { approved: false })).waiting, true);
  assert.match((await set({ bot: paidBot, shown: false, credits: 100 }, { by: USERS.bo.id })).value, /needs the person's own approval/);
  assert.match((await set({ bot: paidBot, shown: false, credits: 100 }, { as: { ...asAna, agent: asBo.agent } })).value, /not its person's camel-builder/);
  assert.match((await set({ bot: "paid-bot", shown: false, credits: 100 })).value, /Pass the bot's id/);
  assert.match((await set({ bot: paidBot, shown: false })).value, /Pass credits/);
  assert.match((await set({ bot: shared, shown: false, credits: 100 })).value, /Only shared-bot's owner.*owner's credits/);
  assert.match((await set({ bot: paidBot, shown: false, credits: 100 }, { as: asBo })).value, /No bot/);
  assert.match((await set({ bot: bare, shown: false, credits: 100 })).value, /Give it a look first \(set_bot_profile\)/);
  assert.equal((await set({ bot: bare, shown: true })).value.madeWith.shown, true);
  assert.equal(charges, 0);

  const mismatch = await set({ bot: paidBot, shown: false, credits: 0 });
  assert.equal(mismatch.error, true);
  assert.match(mismatch.value, /now costs 100 credits.*set_made_with again with credits: 100/);
  assert.doesNotMatch(mismatch.value, /page loaded/);
  assert.equal(charges, 0);
  assert.equal((await madeWith.view(owner, paidBot)).shown, true);
  const paid = await set({ bot: paidBot, shown: false, credits: 100 }, { key: "paid-once" });
  assert.equal(paid.error, false, paid.value);
  assert.deepEqual(paid.value.bot, { id: paidBot, name: "paid-bot" });
  assert.equal(paid.value.madeWith.shown, false);
  assert.equal(paid.value.madeWith.why, "paid");
  assert.ok(paid.value.madeWith.until);
  assert.equal(paid.value.madeWith.storeUrl, undefined);
  assert.equal(balance, 200);
  await set({ bot: paidBot, shown: false, credits: 100 }, { key: "paid-once" });
  assert.equal(charges, 1);
  // A retry answers from today's view without performing the old switch-off again.
  await set({ bot: paidBot, shown: true, credits: 100 });
  assert.equal((await set({ bot: paidBot, shown: false, credits: 100 }, { key: "paid-once" })).value.madeWith.shown, true);
  assert.equal(charges, 1);

  balance = 0;
  const short = await set({ bot: shortBot, shown: false, credits: 100 });
  assert.equal(short.error, true);
  assert.ok(short.value.includes(storeUrl(APP)));
  assert.match(short.value, /you have 0/);
  assert.equal(charges, 1);
  assert.equal((await madeWith.view(owner, shortBot)).shown, true);
  plan = { left: 1250, renewsAt: new Date(Date.now() + 20 * 86400_000).toISOString(), endsAt: null };
  // The call itself discovers Plus: its old paid card still needs a new free card.
  const freeMismatch = await set({ bot: planBot, shown: false, credits: 100 });
  assert.equal(freeMismatch.error, true);
  assert.match(freeMismatch.value, /now costs 0 credits.*set_made_with again with credits: 0/);
  assert.equal((await madeWith.view(owner, planBot)).shown, true);
  const free = await set({ bot: planBot, shown: false, credits: 0 });
  assert.deepEqual(free.value.madeWith, { shown: false, why: "plan", until: null, price: 0, plan: { used: 1, of: 3 } });
  assert.equal(charges, 1);
  const on = await set({ bot: planBot, shown: true });
  assert.deepEqual(on.value.madeWith, { shown: true, why: "shown", until: null, price: 0, plan: { used: 0, of: 3 } });

  // The price can change after the tool's fresh read too: the server's expect still refuses the charge.
  const setMadeWith = bots.setMadeWith.bind(bots);
  bots.setMadeWith = async (...args) => { plan = null; return setMadeWith(...args); };
  try {
    const changed = await set({ bot: planBot, shown: false, credits: 0 });
    assert.equal(changed.error, true);
    assert.match(changed.value, /now costs 100 credits.*credits: 100/);
    assert.equal(charges, 1);
    assert.equal((await madeWith.view(owner, planBot)).shown, true);
  } finally {
    bots.setMadeWith = setMadeWith;
    plan = { left: 1250, renewsAt: new Date(Date.now() + 20 * 86400_000).toISOString(), endsAt: null };
  }
  reads = 0;
  const listed = (await call("list_bots", {})).value.bots;
  assert.equal(reads, 1);
  assert.equal(listed.find((bot: any) => bot.id === paidBot).madeWith.price, 0);
  assert.equal(listed.find((bot: any) => bot.id === bare).madeWith.needsLook, true);
  assert.equal(listed.find((bot: any) => bot.id === shared).madeWith, undefined);
  assert.equal(listed.find((bot: any) => bot.id === planBot).madeWith.needsLook, undefined);
  walletDown = true;
  const fallback = await call("list_bots", {});
  assert.equal(fallback.error, false);
  assert.equal(reads, 2);
  assert.equal(fallback.value.bots.find((bot: any) => bot.id === planBot).madeWith.price, 0);
  walletDown = false;
  plan = null;
  const withoutPlan = (await call("list_bots", {})).value.bots;
  assert.equal(withoutPlan.find((bot: any) => bot.id === planBot).madeWith.price, 100);
  assert.equal(withoutPlan.find((bot: any) => bot.id === paidBot).madeWith.price, 0, "paid days still cover it");
  const readViews = bots.madeWithViews.bind(bots);
  bots.madeWithViews = async () => { throw new Error("view unavailable"); };
  try {
    const withoutViews = await call("list_bots", {});
    assert.equal(withoutViews.error, false);
    assert.ok(withoutViews.value.bots.every((bot: any) => bot.madeWith === undefined));
  } finally { bots.madeWithViews = readViews; }

  assert.match((await set({ bot: paidBot, shown: false, credits: 0 }, { request: "manager-notice" })).value, /turn answers a manager agent's answer/);
  assert.equal(charges, 1);
  assert.match((await call("read_guide", { topic: "settings" })).value, /call set_made_with/);
  await db.query("insert into bot_workers (bot, owner, agent) values ($1, $2, 'made-with-worker')", [paidBot, owner]);
  const worker = await call("read_guide", { topic: "settings" }, { as: { subject: owner, agent: "made-with-worker", context: { builder: "worker", bot: paidBot }, rootAgentId: asAna.agent, parentAgentId: asAna.agent } });
  assert.equal(worker.error, false, worker.value);
  assert.doesNotMatch(worker.value, /set_made_with/);
  assert.match(worker.value, /switch "Show 'Made with camelAI'"/);
  handler = await new Builder(config).toolServer();
  reads = 0;
  const disabled = await call("list_bots", {});
  assert.equal(disabled.error, false);
  assert.ok(disabled.value.bots.every((bot: any) => bot.madeWith === undefined));
  assert.equal(reads, 0);

  await db.query("update app_bots set paused = true where bot = any($1)", [[paidBot, shared]]);
  await db.query("insert into bot_schedule_pauses (bot, name, reason, signature, failures) values ($1, 'daily', 'Missing Access in #quotes', 'access', 5)", [paidBot]);
  await db.query("insert into bot_public_servers (bot, guild) values ($1, 'other-server')", [paidBot]);
  await db.query(`insert into bot_schedule_pauses (bot, guild, name, reason, signature, failures) values
    ($1, 'other-server', 'private-pause', 'private reason', 'access', 5),
    ($1, 'own-server', 'weekly', 'own reason', 'access', 5)`, [paidBot]);
  let unread = false, aiReads = 0;
  const creditLedger = { today: async (person: string) => {
    assert.equal(person, owner);
    aiReads++;
    if (unread) throw new Error("offline");
    return { day: "2026-11-23", resetsAt: new Date(Date.now() + 3600_000).toISOString(), balance: 0, pools: [],
      botsPool: { freeCredits: 100, usedCredits: 100, leftCredits: 0, heldCredits: 0 },
      bots: [paidBot, shared, bare].map(bot => ({ bot, freeCredits: 5, paidCredits: 0, usesAi: true })),
      botsForecast: null, pace: null, forecast: null, low: false };
  } };
  handler = await new Builder({ ...config, paidCredits: credits, creditLedger }).toolServer();
  const pageList = (await call("list_bots", {})).value;
  assert.equal(pageList.sharedAi.state, "out");
  assert.equal(aiReads, 1);
  assert.deepEqual(pageList.bots.filter((row: { usesAi?: boolean }) => row.usesAi).map((row: { id: string }) => row.id), [paidBot]);
  const row = pageList.bots.find((row: { id: string }) => row.id === paidBot);
  const page = (await call("bot_page", { bot: paidBot })).value;
  assert.equal(row.page, publicUrl + "/bots/" + paidBot);
  assert.equal(row.page, page.page);
  assert.deepEqual(row.pausedSchedules, page.pausedSchedules.items);
  assert.deepEqual(row.pausedSchedules.map((pause: { name: string }) => pause.name), ["daily", "weekly"]);
  assert.equal(row.pausedSchedules[0].why, "Missing Access in #quotes");
  assert.match(row.pausedSchedules[0].fix, /#quotes.*View Channel/);
  assert.match(row.pausedSchedules[0].then, /resumeSchedule/);
  assert.equal((await call("logs", { bot: paidBot })).value.sharedAi.state, "out");
  const beforePrivate = aiReads;
  for (const bot of [bare, shared]) assert.equal((await call("logs", { bot })).value.sharedAi, undefined);
  assert.equal(aiReads, beforePrivate, "draft and collaborator logs skip the ledger");
  unread = true;
  const offline = (await call("list_bots", {})).value;
  assert.equal(offline.sharedAi, undefined);
  assert.ok(offline.bots.every((row: { usesAi?: true }) => !row.usesAi));
  assert.deepEqual(offline.bots.map((row: { id: string }) => row.id), pageList.bots.map((row: { id: string }) => row.id));
});
