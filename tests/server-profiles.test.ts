// Per-server bot profiles on the shared app (src/discord/server-profiles.ts): the identity rules, the queue and what
// it sends Discord, with Postgres and Discord faked at its HTTP boundary.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DiscordRest, MADE_WITH_LINE, PgBotDirectory, ProfileError, ServerProfiles, aboutMeForDiscord, cleanText, identityOf, parseImage, PROFILE_LIMITS } from "../src/discord/index.ts";
import { FakeRest, type FakeResponse } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const G1 = "100000000000000011";
const G2 = "100000000000000012";
const ANA = "300000000000000001";
const BO = "300000000000000002";

const png = (size = 64) => `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(size)]).toString("base64")}`;
const gif = () => `data:image/gif;base64,${Buffer.concat([Buffer.from("GIF89a"), randomBytes(16)]).toString("base64")}`;
/** A bio as Discord gets it: the made-with line after it. */
const about = (text: string) => aboutMeForDiscord(text, "camelApp");

test("images, names and bios are checked as Discord takes them", () => {
  const image = parseImage(png(), "avatar");
  assert.equal(image.type, "image/png");
  assert.match(image.hash, /^[0-9a-f]{32}$/);
  assert.equal(parseImage(gif(), "banner").type, "image/gif");
  const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: unknown) => error instanceof ProfileError && error.code === code);
  // WebP isn't among the formats Discord's image data takes; a type that isn't what the bytes are is refused.
  refused(() => parseImage(`data:image/webp;base64,${randomBytes(20).toString("base64")}`, "avatar"), "invalid_image");
  refused(() => parseImage(png().replace("image/png", "image/jpeg"), "avatar"), "invalid_image");
  refused(() => parseImage("https://example.com/cat.png", "avatar"), "invalid_image");
  refused(() => parseImage(png(PROFILE_LIMITS.imageBytes), "avatar"), "image_too_large");

  assert.equal(cleanText("  Mochi   the  Goblin ", "displayName"), "Mochi the Goblin");
  assert.equal(cleanText("   ", "displayName"), null);
  assert.equal(cleanText("Rolls dice.\n\n\n\nAsk me!", "bio"), "Rolls dice.\n\nAsk me!");
  refused(() => cleanText("x".repeat(33), "displayName"), "invalid_request");
  refused(() => cleanText("x".repeat(191), "bio"), "invalid_request");
  // Room for the made-with line Camel adds at the end: 150 characters, an emoji one.
  assert.equal(cleanText("🎲".repeat(150), "bio"), "🎲".repeat(150));
  assert.throws(() => cleanText("x".repeat(151), "bio"), { message: `About me fits 150 characters, plus the line Camel adds at the end: "${MADE_WITH_LINE}". This one has 151.` });
  for (const name of ["camel", "Camel Builder", "camel-bots", "Discord", "clyde"]) refused(() => cleanText(name, "displayName"), "reserved");
  assert.equal(cleanText("camelot", "displayName"), "camelot");
});

test("a server's identity: the first bot added there with a profile, else none", () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 9, 12, 12, minutes));
  const pebble = { bot: "b0000000000000001", name: "pebble", boundAt: at(0), hasProfile: false };
  const mochi = { bot: "b0000000000000002", name: "mochi", boundAt: at(5), hasProfile: true };
  const kit = { bot: "b0000000000000003", name: "kit", boundAt: at(9), hasProfile: true };
  assert.equal(identityOf([]), null);
  assert.equal(identityOf([pebble]), null);
  // By when each was added, not the list's order; one without a profile is passed over.
  assert.equal(identityOf([pebble, kit, mochi])?.bot, mochi.bot);
  assert.equal(identityOf([kit, pebble])?.bot, kit.bot);
});

