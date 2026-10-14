// Per-server bot profiles on the shared app (src/discord/server-profiles.ts): the identity rules, the queue and what
// it sends Discord, with Postgres and Discord faked at its HTTP boundary.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { migrate } from "../src/db.ts";
import { DiscordRest, LEGACY_MADE_WITH_LINES, MADE_WITH_LINE, PgBotDirectory, ProfileError, ServerProfiles, aboutMeForDiscord, botPermissions, cleanText, identityOf, lookAhead, parseImage, PROFILE_LIMITS, sharedAppPermissions } from "../src/discord/index.ts";
import { FakeRest, type FakeResponse } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const G1 = "100000000000000011";
const G2 = "100000000000000012";
const ANA = "300000000000000001";
const BO = "300000000000000002";
/** The shared app's id. */
const APP = "110000000000000001";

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
  // The line typed (or pasted) by the person is taken off first, the one from before too: it neither counts nor shows twice.
  assert.equal(cleanText(`${"x".repeat(150)}\n\n${MADE_WITH_LINE}\n${MADE_WITH_LINE}`, "bio"), "x".repeat(150));
  assert.equal(cleanText(MADE_WITH_LINE, "bio"), null);
  assert.equal(cleanText(`Rolls dice.\n\n${LEGACY_MADE_WITH_LINES[0]}`, "bio"), "Rolls dice.");
  assert.equal(cleanText(LEGACY_MADE_WITH_LINES[0]!, "bio"), null);
  assert.throws(() => cleanText("x".repeat(151), "bio"), { message: `About me fits 150 characters, plus the line Camel adds at the end: "${MADE_WITH_LINE}". This one has 151: cut 1.` });
  for (const name of ["camel", "Camel Builder", "camel-bots", "Discord", "clyde", "MEE6", "Carl-bot", "Dank Memer"]) refused(() => cleanText(name, "displayName"), "known_name");
  assert.equal(cleanText("camelot", "displayName"), "camelot");
  // The name the profile has stays, even a known one.
  assert.equal(cleanText(" Dyno ", "displayName", "Dyno"), "Dyno");
  refused(() => cleanText("Dyno", "displayName", "Dice Goblin"), "known_name");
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
  // Added when isn't known (before those times were kept): before every known time. Two such: the older bot first.
  const old = { bot: "b000000000000000f", name: "old", boundAt: null, madeAt: at(-60), hasProfile: true };
  const older = { bot: "b000000000000000e", name: "older", boundAt: null, madeAt: at(-90), hasProfile: true };
  assert.equal(identityOf([mochi, old])?.bot, old.bot);
  assert.equal(identityOf([old, mochi, older])?.bot, older.bot);
  // Whose look shows once a bot has its own (lookAhead): with one already, the identity; without, another bot with a
  // look that the rule puts ahead of it.
  assert.equal(lookAhead([pebble, mochi], pebble.bot), null);
  assert.equal(lookAhead([mochi, kit], kit.bot)?.bot, mochi.bot);
  assert.equal(lookAhead([mochi, kit], mochi.bot), null);
  const later = { bot: "b0000000000000004", name: "later", boundAt: at(20), hasProfile: false };
  assert.equal(lookAhead([mochi, later], later.bot)?.bot, mochi.bot);
  // Another bot's add time unknown: it counts as first, so its look still shows there, and the card says so.
  assert.equal(lookAhead([old, later], later.bot)?.bot, old.bot);
  assert.equal(lookAhead([later, { ...mochi, boundAt: null }], later.bot)?.bot, mochi.bot);
  // This bot's unknown and the other's known: this one's look would show. Both unknown: the older bot first.
  assert.equal(lookAhead([mochi, { ...later, boundAt: null }], later.bot), null);
  assert.equal(lookAhead([old, { ...later, boundAt: null, madeAt: at(-30) }], later.bot)?.bot, old.bot);
  assert.equal(lookAhead([old, { ...later, boundAt: null, madeAt: at(-120) }], later.bot), null);
  assert.equal(lookAhead([mochi], later.bot), null);
  assert.equal(identityOf([{ ...old, madeAt: undefined }, { ...older, madeAt: undefined }])?.bot, older.bot);
});

