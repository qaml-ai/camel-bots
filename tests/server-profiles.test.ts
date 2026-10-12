// Per-server bot profiles on the shared app (src/discord/server-profiles.ts): the identity rules, the queue and what
// it sends Discord, with Postgres and Discord faked at its HTTP boundary.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DiscordRest, PgBotDirectory, ProfileError, ServerProfiles, cleanText, identityOf, parseImage, PROFILE_LIMITS } from "../src/discord/index.ts";
import { FakeRest, type FakeResponse } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const G1 = "100000000000000011";
const G2 = "100000000000000012";
const ANA = "300000000000000001";
const BO = "300000000000000002";

const png = (size = 64) => `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(size)]).toString("base64")}`;
const gif = () => `data:image/gif;base64,${Buffer.concat([Buffer.from("GIF89a"), randomBytes(16)]).toString("base64")}`;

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
  for (const name of ["camel", "Camel Builder", "camel-bots", "Discord", "clyde"]) refused(() => cleanText(name, "displayName"), "reserved");
  assert.equal(cleanText("camelot", "displayName"), "camelot");
});

test("a server's identity: the chosen bot while it's there, else the first added with a profile", () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 9, 12, 12, minutes));
  const pebble = { bot: "b0000000000000001", name: "pebble", boundAt: at(0), hasProfile: false };
  const mochi = { bot: "b0000000000000002", name: "mochi", boundAt: at(5), hasProfile: true };
  const kit = { bot: "b0000000000000003", name: "kit", boundAt: at(9), hasProfile: true };
  assert.equal(identityOf([], null), null);
  assert.equal(identityOf([pebble], null), null);
  assert.equal(identityOf([pebble, kit, mochi], null)?.bot, mochi.bot);
  assert.equal(identityOf([pebble, mochi, kit], kit.bot)?.bot, kit.bot);
  // Chosen, it shows even without a profile (camel's own look then); gone, the default rule again.
  assert.equal(identityOf([pebble, mochi], pebble.bot)?.bot, pebble.bot);
  assert.equal(identityOf([mochi, kit], pebble.bot)?.bot, mochi.bot);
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

    // A profile: its server gets the name (its own when no display name), picture and bio, and the bytes Discord takes.
    const avatar = png();
    const view = await profiles.save(pebble, ANA, { avatar, bio: "I keep score." });
    assert.match(view!.avatarUrl!, /^\/bot-pictures\/b0000000000000001\/[0-9a-f]{32}$/);
    assert.equal(view!.bannerUrl, null);
    await run();
    assert.deepEqual(patches(G1), [{ nick: "pebble", avatar, bio: "I keep score." }]);
    const picture = await profiles.picture(pebble, view!.avatarUrl!.split("/").pop()!);
    assert.equal(`data:${picture!.type};base64,${picture!.bytes.toString("base64")}`, avatar);
    const [server] = await profiles.servers(pebble, ANA);
    assert.deepEqual([server.identity, server.state, server.error], [{ id: pebble, name: "pebble", emoji: "🪨", mine: true, chosen: false }, "applied", null]);
    assert.equal((await row(G1)).applied_bot, pebble);
    // Why it's shown: the first bot added there with a look, and when.
    const addedAt = (await db.query("select created_at from discord_bindings where guild = $1 and bot = $2", [G1, pebble])).rows[0].created_at.toISOString();
    assert.deepEqual([server.reason, server.chosenBy, server.identityAddedAt, server.why], ["first", null, addedAt, `the first bot added here with a look (added ${addedAt.slice(0, 10)})`]);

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
    // Bo may not take it over from Ana's bot without Manage Server; Ana may switch among her own.
    assert.equal(await profiles.ownerMayChoose(G1, mochi, BO), false);
    assert.equal(await profiles.ownerMayChoose(G1, pebble, ANA), true);
    assert.equal(await profiles.ownerMayChoose(G1, pebble, BO), false);
    // A server admin chooses mochi: its whole profile goes (pebble's bio cleared), recorded with who chose.
    await profiles.choose(G1, mochi, BO);
    await run();
    const mochiAvatar = patches(G1).at(-1)!.avatar;
    assert.deepEqual(patches(G1).at(-1), { nick: "Mochi", avatar: mochiAvatar, bio: null });
    assert.match(mochiAvatar, /^data:image\/gif;base64,/);
    assert.deepEqual([(await row(G1)).chosen_bot, (await row(G1)).chosen_by, (await row(G1)).applied_bot], [mochi, BO, mochi]);
    const chosen = (await profiles.servers(pebble, ANA))[0];
    assert.deepEqual(chosen.identity, { id: mochi, name: "mochi", emoji: "🎲", mine: false, chosen: true });
    // Chosen by its own owner (Bo): said so, by name.
    assert.deepEqual([chosen.reason, chosen.chosenBy, chosen.why], ["chosen", { name: "Bo", role: "owner" }, "chosen for this server by its owner, Bo"]);
    // Now Ana's bot isn't shown, and the shown one isn't hers: she needs Manage Server to change it back.
    assert.equal(await profiles.ownerMayChoose(G1, pebble, ANA), false);
    await assert.rejects(profiles.choose(G2, mochi, BO), (error: unknown) => error instanceof ProfileError && error.status === 404);

    // The chosen bot leaves: back to the first with a profile.
    await directory.unbind(mochi, G1);
    await run();
    assert.deepEqual(patches(G1).at(-1), { nick: "Pebble the Scorekeeper", avatar, bio: "I keep score." });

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
    assert.deepEqual(patches(G2).slice(-2), [{ nick: "Pebble", bio: "Scores." }, { bio: "Scores." }]);
    status = (await profiles.servers(pebble, ANA)).find(entry => entry.guildId === G2)!;
    assert.deepEqual([status.state, status.error], ["failed", "Discord didn't let camel change its name in this server: its role needs Change Nickname"]);
    // G1 took both.
    assert.deepEqual(patches(G1).at(-1), { nick: "Pebble", bio: "Scores." });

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
    assert.deepEqual(patches(G1).at(-1), { nick: "Pebble!", avatar: bigger, bio: "Scores." });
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
    assert.deepEqual(patches(G1).at(-1), { nick: "Back" });
    await directory.removeBot(pebble);
    await db.query("delete from app_bots where bot = $1", [pebble]);
    await run();
    assert.deepEqual(patches(G1).at(-1), { nick: null });
  } finally {
    await discord.stop();
  }
});