test("profiles reach Discord through the queue: only what changed, the identity rules, refusals and retries", { timeout: 60_000 }, async () => {
  const discord = await new FakeRest().start();
  const { pool } = await testDatabase();
  const db = pool();
  const rest = new DiscordRest({ token: "bot-token", baseUrl: discord.url });
  const directory = new PgBotDirectory(db);
  const profiles = new ServerProfiles({ db, rest, batch: 10 });
  // What Discord answers to the next PATCHes of a server's member, in order (then 200).
  const answers = new Map<string, FakeResponse[]>();
  discord.handler = req => {
    const guild = /^\/guilds\/(\d+)\/members\/@me$/.exec(req.path)?.[1];
    if (req.method === "PATCH" && guild) return answers.get(guild)?.shift() ?? { body: { user: { id: "999" }, nick: req.body.nick ?? null } };
    return undefined;
  };
  const patches = (guild: string) => discord.find("PATCH", `/guilds/${guild}/members/@me`).map(req => req.body);
  try {
    for (const [id, name] of [[ANA, "Ana"], [BO, "Bo"]]) await db.query("insert into users (id, name) values ($1, $2)", [id, name]);
    const bot = async (id: string, owner: string, name: string, emoji = "🤖") => {
      await db.query("insert into app_bots (bot, owner, avatar_emoji) values ($1, $2, $3)", [id, owner, emoji]);
      await directory.createBot({ id, name });
      return id;
    };
    const pebble = await bot("b0000000000000001", ANA, "pebble", "🪨");
    const mochi = await bot("b0000000000000002", BO, "mochi", "🎲");
    // Everything due now (no debounce), applied until nothing is left.
    const run = async () => {
      await db.query("update guild_bot_profiles set due_at = now() where due_at is not null and attempts = 0");
      while (await profiles.runDue()) await db.query("update guild_bot_profiles set due_at = now() where due_at is not null and attempts = 0");
    };
    const row = async (guild: string) => (await db.query("select * from guild_bot_profiles where guild = $1", [guild])).rows[0];

    // Added with no profile: camel's own look, which the member has already. Nothing is sent.
    await directory.bind(pebble, G1, ["200000000000000001"]);
    await run();
    assert.deepEqual(patches(G1), []);
    assert.deepEqual((await profiles.servers(pebble, ANA)).map(server => [server.guildId, server.identity, server.reason, server.why, server.state]),
      [[G1, null, "none", "camel's own look: no bot here has one yet", "applied"]]);

    // A profile: its server gets the name (its own when no display name), picture and bio (with the made-with line after it), and the bytes Discord takes.
    const avatar = png();
    const view = await profiles.save(pebble, ANA, { avatar, bio: "I keep score." });
    assert.match(view!.avatarUrl!, /^\/bot-pictures\/b0000000000000001\/[0-9a-f]{32}$/);
    assert.equal(view!.bannerUrl, null);
    await run();
    assert.deepEqual(patches(G1), [{ nick: "pebble", avatar, bio: about("I keep score.") }]);
    const picture = await profiles.picture(pebble, view!.avatarUrl!.split("/").pop()!);
    assert.equal(`data:${picture!.type};base64,${picture!.bytes.toString("base64")}`, avatar);
    const [server] = await profiles.servers(pebble, ANA);
    assert.deepEqual([server.identity, server.state, server.error], [{ id: pebble, name: "pebble", emoji: "🪨", mine: true }, "applied", null]);
    assert.equal((await row(G1)).applied_bot, pebble);
    // Why it's shown: the first bot added there with a look, and when.
    const addedAt = (await db.query("select created_at from discord_bindings where guild = $1 and bot = $2", [G1, pebble])).rows[0].created_at.toISOString();
    assert.deepEqual([server.reason, server.identityAddedAt, server.why], ["first", addedAt, `the first bot added here with a look (added ${addedAt.slice(0, 10)})`]);

    // Only what changed is sent again; saving the same thing sends nothing. A rename shows as its name there.
    await profiles.save(pebble, ANA, { displayName: "Pebble the Scorekeeper", bio: "I keep score." });
    await run();
    assert.deepEqual(patches(G1).at(-1), { nick: "Pebble the Scorekeeper" });
    await profiles.save(pebble, ANA, { bio: "I keep score." });
    await run();
    assert.equal(patches(G1).length, 2);

    // A second camel bot in the server, someone else's, with a profile of its own: the first one added stays the
    // identity, and the other replies with its name and picture. Its owner sees whose it is.
    await profiles.save(mochi, BO, { displayName: "Mochi", avatar: gif() });
    await directory.bind(mochi, G1, ["200000000000000002"]);
    await run();
    assert.equal(patches(G1).length, 2);
    const shared = (await profiles.servers(mochi, BO))[0];
    assert.deepEqual([shared.identity?.id, shared.identity?.mine, shared.others], [pebble, false, [{ id: mochi, name: "mochi", emoji: "🎲", mine: true }]]);
    // Why, on each bot's page: pebble was added first with a look; mochi isn't shown, and what would change that.
    assert.deepEqual([shared.reason, shared.why.startsWith("the first bot added here with a look (added "), shared.notShown], ["first", true,
      "another bot's look is shown here: pebble was added first; to show this bot's look, pebble's look has to be cleared or pebble removed from the server"]);
    assert.equal((await profiles.servers(pebble, ANA))[0].notShown, null);
    // pebble's look cleared: mochi's shows (pebble's bio goes with it: the made-with line alone, as mochi has none).
    await profiles.clear(pebble);
    await run();
    const mochiAvatar = patches(G1).at(-1)!.avatar;
    assert.deepEqual(patches(G1).at(-1), { nick: "Mochi", avatar: mochiAvatar, bio: MADE_WITH_LINE });
    assert.match(mochiAvatar, /^data:image\/gif;base64,/);
    assert.equal((await row(G1)).applied_bot, mochi);
    const now = (await profiles.servers(pebble, ANA))[0];
    assert.deepEqual([now.identity, now.reason], [{ id: mochi, name: "mochi", emoji: "🎲", mine: false }, "first"]);
    // A look again for pebble: added first, so it's pebble's again (no one picks).
    await profiles.save(pebble, ANA, { displayName: "Pebble the Scorekeeper", avatar, bio: "I keep score." });
    await run();
    assert.deepEqual(patches(G1).at(-1), { nick: "Pebble the Scorekeeper", avatar, bio: about("I keep score.") });
    // mochi leaving changes nothing here.
    const sent = patches(G1).length;
    await directory.unbind(mochi, G1);
    await run();
    assert.equal(patches(G1).length, sent);

    // Discord asks to wait (429): tried again after retry_after, with what is due then.
    await directory.bind(pebble, G2, ["200000000000000003"]);
    answers.set(G2, [{ status: 429, headers: { "retry-after": "3" }, body: { message: "You are being rate limited.", retry_after: 3, global: false } }]);
    await run();
    let status = (await profiles.servers(pebble, ANA)).find(entry => entry.guildId === G2)!;
    assert.equal(status.state, "pending");
    assert.match(status.error!, /limiting profile changes in this server; trying again in 1 minute/);
    assert.ok(status.retryAt && Date.parse(status.retryAt) - Date.now() > 2_000);
    assert.equal(await profiles.runDue(), 0);
    await db.query("update guild_bot_profiles set due_at = now() where guild = $1", [G2]);
    await profiles.runDue();
    status = (await profiles.servers(pebble, ANA)).find(entry => entry.guildId === G2)!;
    assert.deepEqual([status.state, status.error, patches(G2).length], ["applied", null, 2]);

    // No Change Nickname there: the rest goes all the same, and the page says why the name didn't.
    await profiles.save(pebble, ANA, { displayName: "Pebble", bio: "Scores." });
    answers.set(G2, [{ status: 403, body: { message: "Missing Permissions", code: 50013 } }]);
    await run();
    assert.deepEqual(patches(G2).slice(-2), [{ nick: "Pebble", bio: about("Scores.") }, { bio: about("Scores.") }]);
    status = (await profiles.servers(pebble, ANA)).find(entry => entry.guildId === G2)!;
    assert.deepEqual([status.state, status.error], ["failed", "Discord didn't let camel change its name in this server: its role needs Change Nickname"]);
    // G1 took both.
    assert.deepEqual(patches(G1).at(-1), { nick: "Pebble", bio: about("Scores.") });

    // A picture Discord refuses (too large for it, say), and a server camel was removed from: recorded, not retried.
    answers.set(G1, [{ status: 400, body: { message: "Invalid Form Body", code: 50035, errors: { avatar: { _errors: [{ code: "BINARY_TYPE_MAX_SIZE", message: "File cannot be larger than 10240.0 kb." }] } } } }]);
    answers.set(G2, [{ status: 404, body: { message: "Unknown Guild", code: 10004 } }]);
    const bigger = png(2048);
    await profiles.save(pebble, ANA, { avatar: bigger });
    await run();
    const servers = await profiles.servers(pebble, ANA);
    assert.deepEqual(servers.map(entry => [entry.guildId, entry.state, entry.error]), [
      [G1, "failed", "Discord didn't take the profile (Invalid Form Body)"],
      [G2, "failed", "camel isn't in this server anymore"],
    ]);
    assert.equal((await row(G1)).due_at, null);

    // Discord down (5xx): backed off, then applied.
    answers.set(G1, [{ status: 502, body: { message: "Bad Gateway" } }]);
    await profiles.save(pebble, ANA, { displayName: "Pebble!" });
    await run();
    assert.equal((await profiles.servers(pebble, ANA))[0].error, "Discord didn't answer; trying again");
    assert.ok(Date.parse((await row(G1)).due_at) - Date.now() > 20_000);
    await db.query("update guild_bot_profiles set due_at = now() where guild = $1", [G1]);
    await profiles.runDue();
    assert.deepEqual(patches(G1).at(-1), { nick: "Pebble!", avatar: bigger });
    assert.equal((await profiles.servers(pebble, ANA))[0].state, "applied");

    // Removed from a server and added back: a new member starts as camel's own, so the profile is sent whole again.
    await directory.guildInstalled(G1, "One");
    await directory.guildRemoved(G1);
    await directory.guildInstalled(G1, "One");
    await run();
    assert.deepEqual(patches(G1).at(-1), { nick: "Pebble!", avatar: bigger, bio: about("Scores.") });
    // Seen again on a reconnect, nothing changes.
    const before = patches(G1).length;
    await directory.guildInstalled(G1, "One");
    await run();
    assert.equal(patches(G1).length, before);

    // Cleared, or the bot deleted: its servers show camel's own again.
    await profiles.clear(pebble);
    await run();
    assert.deepEqual(patches(G1).at(-1), { nick: null, avatar: null, bio: null });
    await profiles.save(pebble, ANA, { displayName: "Back" });
    await run();
    assert.deepEqual(patches(G1).at(-1), { nick: "Back", bio: MADE_WITH_LINE });
    await directory.removeBot(pebble);
    await db.query("delete from app_bots where bot = $1", [pebble]);
    await run();
    assert.deepEqual(patches(G1).at(-1), { nick: null, bio: null });
  } finally {
    await discord.stop();
  }
});

