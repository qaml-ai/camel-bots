// First real users (src/api/first-users.ts; docs/operations/owner-notices.md, "First real users"): the A/B split by a
// salted hash, a bot's hello made from its commands, its first go-live kept (and its owner put in the test at their
// first), the hello offered once (on the success screen and by a DM card, or by camel-builder when its add card was the
// path), posted as the bot with no mentions only where its role may send, recorded as its message, and the readout
// per arm. A real node on Postgres, with Discord and camelRun faked at their boundaries.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { migrate } from "../src/db.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { InteractionType, LocalTokenVault, Permissions } from "../src/discord/index.ts";
import { FIRST_USERS, commandText, firstUsersArm, helloText, offerText, refusalText, type HelloDraft } from "../src/api/first-users.ts";
import { communityBucket } from "../src/api/community-card.ts";
import { helloCard, callStatus } from "../src/app/builder-dm.ts";
import { typedApproval } from "../src/shared/card-answers.ts";
import { firstUsers as readout } from "../src/ops/queries.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519, signRequest, until } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

/** Waits for `check` (one that reads the database) to hold. */
async function eventually(check: () => Promise<boolean>, timeoutMs = 5_000) {
  for (const deadline = Date.now() + timeoutMs; !(await check()); await new Promise(resolve => setTimeout(resolve, 20))) {
    if (Date.now() > deadline) throw new Error("timed out");
  }
}

test("owners split in half by a salted hash of their id, the same every time, unlike the community card's", () => {
  const ids = Array.from({ length: 4000 }, (_, n) => String(300000000000000000n + BigInt(n)));
  const tested = ids.filter(id => firstUsersArm(id) === "test");
  assert.ok(tested.length > 1800 && tested.length < 2200, `${tested.length} of 4000 in the test arm`);
  assert.deepEqual(ids.map(firstUsersArm), ids.map(firstUsersArm));
  // Its own salt: not the community card's split by another name.
  const same = ids.filter(id => (firstUsersArm(id) === "test") === (communityBucket(id) === "shown")).length;
  assert.ok(same > 1800 && same < 2200, `${same} of 4000 line up with the community card's`);
});

test("a bot's hello: its commands as people type them, those anyone may use, and how to talk to it", () => {
  const manifest = {
    commands: [
      { name: "roll", description: "Roll dice, like 2d6 or d20+5." },
      { name: "stats", description: "Your rolls" },
      { name: "reset", description: "Clear everyone's rolls", requires: ["manageMessages" as const] },
      { name: "ban", description: "Ban a cheater", group: "mod" },
      { name: "help", description: "How to use it" },
    ],
  };
  assert.equal(helloText({ name: "pip" }, manifest, ["command"]), [
    "Hi, I'm pip. Here's what I can do:",
    "- /pip roll · Roll dice, like 2d6 or d20+5",
    "- /pip stats · Your rolls",
    "- /pip mod ban · Ban a cheater",
    "Type /pip to see the rest.",
  ].join("\n"));
  // Its own app: top-level commands, its app's name, and an @mention to talk to it.
  assert.equal(helloText({ name: "pip", appName: "Pip" }, { commands: manifest.commands.slice(0, 2) }, ["command", "message"]), [
    "Hi, I'm Pip. Here's what I can do:",
    "- /roll · Roll dice, like 2d6 or d20+5",
    "- /stats · Your rolls",
    "Or mention me, like “@Pip hi”.",
  ].join("\n"));
  // Its look's name on Camel's app; messages only; nothing at all.
  assert.equal(helloText({ name: "pip", displayName: "Pip the Dice Goblin" }, { commands: [manifest.commands[0]] }, ["message"]),
    "Hi, I'm Pip the Dice Goblin. Here's what I can do:\n- /pip roll · Roll dice, like 2d6 or d20+5\nOr start a message with my name, like “pip, hi”.");
  assert.equal(helloText({ name: "pip" }, { commands: [] }, ["message"]), "Hi, I'm pip. Start a message with my name to talk to me, like “pip, hi”.");
  assert.equal(helloText({ name: "pip" }, null, null), "Hi, I'm pip, the new bot here.");
  assert.equal(commandText({ name: "pip" }, { name: "ban", group: "mod" }), "/pip mod ban");
  assert.equal(commandText({ name: "pip", appName: "Pip" }, { name: "roll" }), "/roll");
  for (const text of [helloText({ name: "pip" }, manifest, ["message"]), helloText({ name: "pip" }, null, null)]) assert.ok(text.length <= FIRST_USERS.helloChars);
});