test("profiles reach Discord through the queue: only what changed, the identity rules, refusals and retries", { timeout: 60_000 }, async () => {
  const discord = await new FakeRest().start();
  const { pool } = await testDatabase();
  const db = pool();
  const rest = new DiscordRest({ token: "bot-token", baseUrl: discord.url });
  const directory = new PgBotDirectory(db);
  const profiles = new ServerProfiles({ db, rest, appId: APP, batch: 10 });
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
      [[G1, null, "none", "camelBot's own look: no bot here has one yet", "applied"]]);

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
    // Its row's picture is its look's.
    assert.deepEqual([server.identity, server.state, server.error], [{ id: pebble, name: "pebble", emoji: "🪨", mine: true, picture: view!.avatarUrl }, "applied", null]);
    assert.equal((await row(G1)).applied_bot, pebble);
    // Why it's shown: the first bot added there with a look (when, as data; the words say no date).
    const addedAt = (await db.query("select created_at from discord_bindings where guild = $1 and bot = $2", [G1, pebble])).rows[0].created_at.toISOString();
    assert.deepEqual([server.reason, server.identityAddedAt, server.why], ["first", addedAt, "it was added here before any other bot with a look"]);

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
    // Each with its look's picture (pebble's is public in Discord anyway).
    assert.deepEqual([shared.identity?.id, shared.identity?.mine, shared.others.map(({ picture: _, ...other }) => other)], [pebble, false, [{ id: mochi, name: "mochi", emoji: "🎲", mine: true }]]);
    assert.match(shared.others[0]!.picture!, /^\/bot-pictures\/b0000000000000002\//);
    // Why, on each bot's page: pebble was added first with a look; mochi isn't shown, and what would change that.
    // Someone else's bot: its owner can remove its look, or a server manager the bot (never who owns it).
    const notShown = "This bot shows as pebble here, because pebble was added here first. To show this bot's look here, pebble's owner can remove its look, or someone who manages this server can remove pebble. Or connect your own Discord app for this bot.";
    assert.deepEqual([shared.reason, shared.why, shared.notShown], ["first", "it was added here before any other bot with a look", notShown]);
    // The viewer's own bot: they can do it themselves.
    assert.equal((await profiles.servers(mochi, ANA))[0].notShown,
      "This bot shows as pebble here, because pebble was added here first. To show this bot's look here, remove pebble's look (that changes pebble in all its servers), or remove pebble from this server. Or connect your own Discord app for this bot.");
    assert.equal((await profiles.servers(pebble, ANA))[0].notShown, null);
    // When pebble was added isn't known (before those times were kept): no date is said, and it still counts as first.
    await db.query("update discord_bindings set added_known = false where guild = $1 and bot = $2", [G1, pebble]);
    const unknown = (await profiles.servers(mochi, BO))[0];
    assert.deepEqual([unknown.identity?.id, unknown.identityAddedAt, unknown.why, unknown.notShown], [pebble, null, "it was added here before any other bot with a look", notShown]);
    // Only mochi's not known: mochi counts as first. Neither known: the older bot, pebble.
    await db.query("update discord_bindings set added_known = bot <> $2, created_at = case when bot = $2 then created_at else now() end where guild = $1", [G1, mochi]);
    assert.equal((await profiles.servers(pebble, ANA))[0].identity?.id, mochi);
    await db.query("update discord_bindings set added_known = false where guild = $1", [G1]);
    assert.equal((await profiles.servers(pebble, ANA))[0].identity?.id, pebble);
    await db.query("update discord_bindings set added_known = true, created_at = case when bot = $2 then $3::timestamptz else now() end where guild = $1", [G1, pebble, addedAt]);
    // pebble's look cleared: mochi's shows (pebble's bio goes with it: the made-with line alone, as mochi has none).
    await profiles.clear(pebble);
    await run();
    const mochiAvatar = patches(G1).at(-1)!.avatar;
    assert.deepEqual(patches(G1).at(-1), { nick: "Mochi", avatar: mochiAvatar, bio: MADE_WITH_LINE });
    assert.match(mochiAvatar, /^data:image\/gif;base64,/);
    assert.equal((await row(G1)).applied_bot, mochi);
    const now = (await profiles.servers(pebble, ANA))[0];
    assert.deepEqual([{ ...now.identity, picture: undefined }, now.reason], [{ id: mochi, name: "mochi", emoji: "🎲", mine: false, picture: undefined }, "first"]);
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

    // No Change Nickname there: the rest goes all the same (partial, not a failure), and the page says only the name
    // didn't, with the link that grants it. kit, a moderation bot (no look), is there too: the link asks for every camel
    // bot's permissions there, since Discord sets camel's role to exactly what is ticked.
    const kit = await bot("b0000000000000003", BO, "kit", "🛡️");
    await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', $2)", [kit, JSON.stringify({ moderation: true })]);
    await directory.bind(kit, G2, ["200000000000000004"]);
    await profiles.save(pebble, ANA, { displayName: "Pebble", bio: "Scores." });
    const [R1, R2, R3, OTHER] = ["700000000000000001", "700000000000000002", "700000000000000003", "700000000000000009"];
    answers.set(G2, [{ status: 403, body: { message: "Missing Permissions", code: 50013 } }, { body: { user: { id: "999" }, nick: "pebble", roles: [R2, R1] } }]);
    await run();
    assert.deepEqual(patches(G2).slice(-2), [{ nick: "Pebble", bio: about("Scores.") }, { bio: about("Scores.") }]);
    // G1 took both.
    assert.deepEqual(patches(G1).at(-1), { nick: "Pebble", bio: about("Scores.") });
    const g2 = async () => (await profiles.servers(pebble, ANA)).find(entry => entry.guildId === G2)!;
    status = await g2();
    assert.deepEqual([status.state, status.error, status.retryAt], ["partial",
      "Picture and About me updated here, name not yet. Someone who manages this server needs to let camelBot change its nickname. Then the name updates on its own.", null]);
    const grant = new URL(status.grantUrl!);
    assert.deepEqual([grant.origin, grant.searchParams.get("client_id"), grant.searchParams.get("guild_id"), grant.searchParams.get("disable_guild_select")], ["https://discord.com", APP, G2, "true"]);
    const asked = BigInt(grant.searchParams.get("permissions")!);
    assert.equal(asked, botPermissions({ moderation: true }, { sharedApp: true }), "Change Nickname, and kit's Kick and Ban Members");
    assert.ok((asked & (1n << 26n)) !== 0n && (asked & (1n << 1n)) !== 0n && (asked & (1n << 2n)) !== 0n);
    assert.equal(await sharedAppPermissions(db, G2), asked);
    assert.equal(await sharedAppPermissions(db, G1), botPermissions(null, { sharedApp: true }));
    assert.deepEqual([(await row(G2)).nick_refused, (await row(G2)).refused_roles, (await row(G2)).error], [true, [R1, R2], null]);
    // A role camel doesn't have, or camel's roles as they were (its own member update after the PATCH): nothing to try.
    await directory.rolesChanged(G2, { role: OTHER });
    await directory.rolesChanged(G2, { roles: [R2, R1] });
    assert.equal((await row(G2)).due_at, null);
    // A later failure isn't hidden by the refused name: it shows as itself. Refused again, it's partial again.
    await profiles.save(pebble, ANA, { bio: "Scores!" });
    answers.set(G2, [{ status: 404, body: { message: "Unknown Guild", code: 10004 } }]);
    await run();
    status = await g2();
    assert.deepEqual([status.state, status.error, status.grantUrl], ["failed", "camelBot isn't in this server anymore", null]);
    await profiles.save(pebble, ANA, { bio: "Scores." });
    answers.set(G2, [{ status: 403, body: { message: "Missing Permissions", code: 50013 } }]);
    await run();
    assert.deepEqual([patches(G2).at(-1), (await g2()).state, (await row(G2)).refused_roles], [{ nick: "Pebble" }, "partial", [R1, R2]]);
    // A role given to camel, still without Change Nickname: the name alone is tried, refused, and it stays partial.
    await directory.rolesChanged(G2, { roles: [R1, R2, R3] });
    assert.notEqual((await row(G2)).due_at, null);
    answers.set(G2, [{ status: 403, body: { message: "Missing Permissions", code: 50013 } }]);
    await run();
    assert.deepEqual(patches(G2).slice(-1), [{ nick: "Pebble" }]);
    assert.equal((await g2()).state, "partial");
    assert.deepEqual((await row(G2)).refused_roles, [R1, R2, R3]);
    // Someone grants it (one of camel's roles gains Change Nickname): the name goes, and nothing is missing any more.
    await directory.rolesChanged(G2, { role: R3 });
    await run();
    assert.deepEqual(patches(G2).slice(-1), [{ nick: "Pebble" }]);
    status = await g2();
    assert.deepEqual([status.state, status.error, status.grantUrl], ["applied", null, null]);
    assert.deepEqual([(await row(G2)).nick_refused, (await row(G2)).refused_roles], [false, null]);
    // Applied, a reconnect's GUILD_CREATE tries nothing.
    await directory.rolesChanged(G2, null);
    assert.equal((await row(G2)).due_at, null);

    // A picture Discord refuses (too large for it, say), and a server camel was removed from: recorded, not retried.
    answers.set(G1, [{ status: 400, body: { message: "Invalid Form Body", code: 50035, errors: { avatar: { _errors: [{ code: "BINARY_TYPE_MAX_SIZE", message: "File cannot be larger than 10240.0 kb." }] } } } }]);
    answers.set(G2, [{ status: 404, body: { message: "Unknown Guild", code: 10004 } }]);
    const bigger = png(2048);
    await profiles.save(pebble, ANA, { avatar: bigger });
    await run();
    const servers = await profiles.servers(pebble, ANA);
    assert.deepEqual(servers.map(entry => [entry.guildId, entry.state, entry.error]), [
      [G1, "failed", "Discord didn't take the profile (Invalid Form Body)"],
      [G2, "failed", "camelBot isn't in this server anymore"],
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

test("the made-with line: servers whose look was set before it get it once after the deploy, a few at a time; a bio too long for it is cut to fit once", { timeout: 60_000 }, async () => {
  const discord = await new FakeRest().start();
  const { pool } = await testDatabase();
  const db = pool();
  const rest = new DiscordRest({ token: "bot-token", baseUrl: discord.url });
  const directory = new PgBotDirectory(db);
  // One server per run, as the worker's batch limits each tick.
  const profiles = new ServerProfiles({ db, rest, batch: 1 });
  discord.handler = req => req.method === "PATCH" && /^\/guilds\/\d+\/members\/@me$/.test(req.path) ? { body: { user: { id: "999" } } } : undefined;
  const patches = (guild: string) => discord.find("PATCH", `/guilds/${guild}/members/@me`).map(req => req.body);
  const [G3, G4, G5, G6, G7] = ["100000000000000013", "100000000000000014", "100000000000000015", "100000000000000016", "100000000000000017"];
  const dueNow = () => db.query("update guild_bot_profiles set due_at = now() where due_at is not null");
  const waits = async () => Object.fromEntries((await db.query("select guild, extract(epoch from due_at - now()) as wait from guild_bot_profiles where due_at is not null")).rows
    .map(entry => [entry.guild, Number(entry.wait)]));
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
    // Each in a server of its own: wolf's camel was removed from, fox's refused, owl's is due already, cub's is being applied.
    const others = { [G4]: "wolf", [G5]: "fox", [G6]: "owl", [G7]: "cub" };
    const ids: Record<string, string> = {};
    for (const [index, [guild, name]] of Object.entries(others).entries()) ids[guild] = await bot(`b000000000000001${index}`, BO, name);
    for (const [guild, botId, channel] of [[G1, pebble, "1"], [G2, mochi, "2"], [G3, kit, "3"], ...Object.entries(ids).map(([guild, id], i) => [guild, id, `${4 + i}`])]) {
      await directory.guildInstalled(guild, `Server ${guild.slice(-2)}`);
      await directory.bind(botId, guild, [`20000000000000000${channel}`]);
    }
    await profiles.save(pebble, ANA, { displayName: "Pebble", bio: "I keep score." });
    await profiles.save(mochi, BO, { displayName: "Mochi" });
    for (const [guild, name] of Object.entries(others)) await profiles.save(ids[guild]!, BO, { displayName: name });
    // As the release before the line applied them: the bio as written, none for the others. kit has no look (camel's own).
    await db.query(`update guild_bot_profiles set due_at = null, seq = 1, attempts = 0, error = null, applied_at = now(), applied_bot = null,
      applied = jsonb_build_object('nick', case guild when $1 then 'Pebble' when $2 then 'Mochi' else null end, 'avatar', null, 'banner', null, 'bio', case guild when $1 then 'I keep score.' else null end)`,
      [G1, G2]);
    for (const [guild, name] of Object.entries(others)) await db.query("update guild_bot_profiles set applied = jsonb_set(applied, '{nick}', to_jsonb($2::text)) where guild = $1", [guild, name]);
    await directory.guildRemoved(G4);
    await db.query("update guild_bot_profiles set error = 'Discord didn''t take the profile (Invalid Form Body)' where guild = $1", [G5]);
    await db.query("update guild_bot_profiles set due_at = now() + interval '30 seconds' where guild = $1", [G6]);
    await db.query("update guild_bot_profiles set due_at = now() + interval '2 minutes', attempts = 1 where guild = $1", [G7]);
    // Applied without the line, a server isn't shown as on its way.
    assert.deepEqual((await profiles.servers(pebble, ANA)).map(server => server.state), ["applied"]);

    // At start: only the two with a look that camel is in, that didn't refuse and aren't due or held, are queued, due
    // later (the old release's nodes have stopped by then). Camel's own, and those others, aren't touched.
    assert.equal(await profiles.backfill({ delayMs: 60_000 }), 2);
    let due = await waits();
    assert.deepEqual(Object.keys(due).sort(), [G1, G2, G6, G7]);
    for (const guild of [G1, G2]) assert.ok(due[guild]! > 50 && due[guild]! <= 60);
    assert.ok(due[G6]! <= 30 && due[G7]! > 100, "their own times stay");
    assert.equal(await profiles.runDue(), 0, "not before then");
    // A change meanwhile isn't held back by that later time.
    await profiles.save(mochi, BO, { displayName: "Mochi!" });
    due = await waits();
    assert.ok(due[G2]! <= 2, `${due[G2]}`);

    // Then a batch at a time, each server only what differs: the bio with the line, or the line alone.
    await db.query("update guild_bot_profiles set due_at = now() where guild in ($1, $2)", [G1, G2]);
    assert.equal(await profiles.runDue(), 1);
    assert.equal(await profiles.runDue(), 1);
    assert.equal(await profiles.runDue(), 0);
    assert.deepEqual(patches(G1), [{ bio: about("I keep score.") }]);
    assert.deepEqual(patches(G2), [{ nick: "Mochi!", bio: MADE_WITH_LINE }]);
    for (const guild of [G3, G4, G5, G6, G7]) assert.deepEqual(patches(guild), [], guild);
    assert.deepEqual((await profiles.servers(pebble, ANA)).map(server => server.state), ["applied"]);
    // Once only: the next start finds nothing to send (nor the dead or refusing servers, at every start).
    assert.equal(await profiles.backfill(), 0);

    // Read back, it's the bio as written: the line is never part of it, so editing it never doubles it.
    assert.equal((await profiles.get(pebble))!.bio, "I keep score.");
    assert.equal((await profiles.get(mochi))!.bio, null);

    // A bio saved before the line that no longer fits (up to 190 then): the next start cuts it to fit, ending in …,
    // and keeps it so: the profile shows what Discord shows. A new name alone then saves; a longer bio never does.
    const long = `${"I keep score for every game we play, ".repeat(4)}and more`;
    assert.ok([...long].length > 150 && [...long].length <= 190);
    await db.query("update bot_profiles set bio = $2 where bot = $1", [pebble, long]);
    await profiles.backfill({ delayMs: 0 });
    const fitted = (await profiles.get(pebble))!.bio!;
    assert.ok(fitted.endsWith("…") && [...fitted].length <= 150 && long.startsWith(fitted.slice(0, -1)));
    assert.equal((await profiles.save(pebble, ANA, { displayName: "Pebble!" }))!.bio, fitted);
    await assert.rejects(profiles.save(pebble, ANA, { bio: long }), (error: unknown) => error instanceof ProfileError && error.message ===
      `About me fits 150 characters, plus the line Camel adds at the end: "${MADE_WITH_LINE}". This one has ${[...long].length}: cut ${[...long].length - 150}.`);
    await dueNow();
    while (await profiles.runDue()) await dueNow();
    assert.deepEqual(patches(G1).at(-1), { nick: "Pebble!", bio: about(fitted) });
    // Once: the next start changes nothing.
    await profiles.backfill({ delayMs: 0 });
    assert.equal((await profiles.get(pebble))!.bio, fitted);
  } finally {
    await discord.stop();
  }
});

test("the line changed (camelBots to camelAI): servers that show the old one get the new one once after the deploy, show as applied meanwhile, and then it settles", { timeout: 60_000 }, async () => {
  const OLD = LEGACY_MADE_WITH_LINES[0]!;
  const discord = await new FakeRest().start();
  const { pool } = await testDatabase();
  const db = pool();
  const rest = new DiscordRest({ token: "bot-token", baseUrl: discord.url });
  const directory = new PgBotDirectory(db);
  const profiles = new ServerProfiles({ db, rest });
  discord.handler = req => req.method === "PATCH" && /^\/guilds\/\d+\/members\/@me$/.test(req.path) ? { body: { user: { id: "999" } } } : undefined;
  const patches = (guild: string) => discord.find("PATCH", `/guilds/${guild}/members/@me`).map(req => req.body);
  const G3 = "100000000000000013";
  const dueNow = () => db.query("update guild_bot_profiles set due_at = now() where due_at is not null");
  const runAll = async () => { await dueNow(); while (await profiles.runDue()) await dueNow(); };
  try {
    await db.query("insert into users (id, name) values ($1, 'Ana')", [ANA]);
    const bot = async (id: string, name: string, guild: string, channel: string) => {
      await db.query("insert into app_bots (bot, owner) values ($1, $2)", [id, ANA]);
      await directory.createBot({ id, name });
      await directory.guildInstalled(guild, `Server ${guild.slice(-2)}`);
      await directory.bind(id, guild, [channel]);
      return id;
    };
    const pebble = await bot("b0000000000000001", "pebble", G1, "200000000000000001");
    const mochi = await bot("b0000000000000002", "mochi", G2, "200000000000000002");
    const kit = await bot("b0000000000000003", "kit", G3, "200000000000000003");
    await profiles.save(pebble, ANA, { displayName: "Pebble", bio: "I keep score." });
    await profiles.save(mochi, ANA, { displayName: "Mochi" });
    await profiles.save(kit, ANA, { displayName: "Kit", bio: "Purrs." });
    await runAll();
    // As the release before applied them: pebble's bio and mochi's line alone with the old line; kit's with the new one already.
    const applied = async (guild: string, nick: string, bio: string) =>
      db.query("update guild_bot_profiles set applied = jsonb_set(applied, '{bio}', to_jsonb($2::text)), due_at = null where guild = $1 and applied->>'nick' = $3", [guild, bio, nick]);
    await applied(G1, "Pebble", `I keep score.\n\n${OLD}`);
    await applied(G2, "Mochi", OLD);
    assert.equal(patches(G3).at(-1)!.bio, `Purrs.\n\n${MADE_WITH_LINE}`);
    const sent = (guild: string) => patches(guild).length;
    const before = [sent(G1), sent(G2), sent(G3)];

    // With the old line, a server is applied, not on its way: the same bio either way.
    assert.deepEqual((await profiles.servers(pebble, ANA)).map(server => server.state), ["applied"]);
    assert.deepEqual((await profiles.servers(mochi, ANA)).map(server => server.state), ["applied"]);

    // At start: the two with the old line are queued (due later), not the one with the new line.
    assert.equal(await profiles.backfill({ delayMs: 60_000 }), 2);
    assert.equal(await profiles.runDue(), 0, "not before then");
    await runAll();
    // Each gets its bio again with the new line, and nothing else.
    assert.deepEqual(patches(G1).slice(before[0]), [{ bio: `I keep score.\n\n${MADE_WITH_LINE}` }]);
    assert.deepEqual(patches(G2).slice(before[1]), [{ bio: MADE_WITH_LINE }]);
    assert.equal(sent(G3), before[2]);
    assert.deepEqual((await profiles.servers(pebble, ANA)).map(server => server.state), ["applied"]);
    // Then it settles: the next start (and its second look) queues nothing, and nothing is sent.
    assert.equal(await profiles.backfill(), 0);
    assert.equal(await profiles.backfill({ delayMs: 0 }), 0);
    await runAll();
    assert.deepEqual([sent(G1), sent(G2), sent(G3)], [before[0] + 1, before[1] + 1, before[2]]);

    // A node of the release before, still running in the deploy's overlap, applied a change with its line after the
    // start's look: the second look sends the new one, once.
    await applied(G1, "Pebble", `I keep score.\n\n${OLD}`);
    assert.equal(await profiles.backfill({ delayMs: 0 }), 1);
    await runAll();
    assert.deepEqual(patches(G1).at(-1), { bio: `I keep score.\n\n${MADE_WITH_LINE}` });
    assert.equal(await profiles.backfill({ delayMs: 0 }), 0);
    // Read back, the bio as written: no line, either one.
    assert.equal((await profiles.get(pebble))!.bio, "I keep score.");
  } finally {
    await discord.stop();
  }
});

test("migrations 073 and 074 also start a database that ran them as 072_bot_pictures and 073_server_profile_fixes, and leave its add times", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ($1, 'Ana')", [ANA]);
  const bot = "b00000000000000aa";
  await db.query("insert into app_bots (bot, owner, created_at) values ($1, $2, now() - interval '30 days')", [bot, ANA]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'old')", [bot]);
  // Known when the old file ran; no bot_bound for it now, so working it out again would make it unknown.
  await db.query("insert into discord_bindings (guild, bot, channels, created_at, added_known) values ($1, $2, '{}', now() - interval '20 days', true)", [G1, bot]);
  await db.query("delete from schema_migrations where name in ('073_bot_pictures.sql', '074_server_profile_fixes.sql')");
  await db.query("insert into schema_migrations (name) values ('072_bot_pictures.sql'), ('073_server_profile_fixes.sql')");
  assert.deepEqual(await migrate(db), ["073_bot_pictures.sql", "074_server_profile_fixes.sql"]);
  assert.equal((await db.query("select added_known from discord_bindings where bot = $1", [bot])).rows[0].added_known, true);
});

test("migration 074: each binding's best time on record, unknown only where nothing says; created_at stays non-null for the old code", async () => {
  const { pool } = await testDatabase({ upTo: "070_triage_status.sql" });
  const db = pool();
  // As in production: ops events began three days ago (035), server profiles a day ago (053).
  await db.query("update schema_migrations set applied_at = now() - interval '72 hours' where name = '035_ops.sql'");
  await db.query("update schema_migrations set applied_at = now() - interval '24 hours' where name = '053_server_profiles.sql'");
  const T0: Date = (await db.query("select applied_at from schema_migrations where name = '053_server_profiles.sql'")).rows[0].applied_at;
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  await db.query("insert into users (id, name) values ($1, 'Ana')", [ANA]);
  const G3 = "100000000000000013";
  const G4 = "100000000000000014";
  // old: made before ops events began. early, late: after. quiet: after, but added where no event was recorded (an
  // admin script), and to a channel there since 053. fresh: made and added since 053.
  const made = { old: ago(96), early: ago(70), late: ago(48), quiet: ago(40), fresh: ago(2) };
  const id = (name: keyof typeof made) => `b00000000000000${Object.keys(made).indexOf(name) + 1}a`;
  for (const name of Object.keys(made) as Array<keyof typeof made>) {
    await db.query("insert into app_bots (bot, owner, created_at) values ($1, $2, $3)", [id(name), ANA, made[name]]);
    await db.query("insert into discord_bots (bot, name) values ($1, $2)", [id(name), name]);
  }
  const bind = (name: keyof typeof made, guild: string, at: Date) =>
    db.query("insert into discord_bindings (guild, bot, channels, created_at) values ($1, $2, '{}', $3)", [guild, id(name), at]);
  for (const name of ["old", "early", "late", "quiet"] as const) await bind(name, G1, T0);
  await bind("early", G2, T0);
  await bind("old", G2, T0);
  const freshAt = ago(1);
  await bind("fresh", G1, freshAt);
  const bound = (name: keyof typeof made, guild: string, at: Date) =>
    db.query("insert into ops_events (kind, subject, detail, at) values ('bot_bound', $1, $2, $3)", [id(name), JSON.stringify({ owner: ANA, guild }), at]);
  await bound("old", G1, ago(60));
  // early: added at 69 hours, then to a second channel at 30; late at 47, and a channel since 053.
  await bound("early", G1, ago(69));
  await bound("early", G1, ago(30));
  await bound("late", G1, ago(47));
  await bound("late", G1, ago(10));
  await bound("quiet", G1, ago(20));
  await bound("fresh", G1, ago(1));
  // early and late have looks in G1 (whose look shows there may change); in G2 early is alone with one.
  for (const name of ["early", "late"] as const) await db.query("insert into bot_profiles (bot, display_name, set_by) values ($1, $2, $3)", [id(name), name, ANA]);
  // G3's name was refused as 053 recorded it, G4 isn't camel's any more.
  await db.query(`insert into guild_bot_profiles (guild, seq, error) values ($1, 3, 'Discord didn''t let camel change its name in this server: its role needs Change Nickname'),
    ($2, 2, 'camel isn''t in this server anymore')`, [G3, G4]);

  assert.ok((await migrate(db)).includes("074_server_profile_fixes.sql"));
  const binding = async (name: keyof typeof made, guild: string) => {
    const { rows: [row] } = await db.query("select created_at, added_known from discord_bindings where guild = $1 and bot = $2", [guild, id(name)]);
    return [row.created_at.getTime(), row.added_known];
  };
  const event = async (name: keyof typeof made, guild: string) =>
    (await db.query("select min(at) as at from ops_events where subject = $1 and detail->>'guild' = $2", [id(name), guild])).rows[0].at.getTime();
  // Every add of the bot on record: its first is when it was added.
  assert.deepEqual(await binding("early", G1), [await event("early", G1), true]);
  assert.deepEqual(await binding("late", G1), [await event("late", G1), true]);
  // Every add on record but none before 053 here (an admin script, or a dropped event): 053's time, an upper bound.
  assert.deepEqual(await binding("quiet", G1), [T0.getTime(), true]);
  assert.deepEqual(await binding("early", G2), [T0.getTime(), true]);
  // Made before adds were recorded: its first recorded one is an upper bound; with none, it isn't known (053's time
  // stays, so created_at is never null).
  assert.deepEqual(await binding("old", G1), [await event("old", G1), true]);
  assert.deepEqual(await binding("old", G2), [T0.getTime(), false]);
  // Made since 053: kept as it was.
  assert.deepEqual(await binding("fresh", G1), [freshAt.getTime(), true]);
  // Expand-only: the code from before reads the table as it did (created_at non-null, its order unchanged in kind).
  const { rows: [column] } = await db.query("select is_nullable from information_schema.columns where table_schema = current_schema() and table_name = 'discord_bindings' and column_name = 'created_at'");
  assert.equal(column.is_nullable, "NO");
  assert.deepEqual((await db.query("select bot from discord_bindings where guild = $1 order by created_at, bot", [G1])).rows.map(row => row.bot),
    [id("early"), id("old"), id("late"), id("quiet"), id("fresh")]);
  const queue = new Map((await db.query("select guild, seq, due_at, nick_refused from guild_bot_profiles")).rows.map(row => [row.guild, row]));
  assert.deepEqual([...queue.keys()].sort(), [G1, G3, G4]);
  // Due in 5 minutes, once a deploy's old task has stopped.
  for (const guild of [G1, G3]) assert.ok(Date.parse(queue.get(guild).due_at) - Date.now() > 4 * 60_000);
  assert.deepEqual([queue.get(G3).seq, queue.get(G4).seq, queue.get(G4).due_at, queue.get(G3).nick_refused], ["4", "2", null, false]);
  // A bot added now gets now, known, as before.
  await db.query("insert into discord_bindings (guild, bot) values ($1, $2)", [G2, id("late")]);
  const [at, known] = await binding("late", G2);
  assert.ok(Date.now() - (at as number) < 60_000 && known === true);
});