test("the made-with line: servers whose look was set before it get it once after the deploy, a few at a time; a bio too long for it is kept", { timeout: 60_000 }, async () => {
  const discord = await new FakeRest().start();
  const { pool } = await testDatabase();
  const db = pool();
  const rest = new DiscordRest({ token: "bot-token", baseUrl: discord.url });
  const directory = new PgBotDirectory(db);
  // One server per run, as the worker's batch limits each tick.
  const profiles = new ServerProfiles({ db, rest, batch: 1 });
  discord.handler = req => req.method === "PATCH" && /^\/guilds\/\d+\/members\/@me$/.test(req.path) ? { body: { user: { id: "999" } } } : undefined;
  const patches = (guild: string) => discord.find("PATCH", `/guilds/${guild}/members/@me`).map(req => req.body);
  const G3 = "100000000000000013";
  const dueNow = () => db.query("update guild_bot_profiles set due_at = now() where due_at is not null");
  try {
    for (const [id, name] of [[ANA, "Ana"], [BO, "Bo"]]) await db.query("insert into users (id, name) values ($1, $2)", [id, name]);
    const bot = async (id: string, owner: string, name: string) => {
      await db.query("insert into app_bots (bot, owner) values ($1, $2)", [id, owner]);
      await directory.createBot({ id, name });
      return id;
    };
    const pebble = await bot("b0000000000000001", ANA, "pebble");
    const mochi = await bot("b0000000000000002", BO, "mochi");
    const kit = await bot("b0000000000000003", BO, "kit");
    await directory.bind(pebble, G1, ["200000000000000001"]);
    await directory.bind(mochi, G2, ["200000000000000002"]);
    await directory.bind(kit, G3, ["200000000000000003"]);
    await profiles.save(pebble, ANA, { displayName: "Pebble", bio: "I keep score." });
    await profiles.save(mochi, BO, { displayName: "Mochi" });
    // As the release before the line applied them: the bio as written, none for mochi. kit has no look (camel's own).
    await db.query("update guild_bot_profiles set due_at = null");
    await db.query(`update guild_bot_profiles set due_at = null, seq = 1, applied_at = now(), applied_bot = case guild when $1 then $3 else $4 end,
      applied = case guild when $1 then '{"nick":"Pebble","avatar":null,"banner":null,"bio":"I keep score."}'::jsonb else '{"nick":"Mochi","avatar":null,"banner":null,"bio":null}'::jsonb end
      where guild in ($1, $2)`, [G1, G2, pebble, mochi]);

    // At start: the two with a look are queued, due later (the old release's nodes have stopped by then); camel's own isn't.
    assert.equal(await profiles.backfill({ delayMs: 60_000 }), 2);
    const due = (await db.query("select guild, extract(epoch from due_at - now()) as wait from guild_bot_profiles where due_at is not null order by guild")).rows;
    assert.deepEqual(due.map(entry => entry.guild), [G1, G2]);
    for (const entry of due) assert.ok(Number(entry.wait) > 50 && Number(entry.wait) <= 60);
    assert.equal(await profiles.runDue(), 0, "not before then");

    // Then a batch at a time, each server only the bio: its text and the line, or the line alone.
    await dueNow();
    assert.equal(await profiles.runDue(), 1);
    assert.equal(await profiles.runDue(), 1);
    assert.equal(await profiles.runDue(), 0);
    assert.deepEqual(patches(G1), [{ bio: about("I keep score.") }]);
    assert.deepEqual(patches(G2), [{ bio: MADE_WITH_LINE }]);
    assert.deepEqual(patches(G3), []);
    assert.deepEqual((await profiles.servers(pebble, ANA)).map(server => server.state), ["applied"]);
    // Once only: the next start finds nothing to send.
    assert.equal(await profiles.backfill(), 0);

    // Read back, it's the bio as written: the line is never part of it, so editing it never doubles it.
    assert.equal((await profiles.get(pebble))!.bio, "I keep score.");
    assert.equal((await profiles.get(mochi))!.bio, null);

    // A bio saved before the line that no longer fits: kept whole, saved again as it is (with the rest of the form),
    // and shortened with … in what Discord gets. Changed, it has to fit.
    const long = `${"I keep score for every game we play, ".repeat(4)}and more`;
    assert.ok([...long].length > 150 && [...long].length <= 190);
    await db.query("update bot_profiles set bio = $2 where bot = $1", [pebble, long]);
    assert.equal((await profiles.save(pebble, ANA, { displayName: "Pebble!", bio: long }))!.bio, long);
    await assert.rejects(profiles.save(pebble, ANA, { bio: `${long}!` }), (error: unknown) => error instanceof ProfileError && /fits 150 characters, plus the line Camel adds at the end/.test(error.message));
    await dueNow();
    while (await profiles.runDue()) await dueNow();
    const sent = patches(G1).at(-1)!;
    assert.equal(sent.nick, "Pebble!");
    assert.ok(sent.bio.endsWith(`…\n\n${MADE_WITH_LINE}`) && [...sent.bio].length <= 190 && long.startsWith(sent.bio.split("…")[0]));
    assert.equal((await profiles.get(pebble))!.bio, long);
  } finally {
    await discord.stop();
  }
});