test("the offer's words: a reply changes it in camel-builder's chat, Ask camel-builder in a DM; a refusal says who can fix it", () => {
  const draft: HelloDraft = { bot: { id: "b1", name: "pip" }, appName: null, text: "Hi, I'm pip.", guild: { id: "100000000000000002", name: "Dice Goblins" }, channel: { id: "200000000000000002", name: "general" } };
  assert.equal(offerText(draft, "builder"), "pip is live in Dice Goblins. Want pip to say hi so your group knows it's there? It would post this in #general. Reply to change the words or the channel.");
  assert.equal(offerText(draft, "dm"), "pip is live in Dice Goblins. Want pip to say hi so your group knows it's there? It would post this in <#200000000000000002>. Ask camel-builder to change the words or the channel.");
  assert.equal(refusalText(draft, ["Send Messages"]), "pip can't post in #general. Its role, camelBot, needs Send Messages there. Someone who manages Dice Goblins can allow it in the channel's settings, under Permissions.");
  assert.equal(refusalText({ ...draft, appName: "Pip" }, ["View Channel", "Send Messages"]), "pip can't post in #general. Its role, Pip, needs View Channel and Send Messages there. Someone who manages Dice Goblins can allow them in the channel's settings, under Permissions.");
  // camel-builder's card in a DM: the offer, then the hello quoted, with its three buttons.
  const card = helloCard("in_1", `${offerText(draft, "builder")}\n\nHi, I'm pip.\n- /pip roll · Roll dice`);
  assert.equal(card.content, `**${offerText(draft, "builder")}**\n> Hi, I'm pip.\n> - /pip roll · Roll dice`);
  assert.deepEqual((card.components[0] as { components: Array<{ label: string; custom_id: string }> }).components.map(button => [button.label, button.custom_id]), [
    ["Post it", "cb:f:in_1:post"], ["Copy it", "cb:f:in_1:copy"], ["Not now", "cb:f:in_1:no"],
  ]);
  // Its status line waits for Post it, as an approval's does; a clear yes is Post it, "hi" alone isn't.
  assert.equal(callStatus("bot__post_hello", { bot: "pip" }, []), "");
  assert.equal(callStatus("bot__post_hello", { bot: "pip" }, [{ tool: "post_hello", state: "answered", bot: "pip" }]), "👋 posting @pip's hello");
  assert.equal(typedApproval("yes post it", "post_hello"), true);
  assert.equal(typedApproval("hi", "post_hello"), false);
  assert.equal(typedApproval("post it in #dice instead", "post_hello"), false);
});

test("bots live before the release are kept as prior: never offered anything, and their owners never in the test", async () => {
  const { pool } = await testDatabase({ upTo: "114_bio_test.sql" });
  const db = pool();
  await db.query("insert into users (id, name) values ('300000000000000091', 'Old'), ('300000000000000092', 'New')");
  for (const [bot, owner] of [["b0000000000000091", "300000000000000091"], ["b0000000000000092", "300000000000000091"], ["b0000000000000093", "300000000000000091"], ["b0000000000000094", "300000000000000092"]]) {
    await db.query("insert into discord_bots (bot, name, manifest) values ($1, $1, '{}')", [bot]);
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);
  }
  // In a channel now; added and taken out (an ops event); used on a day; never live.
  await db.query("insert into discord_bindings (bot, guild, channels) values ('b0000000000000091', '100000000000000002', array['200000000000000002'])");
  await db.query("insert into ops_events (kind, subject, detail) values ('bot_bound', 'b0000000000000092', '{}')");
  await db.query("insert into bot_days (bot, owner, day) values ('b0000000000000093', '300000000000000091', '2026-10-15')");
  await migrate(db);
  const { rows } = await db.query("select bot, owner, prior, arm, hello_via from bot_go_lives order by bot");
  assert.deepEqual(rows, [
    { bot: "b0000000000000091", owner: "300000000000000091", prior: true, arm: null, hello_via: null },
    { bot: "b0000000000000092", owner: "300000000000000091", prior: true, arm: null, hello_via: null },
    { bot: "b0000000000000093", owner: "300000000000000091", prior: true, arm: null, hello_via: null },
  ]);
  assert.equal((await db.query("select count(*)::int as n from first_users_owners")).rows[0].n, 0);
});

