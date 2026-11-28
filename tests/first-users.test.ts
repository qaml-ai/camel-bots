// First real users (src/api/first-users.ts; docs/operations/owner-notices.md, "First real users"): the A/B split by a
// salted hash, a bot's hello made from its commands, its first go-live kept (and its owner put in the test at their
// first), the hello offered once where one screen shows it (the success screen, /camel add's private answer, else a DM
// card, one a day per owner; or by camel-builder when its add card was the path), posted as the bot with no mentions
// only in its channels where its role may send, claimed so two nodes post it once, recorded as its message, and the
// readout per arm. A real node on Postgres, or FirstUsers alone, with Discord and camelRun faked at their boundaries.
import { resumeDmStop } from "./discord/dm-stops.ts";
import { AppDmStops, AppDmsStopped } from "../src/discord/dm-stops.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { migrate } from "../src/db.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { DiscordRest, InteractionType, LocalTokenVault, Permissions, type RawInteraction } from "../src/discord/index.ts";
import { FIRST_USERS, FirstUsers, HELLO_LIMITS, commandText, firstUsersArm, helloChannelOf, helloText, offerText, refusalText, type HelloDraft } from "../src/api/first-users.ts";
import { communityBucket } from "../src/api/community-card.ts";
import { helloCard, callStatus } from "../src/app/builder-dm.ts";
import { typedApproval } from "../src/shared/card-answers.ts";
import { USAGE_SQL, firstUsers as readout } from "../src/ops/queries.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519, signRequest, until } from "./discord/fakes.ts";
import { signIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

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
  assert.equal(card.content, `**${offerText(draft, "builder").replace("#general", "\\#general")}**\n> Hi, I'm pip.\n> - /pip roll · Roll dice`);
  // A server's name is words on camelBot's cards, never markdown: no masked link from camelBot.
  const phishy: HelloDraft = { ...draft, guild: { id: "100000000000000002", name: "[Claim Nitro](https://nitro.example)" } };
  assert.equal(offerText(phishy, "dm"), "pip is live in \\[Claim Nitro\\]\\(https\\://nitro.example\\). Want pip to say hi so your group knows it's there? It would post this in <#200000000000000002>. Ask camel-builder to change the words or the channel.");
  assert.ok(helloCard("in_1", `${offerText(phishy, "builder")}\n\nHi`).content.startsWith("**pip is live in \\[Claim Nitro\\]\\(https\\://nitro.example\\)."));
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
  const { pool } = await testDatabase({ upTo: "117_dm_held.sql" });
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

test("the readout: per arm, owners, offers and what came of them, bots used by someone else within 7 days, as an unbounded read says", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const TEAM = "300000000000000099";
  const owners = { t1: "300000000000000081", t2: "300000000000000082", c1: "300000000000000083", c2: "300000000000000084" };
  for (const [name, id] of [...Object.entries(owners), ["team", TEAM]]) await db.query("insert into users (id, name) values ($1, $2)", [id, name]);
  for (const [id, arm] of [[owners.t1, "test"], [owners.t2, "test"], [owners.c1, "control"], [owners.c2, "control"], [TEAM, "test"]]) {
    await db.query("insert into first_users_owners (user_id, arm, bot) values ($1, $2, 'b')", [id, arm]);
  }
  /** Events, inserted together at the end in time order (ids follow time, as in production). */
  const events: Array<{ bot: string; user: string; at: number; kind: string; acted: boolean }> = [];
  const DAY = 86_400_000;
  /** A go-live `days` ago (its bot deleted since, or not), with what came of its hello, and events by its owner or others `afterDays` later. */
  const live = async (bot: string, owner: string, arm: string, days: number, hello: Record<string, unknown>, uses: Array<{ user: string; afterDays: number; kind?: string; acted?: boolean }>, deleted = false) => {
    await db.query(`insert into bot_go_lives (bot, owner, arm, live_at, hello_via, offered_at, posted_at, copied_at, dismissed_at)
      values ($1, $2, $3, now() - make_interval(days => $4), $5, $6, $7, $8, $9)`,
      [bot, owner, arm, days, hello.via ?? null, hello.offered ? new Date() : null, hello.posted ? new Date() : null, hello.copied ? new Date() : null, hello.dismissed ? new Date() : null]);
    if (!deleted) {
      await db.query("insert into discord_bots (bot, name, manifest) values ($1, $1, '{}')", [bot]);
      await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);
    }
    for (const use of uses) events.push({ bot, user: use.user, at: Date.now() - days * DAY + use.afterDays * DAY, kind: use.kind ?? "command", acted: use.acted ?? true });
  };
  const other = "300000000000000070";
  await live("bt1", owners.t1, "test", 10, { via: "builder", offered: true, posted: true }, [{ user: other, afterDays: 2 }]);
  await live("bt2", owners.t1, "test", 9, { via: "elsewhere", offered: true, copied: true }, [{ user: owners.t1, afterDays: 1 }]);
  // Used by someone else, but only after its first 7 days (a minute after, too).
  await live("bt3", owners.t2, "test", 8, { via: "elsewhere", offered: true, dismissed: true }, [{ user: other, afterDays: 8 }, { user: other, afterDays: 7 + 1 / 1440 }]);
  await live("bt4", owners.t2, "test", 2, { via: "elsewhere" }, [{ user: other, afterDays: 1 }]);
  await live("bt5", owners.t2, "test", 9, {}, [], true);
  // A message it ignored (heard) isn't use.
  await live("bc1", owners.c1, "control", 10, {}, [{ user: other, afterDays: 1, kind: "message", acted: false }]);
  // Used a minute before its 7 days ended.
  await live("bc2", owners.c2, "control", 12, {}, [{ user: other, afterDays: 7 - 1 / 1440 }]);
  await live("bc3", owners.c1, "control", 11, {}, [], true);
  // The team's are left out, as are prior bots.
  await live("bteam", TEAM, "test", 10, { via: "builder", offered: true, posted: true }, [{ user: other, afterDays: 1 }]);
  await db.query("insert into bot_go_lives (bot, owner, prior, live_at) values ('bprior', $1, true, now() - interval '30 days')", [owners.c1]);
  // Other bots' events around them, so each bot's span of ids holds others' too.
  for (let day = 0; day < 14; day++) events.push({ bot: "bnoise", user: other, at: Date.now() - day * DAY, kind: "command", acted: true });
  for (const event of events.sort((a, b) => a.at - b.at)) {
    await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, acted, worked, at) values ($1, 1, $2, true, 1, 'n', $3, $4, false, $5)`,
      [event.bot, event.kind, event.user, event.acted, new Date(event.at)]);
  }
  // The tips (src/ops/first-user-notices.ts): a follow-up posted from, a first-user notice stopped, one in the control arm.
  await db.query(`insert into first_user_notices (bot, user_id, kind, via, result, answer) values
    ('bt2', $1, 'follow_up', 'dm', 'sent', 'posted'), ('bt3', $2, 'first_user', 'dm', 'unreachable', null), ('bt3', $2, 'first_user', 'email', 'sent', 'stopped'),
    ('bc1', $3, 'first_user', 'dm', 'sent', null)`, [owners.t1, owners.t2, owners.c1]);
  const rows = await readout(db, [TEAM]);
  assert.deepEqual(rows, [
    {
      arm: "test", owners: 2, bots: 5, deleted: 1, offers: 3, offers_builder: 1, offers_elsewhere: 2, posted: 1, copied: 1, dismissed: 1,
      bots_7d: 4, used_by_others_7d: 1, used_by_others_7d_pct: 25, owners_7d: 2, owners_used_by_others_7d: 1, used_by_others_so_far: 2,
      follow_ups: 1, follow_up_posted: 1, first_user_notices: 1, tips_stopped: 1,
    },
    {
      arm: "control", owners: 2, bots: 3, deleted: 1, offers: 0, offers_builder: 0, offers_elsewhere: 0, posted: 0, copied: 0, dismissed: 0,
      bots_7d: 3, used_by_others_7d: 1, used_by_others_7d_pct: 33.3, owners_7d: 2, owners_used_by_others_7d: 1, used_by_others_so_far: 1,
      follow_ups: 0, follow_up_posted: 0, first_user_notices: 1, tips_stopped: 0,
    },
  ]);
  // Read by each bot's span of event ids, it says what reading every event of each bot says.
  const { rows: unbounded } = await db.query(`
    select l.arm, count(*) filter (where l.live_at < now() - interval '7 days' and u.others)::int as used_by_others_7d, count(*) filter (where u.others)::int as used_by_others_so_far
    from bot_go_lives l cross join lateral (select exists (select 1 from bot_events e where e.bot = l.bot and e.at >= l.live_at and e.at < l.live_at + interval '7 days'
      and e.user_id <> l.owner and ${USAGE_SQL("e")} = 'used') as others) u
    where not l.prior and l.arm is not null and l.owner <> $1 group by l.arm order by l.arm desc`, [TEAM]);
  assert.deepEqual(rows.map(row => ({ arm: row.arm, used_by_others_7d: row.used_by_others_7d, used_by_others_so_far: row.used_by_others_so_far })), unbounded);
});

test("where a hello goes where a bot hears every channel: #general, the system channel, a general-like name, the first", () => {
  const channels = [{ id: "1", name: "welcome" }, { id: "2", name: "general-chat" }, { id: "3", name: "General" }];
  assert.equal(helloChannelOf(channels, "1")?.id, "3");
  assert.equal(helloChannelOf(channels.slice(0, 2), "1")?.id, "1");
  assert.equal(helloChannelOf(channels.slice(0, 2), null)?.id, "2");
  assert.equal(helloChannelOf(channels.slice(0, 2), "9")?.id, "2");
  assert.equal(helloChannelOf([{ id: "4", name: "lobby" }], null)?.id, "4");
  assert.equal(helloChannelOf([], "1"), null);
});

test("camelBot's DM card: one a day per owner, its buttons, a reply's note for camel-builder; only channels it's added to; two nodes post once; two go-lives at once enroll once", async () => {
  const discord = await new FakeRest().start();
  after(() => discord.stop());
  const { pool } = await testDatabase();
  const db = pool();
  const APP = "500000000000000001";
  const GUILD = "100000000000000002";
  const GENERAL = "200000000000000002";
  const DICE = "200000000000000003";
  const publicUrl = "https://bots.example";
  const ids = { ana: "300000000000000020", cy: "300000000000000021", di: "300000000000000025", ev: "300000000000000027" };
  for (const [name, id] of Object.entries(ids)) await db.query("insert into users (id, name) values ($1, $2)", [id, name]);
  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Dice Goblins', true)", [GUILD]);
  await db.query("insert into bot_channels (channel, guild, name) values ($1, $3, 'general'), ($2, $3, 'dice')", [GENERAL, DICE, GUILD]);
  /** Users whose DMs Discord refuses (no mutual server); the DM cards kept, by message id. */
  const noMutual = new Set([ids.di]);
  const cards = new Map<string, { content: string; components: unknown[] }>();
  discord.handler = req => {
    if (req.method === "POST" && req.path === "/users/@me/channels") return { body: { id: `9${req.body.recipient_id}` } };
    const dm = /^\/channels\/9(\d+)\/messages$/.exec(req.path)?.[1];
    if (req.method === "POST" && dm) {
      if (noMutual.has(dm)) return { status: 403, body: { code: 50278, message: "Cannot send messages to this user due to having no mutual guilds" } };
      const id = discord.nextId();
      cards.set(id, { content: req.body.content, components: req.body.components });
      return { body: { id } };
    }
    return undefined;
  };
  const posts: Array<{ bot: string; channel: string; content: string }> = [];
  let postMs = 0;
  /** A node's FirstUsers: Discord faked, the post as the bot faked (slow when postMs says). */
  const node = () => new FirstUsers({
    db, publicUrl, rest: new DiscordRest({ token: "bot-token", baseUrl: discord.url, dmStops: new AppDmStops(db, "camel") }), applicationId: APP,
    post: async (bot, channel, content) => {
      posts.push({ bot, channel, content });
      await new Promise(resolve => setTimeout(resolve, postMs));
      return { posted: discord.nextId(), guild: GUILD };
    },
    channels: async () => [{ id: GENERAL, name: "general" }, { id: DICE, name: "dice" }],
    recordSent: async (bot, channel, message) => void await db.query("insert into discord_sent (channel, message, bot) values ($1, $2, $3)", [channel, message, bot]),
  });
  const hellos = node();
  /** A bot of `owner`'s in #general, live for the first time now. */
  const live = async (bot: string, owner: string) => {
    await db.query("insert into discord_bots (bot, name, manifest) values ($1, $2, '{}')", [bot, bot.replace(/^b0+/, "bot")]);
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);
    await db.query("insert into discord_bindings (bot, guild, channels) values ($1, $2, array[$3])", [bot, GUILD, GENERAL]);
    return hellos.wentLive(bot, owner, GUILD, GENERAL);
  };
  const row = async (bot: string) => (await db.query("select arm, hello_via, hello_dm, offered_at, posted_at, dismissed_at, hello_message from bot_go_lives where bot = $1", [bot])).rows[0];
  const dmPosts = (user: string) => discord.requests.filter(req => req.method === "POST" && req.path === `/channels/9${user}/messages`);

  // Two of an owner's bots going live at the same moment: they're in the test once, and both bots have their arm.
  assert.deepEqual(await Promise.all([live("b000000000000001", ids.ana), live("b000000000000002", ids.ana)]), [true, true]);
  assert.deepEqual((await db.query("select user_id, arm from first_users_owners")).rows, [{ user_id: ids.ana, arm: "test" }]);
  assert.deepEqual([(await row("b000000000000001")).arm, (await row("b000000000000002")).arm], ["test", "test"]);
  assert.equal(await hellos.wentLive("b000000000000001", ids.ana, GUILD, DICE), false);

  // Shown on a DM card only when no screen shows it (an install link opened signed out): its words, its buttons, and a
  // link to ask camel-builder; recorded as camel-builder's, so a reply goes there.
  assert.equal(await hellos.offer(ids.ana, "b000000000000001", "elsewhere", "dm"), true);
  await eventually(async () => (await row("b000000000000001")).hello_dm === "sent");
  const [card] = dmPosts(ids.ana);
  assert.equal(card!.body.content, `**bot1 is live in Dice Goblins. Want bot1 to say hi so your group knows it's there? It would post this in <#${GENERAL}>. Ask camel-builder to change the words or the channel.**\n> Hi, I'm bot1, the new bot here.`);
  assert.deepEqual(card!.body.allowed_mentions, { parse: [] });
  assert.deepEqual(card!.body.components[0].components.map((button: { label: string; custom_id?: string; url?: string }) => [button.label, button.custom_id ?? button.url]), [
    ["Post it", "fu:h:p:b000000000000001"], ["Copy it", "fu:h:c:b000000000000001"], ["Not now", "fu:h:n:b000000000000001"],
    ["Ask camel-builder", `${publicUrl}/bots/b000000000000001?ask=change+the+hello+post+`],
  ]);
  const cardId = [...cards.keys()][0]!;
  assert.equal((await db.query("select bot from discord_sent where message = $1", [cardId])).rows[0]?.bot, "@builder");
  assert.ok((await row("b000000000000001")).offered_at);
  // A second in the same day: none sent (the success screen and camel-builder still offer it).
  assert.equal(await hellos.offer(ids.ana, "b000000000000002", "elsewhere", "dm"), true);
  await eventually(async () => (await row("b000000000000002")).hello_dm === "capped");
  assert.equal(dmPosts(ids.ana).length, 1);
  // Shown on the web instead: no DM card at all.
  await live("b000000000000003", ids.cy);
  assert.equal(await hellos.offer(ids.cy, "b000000000000003", "elsewhere", "web"), true);
  assert.equal((await row("b000000000000003")).hello_dm, null);
  // Discord won't deliver it: unreachable, not tried again, and not shown.
  await live("b000000000000004", ids.di);
  await hellos.offer(ids.di, "b000000000000004", "elsewhere", "dm");
  await eventually(async () => (await row("b000000000000004")).hello_dm === "unreachable");
  assert.equal((await row("b000000000000004")).offered_at, null);

  await assert.rejects(new AppDmStops(db, "camel").stop(340002), AppDmsStopped);
  await db.query("update first_users_owners set hello_dm_at = null where user_id=$1", [ids.di]);
  const opens = discord.find("POST", "/users/@me/channels").length;
  await live("b000000000000024", ids.di);
  await hellos.offer(ids.di, "b000000000000024", "elsewhere", "dm");
  await eventually(async () => (await row("b000000000000024")).hello_dm === "failed");
  assert.equal((await row("b000000000000024")).offered_at, null);
  assert.equal(discord.find("POST", "/users/@me/channels").length, opens);
  await resumeDmStop(db);

  // A DM reply to the card: camel-builder is told which bot and channel. Only for the card's owner and that card.
  assert.equal(await hellos.cardNote(ids.ana, cardId), [
    "<hello-card>",
    "The person is replying to camelBot's DM card that offered to post @bot1's hello in #general (Dice Goblins). If they want other words or another channel, call post_hello for @bot1 with them; if they want it posted as it is, call post_hello with nothing changed.",
    "</hello-card>",
  ].join("\n"));
  assert.equal(await hellos.cardNote(ids.cy, cardId), null);
  assert.equal(await hellos.cardNote(ids.ana, "900000000000000999"), null);

  // The card's buttons: acknowledged at once, then done as its owner; the card says how it went, without its buttons.
  const click = async (user: string, customId: string, token: string) => {
    const response = hellos.component({
      id: "800000000000000001", application_id: APP, type: 3, token, channel_id: `9${user}`, user: { id: user, username: "u" },
      message: { id: cardId, content: card!.body.content }, data: { custom_id: customId, component_type: 2 },
    } as unknown as RawInteraction);
    assert.equal(((await response.json()) as { type: number }).type, 6);
  };
  const settled = (token: string) => discord.requests.find(req => req.method === "PATCH" && req.path === `/webhooks/${APP}/${token}/messages/@original`)?.body;
  const followUp = (token: string) => discord.requests.find(req => req.method === "POST" && req.path === `/webhooks/${APP}/${token}`)?.body;
  // Someone else's click: told privately, nothing done.
  await click(ids.cy, "fu:h:n:b000000000000001", "t-1");
  await until(() => !!followUp("t-1"));
  assert.deepEqual(followUp("t-1"), { content: "This isn't yours to answer.", allowed_mentions: { parse: [] }, flags: 64 });
  // A host that keeps its request open for the click (a Cloudflare Worker) gets its work: done once that settles.
  const given: Promise<unknown>[] = [];
  hellos.component({
    id: "800000000000000002", application_id: APP, type: 3, token: "t-0", channel_id: `9${ids.cy}`, user: { id: ids.cy, username: "u" },
    message: { id: cardId, content: card!.body.content }, data: { custom_id: "fu:h:n:b000000000000001", component_type: 2 },
  } as unknown as RawInteraction, work => given.push(work));
  assert.equal(given.length, 1);
  await given[0];
  assert.deepEqual(followUp("t-0"), { content: "This isn't yours to answer.", allowed_mentions: { parse: [] }, flags: 64 });
  // Not now: kept, and nothing posted after it (a Post it on the same card only says so).
  await click(ids.ana, "fu:h:n:b000000000000001", "t-2");
  await until(() => !!settled("t-2"));
  assert.deepEqual(settled("t-2"), { content: `${card!.body.content}\n-# Not now`, components: [], allowed_mentions: { parse: [] } });
  assert.ok((await row("b000000000000001")).dismissed_at);
  await click(ids.ana, "fu:h:p:b000000000000001", "t-3");
  await until(() => !!settled("t-3"));
  assert.equal(settled("t-3").content, `${card!.body.content}\n-# Not now`);
  assert.equal(posts.length, 0);
  // Post it: posted once as the bot; the card says where, its link on a line of its own.
  await live("b000000000000005", ids.ev);
  await hellos.offer(ids.ev, "b000000000000005", "elsewhere", "dm");
  await eventually(async () => (await row("b000000000000005")).hello_dm === "sent");
  await click(ids.ev, "fu:h:p:b000000000000005", "t-4");
  await until(() => !!settled("t-4"));
  const message = (await row("b000000000000005")).hello_message as string;
  assert.deepEqual(posts, [{ bot: "b000000000000005", channel: GENERAL, content: "Hi, I'm bot5, the new bot here." }]);
  assert.equal(settled("t-4").content, `${card!.body.content}\n✅ Posted in <#${GENERAL}>.\nhttps://discord.com/channels/${GUILD}/${GENERAL}/${message}`);
  await click(ids.ev, "fu:h:p:b000000000000005", "t-5");
  await until(() => !!settled("t-5"));
  assert.equal(posts.length, 1);

  // No open offer (the control arm, a bot live before the test, one dismissed): nothing to post.
  assert.deepEqual(await hellos.postOffer(ids.ana, "b000000000000001"), { closed: "There's no hello to post for this bot." });

  // Two nodes' Post it at the same moment (the web and the DM card, say): claimed on the database, posted once, and both
  // answer with its link.
  postMs = 300;
  const posting = await Promise.all([hellos.postOffer(ids.cy, "b000000000000003"), node().postOffer(ids.cy, "b000000000000003")]);
  postMs = 0;
  assert.equal(posts.filter(post => post.bot === "b000000000000003").length, 1);
  assert.ok("posted" in posting[0]!);
  assert.deepEqual(posting[1], posting[0]);
  assert.equal((await db.query("select posting_at from bot_go_lives where bot = 'b000000000000003'")).rows[0].posting_at, null);
  // A claim left by a node that stopped while posting is taken over after 2 minutes, not before.
  await db.query("update bot_go_lives set posting_at = now() - interval '30 seconds', hello_message = null, posted_at = null where bot = 'b000000000000003'");
  const started = Date.now();
  assert.deepEqual(await hellos.post(ids.cy, await hellos.draft(ids.cy, "b000000000000003"), { again: false }).then(result => "refused" in result && result.refused), "bot3's hello is being posted right now. Look in #general in a moment.");
  assert.ok(Date.now() - started >= HELLO_LIMITS.waitMs - 50);
  await db.query("update bot_go_lives set posting_at = now() - interval '3 minutes' where bot = 'b000000000000003'");
  assert.ok("posted" in await hellos.postOffer(ids.cy, "b000000000000003"));
  assert.equal(posts.filter(post => post.bot === "b000000000000003").length, 2);

  // Only a channel it's added to, by name or id; and once taken out of where it went live, never there by default.
  await assert.rejects(hellos.draft(ids.ana, "b000000000000002", { channel: "#dice" }), { code: "unknown_channel", message: "@bot2 isn't added to a channel called #dice. Its hello can go only in a channel it's added to." });
  await assert.rejects(hellos.draft(ids.ana, "b000000000000002", { channel: DICE }), { code: "unknown_channel", message: "@bot2 isn't added to that channel. Its hello can go only in a channel it's added to." });
  await db.query("update discord_bindings set channels = array[$2] where bot = $1", ["b000000000000002", DICE]);
  assert.deepEqual((await hellos.draft(ids.ana, "b000000000000002")).channel, { id: DICE, name: "dice" });
  await assert.rejects(hellos.draft(ids.ana, "b000000000000002", { channel: "general" }), { code: "unknown_channel" });
  // Where it hears every channel: any of them, and by default where it went live.
  await db.query("update discord_bindings set channels = '{}', all_channels = true where bot = $1", ["b000000000000002"]);
  assert.deepEqual((await hellos.draft(ids.ana, "b000000000000002")).channel, { id: GENERAL, name: "general" });
  assert.deepEqual((await hellos.draft(ids.ana, "b000000000000002", { channel: "dice" })).channel, { id: DICE, name: "dice" });

  // Editing a card after an action on the web can trip the pause. Its message and channel suffice for the edit.
  const cardPath = `/channels/9${ids.ana}/messages/${cardId}`;
  const previous = discord.handler;
  discord.handler = req => {
    if (req.path === cardPath && req.method === "GET") return { body: cards.get(cardId)! };
    if (req.path === cardPath && req.method === "PATCH") return { status: 403, body: { code: 340002, message: "Denied" } };
    return previous(req);
  };
  await hellos.record(ids.ana, "b000000000000001", "copied");
  const trigger = async () => (await db.query("select trigger from app_dm_stops where app = 'camel'")).rows[0]?.trigger;
  await eventually(async () => !!(await trigger()));
  assert.deepEqual(await trigger(), { kind: "notice", notice: "hello", code: 340002, message: "Denied" });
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

test("the hello at a bot's first go-live: offered once where a screen shows it (the web, /camel add's answer), posted as the bot where it may, and kept", { skip, timeout: 180_000 }, async () => {
  assert.deepEqual(Object.entries(USERS).map(([name, user]) => [name, firstUsersArm(user.id)]), [["ana", "test"], ["bo", "control"], ["cy", "test"], ["di", "test"], ["ev", "test"]]);
  const APP = "500000000000000001";
  const GUILD = "100000000000000002";
  const GENERAL = "200000000000000002";
  const DICE = "200000000000000003";
  const publicUrl = "https://bots.example";
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new LocalWorkerdExec();
  const keys = ed25519();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  /** What @everyone may do in the server. */
  let everyone = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;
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
    // Where camel bots share the server, each posts as its look, through a webhook of the shared app's.
    if (req.method === "GET" && /^\/channels\/\d+\/webhooks$/.test(req.path)) return { body: [] };
    if (req.method === "POST" && /^\/channels\/\d+\/webhooks$/.test(req.path)) return { body: { id: "600000000000000001", token: "hook-token" } };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const db = pool();
  node = await createNode({
    node: "first-users-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
  });
  const base = node.url;
  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Dice Goblins', true)", [GUILD]);
  const cookies = Object.fromEntries(await Promise.all(Object.keys(USERS).map(async name => [name, await signIn(base, name)]))) as Record<Name, string>;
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

  // A test-arm owner's first bot goes live from the web: the success screen offers it, and nothing else (no DM card).
  const pip = await goLive("ana", "pip");
  assert.deepEqual((await db.query("select user_id, arm, bot from first_users_owners")).rows, [{ user_id: USERS.ana.id, arm: "test", bot: pip }]);
  const text = "Hi, I'm pip. Here's what I can do:\n- /pip hello · Say hello\nOr start a message with my name, like “pip, hi”.";
  const offer = { text, guild: { id: GUILD, name: "Dice Goblins" }, channel: { id: GENERAL, name: "general" } };
  assert.deepEqual((await api("ana", "GET", `/api/bots/${pip}/hello`)).body, { offer });
  assert.deepEqual(await row(pip), {
    arm: "test", hello_via: "elsewhere", guild: GUILD, channel: GENERAL, prior: false, offered_at: null, posted_at: null, copied_at: null, dismissed_at: null, hello_dm: null, hello_message: null,
  });
  assert.equal((await api("ana", "POST", `/api/bots/${pip}/hello`, { action: "shown" })).status, 200);
  assert.ok((await row(pip)).offered_at);
  assert.equal((await api("bo", "GET", `/api/bots/${pip}/hello`)).status, 404);
  assert.equal((await api("bo", "POST", `/api/bots/${pip}/hello`, { action: "post" })).status, 404);

  // Once per bot: another channel offers nothing more.
  assert.equal((await api("ana", "POST", `/api/bots/${pip}/bindings`, { guildId: GUILD, channelId: DICE })).status, 201);
  assert.deepEqual((await api("ana", "GET", `/api/bots/${pip}/hello`)).body, { offer });

  // Its role can't send there: refused, nothing sent, saying who can fix it.
  everyone = Permissions.VIEW_CHANNEL;
  const refused = await api("ana", "POST", `/api/bots/${pip}/hello`, { action: "post" });
  assert.deepEqual([refused.status, refused.body.error.code, refused.body.error.message], [409, "cannot_post",
    "pip can't post in #general. Its role, camelBot, needs Send Messages there. Someone who manages Dice Goblins can allow it in the channel's settings, under Permissions."]);
  assert.equal(posts(GENERAL).length, 0);
  assert.equal((await row(pip)).posted_at, null);

  // Allowed: posted as the bot, mentioning no one, with its nonce, recorded as its message, once.
  everyone = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;
  const posted = await api("ana", "POST", `/api/bots/${pip}/hello`, { action: "post" });
  assert.equal(posted.status, 200);
  assert.equal(posts(GENERAL).length, 1);
  const { nonce, ...body } = posts(GENERAL)[0]!.body;
  assert.deepEqual(body, { content: text, allowed_mentions: { parse: [] }, enforce_nonce: true });
  assert.match(nonce, /^[\w-]{25}$/);
  const { rows: [sent] } = await db.query("select message, bot from discord_sent where channel = $1", [GENERAL]);
  assert.equal(sent.bot, pip);
  assert.equal(posted.body.url, `https://discord.com/channels/${GUILD}/${GENERAL}/${sent.message}`);
  assert.equal((await row(pip)).hello_message, sent.message);
  assert.deepEqual((await api("ana", "POST", `/api/bots/${pip}/hello`, { action: "post" })).body, posted.body);
  assert.equal(posts(GENERAL).length, 1);
  assert.deepEqual((await api("ana", "GET", `/api/bots/${pip}/hello`)).body, { offer: null });
  assert.equal(dmsTo(USERS.ana.id).length, 0);

  // The control arm: in the test, but offered nothing, by any path, and nothing to post.
  const quizzy = await goLive("bo", "quizzy");
  assert.deepEqual((await db.query("select arm from first_users_owners where user_id = $1", [USERS.bo.id])).rows, [{ arm: "control" }]);
  assert.deepEqual([(await row(quizzy)).arm, (await row(quizzy)).hello_via], ["control", null]);
  assert.deepEqual((await api("bo", "GET", `/api/bots/${quizzy}/hello`)).body, { offer: null });
  const control = await api("bo", "POST", `/api/bots/${quizzy}/hello`, { action: "post" });
  assert.deepEqual([control.status, control.body.error.code], [409, "no_offer"]);

  // An owner with a bot live before: not in the test, and nothing to post.
  await db.query("insert into bot_go_lives (bot, owner, prior) values ('b0000000000000077', $1, true)", [USERS.cy.id]);
  const ruby = await goLive("cy", "ruby");
  assert.equal((await db.query("select count(*)::int as n from first_users_owners where user_id = $1", [USERS.cy.id])).rows[0].n, 0);
  assert.deepEqual([(await row(ruby)).arm, (await row(ruby)).hello_via], [null, null]);
  assert.equal((await api("cy", "POST", `/api/bots/${ruby}/hello`, { action: "post" })).body.error.code, "no_offer");
  assert.equal(posts(GENERAL).length, 1);

  // Not now on the success screen: kept, and then there's nothing to post.
  const sol = await goLive("di", "sol");
  assert.equal((await api("di", "GET", `/api/bots/${sol}/hello`)).body.offer.channel.id, GENERAL);
  assert.equal((await api("di", "POST", `/api/bots/${sol}/hello`, { action: "dismissed" })).status, 200);
  assert.ok((await row(sol)).dismissed_at);
  assert.deepEqual((await api("di", "GET", `/api/bots/${sol}/hello`)).body, { offer: null });
  assert.equal((await api("di", "POST", `/api/bots/${sol}/hello`, { action: "post" })).body.error.code, "no_offer");

  // `/camel add` in Discord: camel-builder isn't waiting on it, so its private answer in that channel offers it, as
  // camelBot's card. No DM.
  const interact = async (body: Record<string, unknown>) => {
    const raw = JSON.stringify({ application_id: APP, guild_id: GUILD, channel_id: DICE, ...body });
    return (await fetch(`${base}/interactions`, { method: "POST", headers: { "content-type": "application/json", ...signRequest(keys.privateKey, raw) }, body: raw })).json() as Promise<{ type: number; data?: { content: string; components?: any[]; flags?: number } }>;
  };
  /** `/camel add <bot>` here as `user`: its private answer (at once, or edited in after its "thinking…"). */
  const camelAdd = async (user: Name, bot: string, token: string) => {
    const answer = await interact({
      id: discord.nextId(), type: InteractionType.APPLICATION_COMMAND, token, member: { user: USERS[user], permissions: String(Permissions.MANAGE_GUILD) },
      data: { name: "camel", type: 1, options: [{ name: "add", type: 1, options: [{ name: "bot", type: 3, value: bot }] }] },
    });
    assert.equal(answer.data?.flags, 64);
    if (answer.type === 4) return answer.data!;
    await until(() => discord.requests.some(req => req.method === "PATCH" && req.path === `/webhooks/${APP}/${token}/messages/@original`), 20_000);
    return discord.requests.find(req => req.method === "PATCH" && req.path === `/webhooks/${APP}/${token}/messages/@original`)!.body as { content: string; components?: any[] };
  };
  const tick = (await api("ev", "POST", "/api/bots", { name: "tick", description: "Ticks" })).body.id as string;
  const added = await camelAdd("ev", tick, "tok-1");
  const tickText = "Hi, I'm tick. Here's what I can do:\n- /tick hello · Say hello\nOr start a message with my name, like “tick, hi”.";
  const tickCard = `**tick is live in Dice Goblins. Want tick to say hi so your group knows it's there? It would post this in <#${DICE}>. Ask camel-builder to change the words or the channel.**\n> ${tickText.split("\n").join("\n> ")}`;
  assert.equal(added.content, `tick is in <#${DICE}> now. Type / here to use its commands.\n\n${tickCard}`);
  assert.deepEqual(added.components![0].components.map((button: { label: string; custom_id?: string; url?: string }) => [button.label, button.custom_id ?? button.url]), [
    ["Post it", `fu:h:p:${tick}`], ["Copy it", `fu:h:c:${tick}`], ["Not now", `fu:h:n:${tick}`], ["Ask camel-builder", `${publicUrl}/bots/${tick}?ask=change+the+hello+post+`],
  ]);
  assert.deepEqual([(await row(tick)).hello_via, (await row(tick)).channel, (await row(tick)).hello_dm, !!(await row(tick)).offered_at], ["elsewhere", DICE, null, true]);
  assert.equal(dmsTo(USERS.ev.id).length, 0);

  // Its buttons there: only the owner's; Copy it sends the words alone, for them only (it's a server channel).
  const click = async (user: Name, customId: string, token: string, content: string) => (await interact({
    id: discord.nextId(), type: InteractionType.MESSAGE_COMPONENT, token, member: { user: USERS[user], permissions: "0" },
    message: { id: "1", content, flags: 64 }, data: { custom_id: customId, component_type: 2 },
  })).type;
  const followUp = (token: string) => discord.requests.find(req => req.method === "POST" && req.path === `/webhooks/${APP}/${token}`)?.body;
  const settled = (token: string) => discord.requests.find(req => req.method === "PATCH" && req.path === `/webhooks/${APP}/${token}/messages/@original`)?.body;
  assert.equal(await click("ana", `fu:h:c:${tick}`, "tok-2", added.content), 6);
  await until(() => !!followUp("tok-2"));
  assert.deepEqual(followUp("tok-2"), { content: "This isn't yours to answer.", allowed_mentions: { parse: [] }, flags: 64 });
  assert.equal(await click("ev", `fu:h:c:${tick}`, "tok-3", added.content), 6);
  await until(() => !!followUp("tok-3") && !!settled("tok-3"));
  assert.deepEqual(followUp("tok-3"), { content: tickText, allowed_mentions: { parse: [] }, flags: 64 });
  assert.deepEqual(settled("tok-3"), { content: `${added.content}\n📋 Copied below. Paste it in <#${DICE}>.`, components: [], allowed_mentions: { parse: [] } });
  assert.ok((await row(tick)).copied_at);

  // Post it on another's: posted in that channel, once, as its look (camel bots share the server now: a webhook persona,
  // not camelBot); the answer says where, its link on its own line.
  const tock = (await api("ev", "POST", "/api/bots", { name: "tock", description: "Tocks" })).body.id as string;
  const another = await camelAdd("ev", tock, "tok-4");
  assert.equal(await click("ev", `fu:h:p:${tock}`, "tok-5", another.content), 6);
  await until(() => !!settled("tok-5"));
  const tockMessage = (await row(tock)).hello_message as string;
  const hooked = () => discord.requests.filter(req => req.method === "POST" && req.path.startsWith("/webhooks/600000000000000001/hook-token"));
  assert.deepEqual(hooked().map(req => [req.body.content, req.body.username, req.body.allowed_mentions]), [[
    "Hi, I'm tock. Here's what I can do:\n- /tock hello · Say hello\nOr start a message with my name, like “tock, hi”.", "tock", { parse: [] },
  ]]);
  assert.equal(posts(DICE).length, 0);
  assert.equal((await db.query("select bot from discord_sent where message = $1", [tockMessage])).rows[0]?.bot, tock);
  assert.deepEqual(settled("tok-5"), { content: `${another.content}\n✅ Posted in <#${DICE}>.\nhttps://discord.com/channels/${GUILD}/${DICE}/${tockMessage}`, components: [], allowed_mentions: { parse: [] } });
  assert.equal(await click("ev", `fu:h:p:${tock}`, "tok-6", another.content), 6);
  await until(() => !!settled("tok-6"));
  assert.equal(hooked().length, 1);

  // The bots' first go-lives, as the ops events say them.
  const { rows: events } = await db.query("select kind, subject from ops_events where kind like 'hello_%' or kind = 'bot_went_live' order by id");
  assert.ok(events.some(event => event.kind === "bot_went_live" && event.subject === pip));
  assert.ok(events.some(event => event.kind === "hello_posted" && event.subject === pip));
  assert.ok(events.some(event => event.kind === "hello_copied" && event.subject === tick));
  assert.ok(events.some(event => event.kind === "hello_posted" && event.subject === tock));
});