test("the readout: per arm, owners, offers and what came of them, and bots used by someone else within 7 days", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const TEAM = "300000000000000099";
  const owners = { t1: "300000000000000081", t2: "300000000000000082", c1: "300000000000000083", c2: "300000000000000084" };
  for (const [name, id] of [...Object.entries(owners), ["team", TEAM]]) await db.query("insert into users (id, name) values ($1, $2)", [id, name]);
  for (const [id, arm] of [[owners.t1, "test"], [owners.t2, "test"], [owners.c1, "control"], [owners.c2, "control"], [TEAM, "test"]]) {
    await db.query("insert into first_users_owners (user_id, arm, bot) values ($1, $2, 'b')", [id, arm]);
  }
  /** A go-live `days` ago, with what came of its hello, and events by its owner or others `afterDays` later. */
  const live = async (bot: string, owner: string, arm: string, days: number, hello: Record<string, unknown>, events: Array<{ user: string; afterDays: number; kind?: string; acted?: boolean }>) => {
    await db.query(`insert into bot_go_lives (bot, owner, arm, live_at, hello_via, offered_at, posted_at, copied_at, dismissed_at)
      values ($1, $2, $3, now() - make_interval(days => $4), $5, $6, $7, $8, $9)`,
      [bot, owner, arm, days, hello.via ?? null, hello.offered ? new Date() : null, hello.posted ? new Date() : null, hello.copied ? new Date() : null, hello.dismissed ? new Date() : null]);
    for (const event of events) {
      await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, acted, worked, at)
        values ($1, 1, $2, true, 1, 'n', $3, $4, false, now() - make_interval(days => $5) + make_interval(days => $6))`,
        [bot, event.kind ?? "command", event.user, event.acted ?? true, days, event.afterDays]);
    }
  };
  const other = "300000000000000070";
  await live("bt1", owners.t1, "test", 10, { via: "builder", offered: true, posted: true }, [{ user: other, afterDays: 2 }]);
  await live("bt2", owners.t1, "test", 9, { via: "elsewhere", offered: true, copied: true }, [{ user: owners.t1, afterDays: 1 }]);
  await live("bt3", owners.t2, "test", 8, { via: "elsewhere", offered: true, dismissed: true }, [{ user: other, afterDays: 8 }]);
  await live("bt4", owners.t2, "test", 2, { via: "elsewhere" }, [{ user: other, afterDays: 1 }]);
  // A message it ignored (heard) isn't use.
  await live("bc1", owners.c1, "control", 10, {}, [{ user: other, afterDays: 1, kind: "message", acted: false }]);
  await live("bc2", owners.c2, "control", 12, {}, [{ user: other, afterDays: 3 }]);
  // The team's are left out, as are prior bots.
  await live("bteam", TEAM, "test", 10, { via: "builder", offered: true, posted: true }, [{ user: other, afterDays: 1 }]);
  await db.query("insert into bot_go_lives (bot, owner, prior, live_at) values ('bprior', $1, true, now() - interval '30 days')", [owners.c1]);
  assert.deepEqual(await readout(db, [TEAM]), [
    {
      arm: "test", owners: 2, bots: 4, offers: 3, offers_builder: 1, offers_elsewhere: 2, posted: 1, copied: 1, dismissed: 1,
      bots_7d: 3, used_by_others_7d: 1, used_by_others_7d_pct: 33.3, owners_7d: 2, owners_used_by_others_7d: 1, used_by_others_so_far: 2,
    },
    {
      arm: "control", owners: 2, bots: 2, offers: 0, offers_builder: 0, offers_elsewhere: 0, posted: 0, copied: 0, dismissed: 0,
      bots_7d: 2, used_by_others_7d: 1, used_by_others_7d_pct: 50, owners_7d: 2, owners_used_by_others_7d: 1, used_by_others_so_far: 1,
    },
  ]);
});

/** Users in the test's arms (firstUsersArm of each id). */
const USERS = {
  ana: { id: "300000000000000020", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000022", username: "bo", global_name: "Bo", avatar: null },
  cy: { id: "300000000000000021", username: "cy", global_name: "Cy", avatar: null },
  di: { id: "300000000000000025", username: "di", global_name: "Di", avatar: null },
  ev: { id: "300000000000000027", username: "ev", global_name: "Ev", avatar: null },
} as const;
type Name = keyof typeof USERS;

test("the hello at a bot's first go-live: offered once, posted as the bot where it may, and kept", { skip, timeout: 180_000 }, async () => {
  assert.deepEqual(Object.entries(USERS).map(([name, user]) => [name, firstUsersArm(user.id)]), [["ana", "test"], ["bo", "control"], ["cy", "test"], ["di", "test"], ["ev", "test"]]);
  const APP = "500000000000000001";
  const GUILD = "100000000000000002";
  const GENERAL = "200000000000000002";
  const DICE = "200000000000000003";
  const publicUrl = "https://bots.example";
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new V8Exec({ prespawn: 1 });
  const keys = ed25519();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  /** What @everyone may do in the server. */
  let everyone = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;
  /** What a DM to each user gets back from Discord. */
  const dmAnswer: Record<string, "ok" | "no_mutual"> = {};
  /** The DM cards sent, by message id, as Discord keeps them. */
  const dms = new Map<string, { content: string; components: unknown[] }>();
  discord.handler = async req => {
    if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: `token-${new URLSearchParams(req.body).get("code")!.split(":")[0]}`, expires_in: 3600 } };
    const signedIn = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as Name | undefined;
    if (req.path === "/users/@me" && signedIn) return { body: USERS[signedIn] };
    if (req.path === "/users/@me" && req.headers.authorization === "Bot bot-token") return { body: { id: APP, username: "camelBot" } };
    if (req.path === "/users/@me/guilds" && signedIn) return { body: [{ id: GUILD, name: "Dice Goblins", icon: null, owner: true }] };
    if (req.path === `/guilds/${GUILD}/channels`) return { body: [{ id: GENERAL, name: "general", type: 0, position: 0 }, { id: DICE, name: "dice", type: 0, position: 1 }] };
    if (req.method === "GET" && (req.path === `/channels/${GENERAL}` || req.path === `/channels/${DICE}`)) return { body: { id: req.path.split("/")[2], type: 0, guild_id: GUILD, permission_overwrites: [] } };
    if (req.path === `/guilds/${GUILD}/roles`) return { body: [{ id: GUILD, permissions: String(everyone) }] };
    if (req.path === `/guilds/${GUILD}/members/${APP}`) return { body: { roles: [] } };
    if (req.method === "POST" && req.path === "/users/@me/channels") return { body: { id: `9${req.body.recipient_id}` } };
    const dm = /^\/channels\/9(\d+)\/messages$/.exec(req.path)?.[1];
    if (req.method === "POST" && dm) {
      if (dmAnswer[dm] === "no_mutual") return { status: 403, body: { code: 50278, message: "Cannot send messages to this user due to having no mutual guilds" } };
      const id = discord.nextId();
      dms.set(id, { content: req.body.content, components: req.body.components ?? [] });
      return { body: { id } };
    }
    const kept = /^\/channels\/9\d+\/messages\/(\d+)$/.exec(req.path)?.[1];
    if (kept && req.method === "GET") return { body: dms.get(kept) ?? { content: "", components: [] } };
    if (kept && req.method === "PATCH") {
      dms.set(kept, { content: req.body.content, components: req.body.components });
      return { body: { id: kept } };
    }
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const db = pool();
  node = await createNode({
    node: "first-users-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
  });
  const base = node.url;
  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Dice Goblins', true)", [GUILD]);
  const signIn = async (name: Name) => {
    const state = new URL((await fetch(`${base}/auth/discord`, { redirect: "manual" })).headers.get("location")!).searchParams.get("state")!;
    return (await fetch(`${base}/auth/discord/callback?code=${name}:${state}&state=${state}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0]!;
  };
  const cookies = Object.fromEntries(await Promise.all(Object.keys(USERS).map(async name => [name, await signIn(name as Name)]))) as Record<Name, string>;
  const api = async (name: Name, method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie: cookies[name], ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  /** A bot of `name`'s, published, and added to `channel` (its first go-live). */
  const goLive = async (name: Name, bot: string, channel = GENERAL) => {
    const id = (await api(name, "POST", "/api/bots", { name: bot, description: "Rolls dice" })).body.id as string;
    assert.equal((await api(name, "POST", `/api/bots/${id}/release`, {})).status, 200);
    assert.equal((await api(name, "POST", `/api/bots/${id}/bindings`, { guildId: GUILD, channelId: channel })).status, 201);
    return id;
  };
  const row = async (bot: string) => (await db.query("select arm, hello_via, guild, channel, prior, offered_at, posted_at, copied_at, dismissed_at, hello_dm, hello_message from bot_go_lives where bot = $1", [bot])).rows[0];
  const dmsTo = (user: string) => discord.requests.filter(req => req.method === "POST" && req.path === `/channels/9${user}/messages`);
  const posts = (channel: string) => discord.requests.filter(req => req.method === "POST" && req.path === `/channels/${channel}/messages`);

  // A test-arm owner's first bot goes live from the web: the offer is the success screen's, and a DM card's.
  const pip = await goLive("ana", "pip");
  assert.deepEqual((await db.query("select user_id, arm, bot from first_users_owners")).rows, [{ user_id: USERS.ana.id, arm: "test", bot: pip }]);
  await until(() => dmsTo(USERS.ana.id).length === 1);
  await until(() => dms.size === 1);
  const text = "Hi, I'm pip. Here's what I can do:\n- /pip hello · Say hello\nOr start a message with my name, like “pip, hi”.";
  const card = dmsTo(USERS.ana.id)[0]!.body;
  assert.equal(card.content, `**pip is live in Dice Goblins. Want pip to say hi so your group knows it's there? It would post this in <#${GENERAL}>. Ask camel-builder to change the words or the channel.**\n> ${text.split("\n").join("\n> ")}`);
  assert.deepEqual(card.allowed_mentions, { parse: [] });
  assert.deepEqual(card.components[0].components.map((button: { label: string; custom_id?: string; url?: string }) => [button.label, button.custom_id ?? button.url]), [
    ["Post it", `fu:h:p:${pip}`], ["Copy it", `fu:h:c:${pip}`], ["Not now", `fu:h:n:${pip}`], ["Ask camel-builder", `${publicUrl}/bots/${pip}?ask=change+the+hello+post+`],
  ]);
  // A reply to the card goes to camel-builder, never to the bot they used last.
  await eventually(async () => (await row(pip)).hello_dm === "sent");
  assert.equal((await db.query("select bot from discord_sent where message = $1", [[...dms.keys()][0]])).rows[0]?.bot, "@builder");
  assert.deepEqual({ ...await row(pip), offered_at: !!(await row(pip)).offered_at }, {
    arm: "test", hello_via: "elsewhere", guild: GUILD, channel: GENERAL, prior: false, offered_at: true, posted_at: null, copied_at: null, dismissed_at: null, hello_dm: "sent", hello_message: null,
  });
  const offer = { text, guild: { id: GUILD, name: "Dice Goblins" }, channel: { id: GENERAL, name: "general" } };
  assert.deepEqual((await api("ana", "GET", `/api/bots/${pip}/hello`)).body, { offer });
  assert.equal((await api("bo", "GET", `/api/bots/${pip}/hello`)).status, 404);
  assert.equal((await api("bo", "POST", `/api/bots/${pip}/hello`, { action: "post" })).status, 404);

  // Once per bot: another channel offers nothing more.
  assert.equal((await api("ana", "POST", `/api/bots/${pip}/bindings`, { guildId: GUILD, channelId: DICE })).status, 201);
  assert.equal(dmsTo(USERS.ana.id).length, 1);
  assert.deepEqual((await api("ana", "GET", `/api/bots/${pip}/hello`)).body, { offer });

  // Its role can't send there: refused, nothing sent, saying who can fix it.
  everyone = Permissions.VIEW_CHANNEL;
  const refused = await api("ana", "POST", `/api/bots/${pip}/hello`, { action: "post" });
  assert.deepEqual([refused.status, refused.body.error.code, refused.body.error.message], [409, "cannot_post",
    "pip can't post in #general. Its role, camelBot, needs Send Messages there. Someone who manages Dice Goblins can allow it in the channel's settings, under Permissions."]);
  assert.equal(posts(GENERAL).length, 0);
  assert.equal((await row(pip)).posted_at, null);

  // Allowed: posted as the bot, mentioning no one, recorded as its message, once.
  everyone = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;
  const posted = await api("ana", "POST", `/api/bots/${pip}/hello`, { action: "post" });
  assert.equal(posted.status, 200);
  assert.equal(posts(GENERAL).length, 1);
  const message = posts(GENERAL)[0]!;
  assert.deepEqual(message.body, { content: text, allowed_mentions: { parse: [] } });
  const { rows: [sent] } = await db.query("select message, bot from discord_sent where channel = $1", [GENERAL]);
  assert.equal(sent.bot, pip);
  assert.equal(posted.body.url, `https://discord.com/channels/${GUILD}/${GENERAL}/${sent.message}`);
  assert.equal((await row(pip)).hello_message, sent.message);
  assert.deepEqual((await api("ana", "POST", `/api/bots/${pip}/hello`, { action: "post" })).body, posted.body);
  assert.equal(posts(GENERAL).length, 1);
  // The DM card says so, without its buttons; the success screen offers it no more.
  await until(() => [...dms.values()][0]!.components.length === 0);
  assert.match([...dms.values()][0]!.content, new RegExp(`\n✅ Posted in <#${GENERAL}>\\.$`));
  assert.deepEqual((await api("ana", "GET", `/api/bots/${pip}/hello`)).body, { offer: null });

  // The control arm: in the test, but offered nothing, by any path.
  const quizzy = await goLive("bo", "quizzy");
  assert.deepEqual((await db.query("select arm from first_users_owners where user_id = $1", [USERS.bo.id])).rows, [{ arm: "control" }]);
  assert.deepEqual([(await row(quizzy)).arm, (await row(quizzy)).hello_via], ["control", null]);
  assert.deepEqual((await api("bo", "GET", `/api/bots/${quizzy}/hello`)).body, { offer: null });

  // An owner with a bot live before: not in the test.
  await db.query("insert into bot_go_lives (bot, owner, prior) values ('b0000000000000077', $1, true)", [USERS.cy.id]);
  const ruby = await goLive("cy", "ruby");
  assert.equal((await db.query("select count(*)::int as n from first_users_owners where user_id = $1", [USERS.cy.id])).rows[0].n, 0);
  assert.deepEqual([(await row(ruby)).arm, (await row(ruby)).hello_via], [null, null]);

  // A DM Discord won't deliver (no mutual server): unreachable, not tried again; the success screen still offers it.
  dmAnswer[USERS.di.id] = "no_mutual";
  const sol = await goLive("di", "sol");
  await eventually(async () => (await row(sol)).hello_dm === "unreachable");
  assert.equal((await row(sol)).offered_at, null);
  assert.equal((await api("di", "GET", `/api/bots/${sol}/hello`)).body.offer.channel.id, GENERAL);
  assert.equal((await api("di", "POST", `/api/bots/${sol}/hello`, { action: "shown" })).status, 200);
  assert.ok((await row(sol)).offered_at);
  assert.equal((await api("di", "POST", `/api/bots/${sol}/hello`, { action: "dismissed" })).status, 200);
  assert.ok((await row(sol)).dismissed_at);
  assert.deepEqual((await api("di", "GET", `/api/bots/${sol}/hello`)).body, { offer: null });

  // The DM card's buttons: only the owner's; Copy it settles the card and sends the words alone, to copy.
  const tick = await goLive("ev", "tick");
  await until(() => dmsTo(USERS.ev.id).length === 1);
  const click = async (user: Name, customId: string, token: string) => {
    const body = JSON.stringify({
      id: "800000000000000001", application_id: APP, type: InteractionType.MESSAGE_COMPONENT, token, channel_id: `9${USERS[user].id}`,
      user: USERS[user], message: { id: "1", content: dmsTo(USERS.ev.id)[0]!.body.content }, data: { custom_id: customId, component_type: 2 },
    });
    const response = await fetch(`${base}/interactions`, { method: "POST", headers: { "content-type": "application/json", ...signRequest(keys.privateKey, body) }, body });
    return (await response.json()) as { type: number };
  };
  assert.equal((await click("ana", `fu:h:c:${tick}`, "tok-1")).type, 6);
  await until(() => discord.requests.some(req => req.method === "POST" && req.path === `/webhooks/${APP}/tok-1`));
  assert.deepEqual(discord.requests.find(req => req.path === `/webhooks/${APP}/tok-1`)!.body, { content: "This isn't yours to answer.", allowed_mentions: { parse: [] }, flags: 64 });
  assert.equal((await row(tick)).copied_at, null);
  assert.equal((await click("ev", `fu:h:c:${tick}`, "tok-2")).type, 6);
  await until(() => discord.requests.some(req => req.method === "POST" && req.path === `/webhooks/${APP}/tok-2`));
  assert.deepEqual(discord.requests.find(req => req.method === "POST" && req.path === `/webhooks/${APP}/tok-2`)!.body, { content: "Hi, I'm tick. Here's what I can do:\n- /tick hello · Say hello\nOr start a message with my name, like “tick, hi”.", allowed_mentions: { parse: [] } });
  const settled = discord.requests.find(req => req.method === "PATCH" && req.path === `/webhooks/${APP}/tok-2/messages/@original`)!.body;
  assert.match(settled.content, new RegExp(`\n📋 Copied below\\. Paste it in <#${GENERAL}>\\.$`));
  assert.deepEqual(settled.components, []);
  assert.ok((await row(tick)).copied_at);
  assert.equal(posts(GENERAL).length, 1);

  // `/camel add` in Discord: camel-builder isn't waiting on it, so the DM card offers it.
  const quill = (await api("ana", "POST", "/api/bots", { name: "quill", description: "Writes" })).body.id as string;
  const command = JSON.stringify({
    id: "800000000000000002", application_id: APP, type: InteractionType.APPLICATION_COMMAND, token: "tok-3", guild_id: GUILD, channel_id: DICE,
    member: { user: USERS.ana, permissions: String(Permissions.MANAGE_GUILD) },
    data: { name: "camel", type: 1, options: [{ name: "add", type: 1, options: [{ name: "bot", type: 3, value: quill }] }] },
  });
  await fetch(`${base}/interactions`, { method: "POST", headers: { "content-type": "application/json", ...signRequest(keys.privateKey, command) }, body: command });
  await eventually(async () => (await row(quill))?.hello_dm === "sent", 10_000);
  assert.deepEqual([(await row(quill)).hello_via, (await row(quill)).channel], ["elsewhere", DICE]);
  assert.match(dmsTo(USERS.ana.id).at(-1)!.body.content, /^\*\*quill is live in Dice Goblins\. .* in <#200000000000000003>\./);

  // The bots' first go-lives, as the ops events say them.
  const { rows: events } = await db.query("select kind, subject from ops_events where kind like 'hello_%' or kind = 'bot_went_live' order by id");
  assert.ok(events.some(event => event.kind === "bot_went_live" && event.subject === pip));
  assert.ok(events.some(event => event.kind === "hello_posted" && event.subject === pip));
  assert.ok(events.some(event => event.kind === "hello_copied" && event.subject === tick));
});
