// No "Made with camelAI" line for people who pay (src/app/made-with-off.ts, src/discord/made-with-off.ts;
// docs/paid-credits.md): switching it off with and without credits, renewals once per period, camelBot Plus on every
// bot and its end, what both apps send Discord, the About me line test, and the API's words. Postgres for real,
// Discord faked at its HTTP boundary, and PaidCredits faked as the interface says it behaves.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { MADE_WITH_OFF_CREDITS, storeUrl, type CreditSkus, type PaidCredits, type Wallet } from "../src/app/credit-skus.ts";
import { MadeWithCreditsShort, MadeWithOff, RENEW_LEAD_MS } from "../src/app/made-with-off.ts";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import { BUILDER_INSTRUCTIONS, MADE_WITH_SWITCH, withMadeWithSwitch } from "../src/api/builder.ts";
import { readGuide } from "../src/api/guides.ts";
import { ApiError } from "../src/api/http.ts";
import { BIO_TEST, BIO_TEST_LINE, DiscordApps, DiscordRest, LocalTokenVault, MADE_WITH_LINE, PgBotDirectory, ServerProfiles, aboutMeForDiscord, bioArm, recordCreateRun } from "../src/discord/index.ts";
import { bioTestReadout } from "../src/ops/bio-test.ts";
import { FakeApps, FakeRest } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

/** The shared app's id. */
const APP = "110000000000000001";
const ANA = "300000000000000001";
const BO = "300000000000000002";
const G1 = "100000000000000011";
const G2 = "100000000000000012";
const STORE = storeUrl(APP);
const DAY_MS = 86_400_000;

/**
 * PaidCredits as its interface says, and as camelRun keys a spend: a balance per person, the plan, and each key spent
 * once (a short answer takes nothing; the same key with other words is refused, as camelRun's 409 IDEMPOTENCY_CONFLICT).
 * `failNext`: the next spend gets no answer (throws), having taken the credits first or not (`posted`).
 */
class FakeCredits implements PaidCredits {
  readonly skus: CreditSkus = { sku: { pack500: "1", pack1000: "2", pack2500: "3", plan: "4" }, product: new Map() };
  readonly applicationId = APP;
  readonly balance = new Map<string, number>();
  readonly plans = new Map<string, NonNullable<Wallet["plan"]>>();
  /** Every spend asked, in order: who, the key, and the reference. */
  readonly asked: Array<{ owner: string; key: string; reference: string }> = [];
  failNext: { posted: boolean } | null = null;
  /** Each key spent, and its words. */
  readonly #paid = new Map<string, string>();
  async wallet(owner: string): Promise<Wallet> {
    return { credits: this.balance.get(owner) ?? 0, plan: this.plans.get(owner) ?? null };
  }
  async spend(owner: string, credits: number, key: string, reference: string): Promise<boolean> {
    this.asked.push({ owner, key, reference });
    const known = this.#paid.get(key);
    if (known !== undefined) {
      if (known !== reference) throw new Error("409 IDEMPOTENCY_CONFLICT: this key was used for another entry");
      return true;
    }
    const failing = this.failNext;
    this.failNext = null;
    if (failing && !failing.posted) throw new Error("camelRun didn't answer");
    const have = this.balance.get(owner) ?? 0;
    if (have < credits) return false;
    this.balance.set(owner, have - credits);
    this.#paid.set(key, reference);
    if (failing) throw new Error("camelRun didn't answer");
    return true;
  }
}

/** Two servers, two people, a fake Discord for both apps, and the pieces made with paid credits on. */
async function world(options: { bioTest?: boolean } = {}) {
  const discord = await new FakeRest().start();
  const fakes = new FakeApps();
  discord.handler = async req => {
    const own = await fakes.handle(req);
    if (own) return own;
    if (req.method === "PATCH" && /^\/guilds\/\d+\/members\/@me$/.test(req.path)) return { body: { nick: req.body.nick ?? null, roles: [] } };
    return undefined;
  };
  const { pool } = await testDatabase();
  const db = pool();
  const rest = new DiscordRest({ token: "bot-token", baseUrl: discord.url });
  const directory = new PgBotDirectory(db);
  const apps = new DiscordApps({ db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: APP, apiBase: discord.url, madeWithOff: true });
  const profiles = new ServerProfiles({ db, rest, appId: APP, batch: 10, madeWithOff: true, ...(options.bioTest ? { bioTest: true } : {}) });
  const credits = new FakeCredits();
  const madeWith = new MadeWithOff({ db, paidCredits: credits, apps });
  for (const [id, name] of [[ANA, "Ana"], [BO, "Bo"]]) await db.query("insert into users (id, name) values ($1, $2)", [id, name]);
  /** A bot on Camel's app with a look, in `guild`. */
  const lookBot = async (id: string, owner: string, name: string, guild: string, bio: string) => {
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [id, owner]);
    await directory.createBot({ id, name });
    await directory.bind(id, guild, ["200000000000000001"]);
    await profiles.save(id, owner, { bio });
    return id;
  };
  /** A bot under its own app (connected with its token), and the fake app. */
  const ownBot = async (id: string, owner: string, name: string, description: string) => {
    const app = fakes.add({ owner, description });
    await apps.connect(owner, app.token);
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [id, owner]);
    await directory.createBot({ id, name, app: app.id });
    await apps.updateProfile(owner, app.id, { description });
    return { id, app };
  };
  /** Every due server applied, until none is left. */
  const run = async () => {
    await db.query("update guild_bot_profiles set due_at = now() where due_at is not null and attempts = 0");
    while (await profiles.runDue()) await db.query("update guild_bot_profiles set due_at = now() where due_at is not null and attempts = 0");
  };
  /** The bio a server's member was last sent. */
  const bio = (guild: string) => discord.find("PATCH", `/guilds/${guild}/members/@me`).map(req => req.body).filter(body => "bio" in body).at(-1)?.bio;
  after(() => discord.stop());
  return { db, discord, fakes, directory, apps, profiles, credits, madeWith, lookBot, ownBot, run, bio };
}

test("switching off: 100 credits now takes the line off on both apps; too few changes nothing and says so; back on keeps what was paid", { timeout: 60_000 }, async () => {
  const w = await world();
  const pebble = await w.lookBot("b0000000000000001", ANA, "pebble", G1, "Rolls dice.");
  const dicey = await w.ownBot("b0000000000000002", ANA, "dicey", "Purrs on command.");
  await w.run();
  assert.equal(w.bio(G1), aboutMeForDiscord("Rolls dice.", "camelApp"));
  assert.equal(dicey.app.description, `Purrs on command.\n\n${MADE_WITH_LINE}`);
  w.credits.balance.set(ANA, 150);
  assert.deepEqual(await w.madeWith.view(ANA, pebble), { shown: true, why: "shown", until: null, storeUrl: STORE });

  // Off with enough: the first 30 days are paid now, once, with the period's key; its servers get the text alone.
  const before = Date.now();
  await w.madeWith.set(ANA, pebble, false);
  assert.equal(w.credits.balance.get(ANA), 50);
  assert.equal(w.credits.asked.length, 1);
  assert.match(w.credits.asked[0]!.key, new RegExp(`^made-with:${pebble}:\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$`));
  assert.equal(w.credits.asked[0]!.reference, `No Made with camelAI line on bot ${pebble} for 30 days`);
  const paid = await w.madeWith.view(ANA, pebble);
  assert.deepEqual([paid.shown, paid.why], [false, "paid"]);
  const until = Date.parse(paid.until!);
  assert.ok(until >= before + 30 * DAY_MS && until < Date.now() + 30 * DAY_MS + 1_000, paid.until!);
  await w.run();
  assert.equal(w.bio(G1), "Rolls dice.");
  // Off again: already off, nothing more is taken.
  await w.madeWith.set(ANA, pebble, false);
  assert.deepEqual([w.credits.balance.get(ANA), w.credits.asked.length], [50, 1]);

  // Off with too few: nothing taken, nothing changes, and the words say how many there are and where to get more.
  await assert.rejects(w.madeWith.set(ANA, dicey.id, false), (error: unknown) => error instanceof MadeWithCreditsShort && error.credits === 50
    && error.message === `Turning off “Made with camelAI” costs 100 credits for 30 days, and you have 50. Get more credits, or camelBot Plus, in our store: ${STORE}`);
  assert.equal(dicey.app.description, `Purrs on command.\n\n${MADE_WITH_LINE}`);
  assert.deepEqual(await w.madeWith.view(ANA, dicey.id), { shown: true, why: "shown", until: null, storeUrl: STORE });
  // With more: its own app's About me goes without the line at once, and a save keeps it so.
  w.credits.balance.set(ANA, 250);
  await w.madeWith.set(ANA, dicey.id, false);
  assert.equal(dicey.app.description, "Purrs on command.");
  await w.apps.updateProfile(ANA, dicey.app.id, { description: "Purrs louder." });
  assert.equal(dicey.app.description, "Purrs louder.");
  await w.apps.updateProfile(ANA, dicey.app.id, { name: "dicey-two" });
  assert.equal(dicey.app.description, "Purrs louder.");

  // Back on: the line comes back, renewing stops, nothing is refunded; off again before the paid days end is free.
  await w.madeWith.set(ANA, pebble, true);
  await w.run();
  assert.equal(w.bio(G1), aboutMeForDiscord("Rolls dice.", "camelApp"));
  assert.deepEqual(await w.madeWith.view(ANA, pebble), { shown: true, why: "shown", until: paid.until, storeUrl: STORE });
  assert.equal(w.credits.balance.get(ANA), 150);
  await w.madeWith.set(ANA, pebble, false);
  await w.run();
  assert.deepEqual([w.bio(G1), w.credits.balance.get(ANA), w.credits.asked.length], ["Rolls dice.", 150, 3]);

  // Two clicks at once: the same period, the same key, paid once.
  const kit = await w.lookBot("b0000000000000003", ANA, "kit", G2, "Fetches.");
  await Promise.all([w.madeWith.set(ANA, kit, false), w.madeWith.set(ANA, kit, false)]);
  assert.equal(w.credits.balance.get(ANA), 50);
  const kitKeys = w.credits.asked.filter(entry => entry.key.startsWith(`made-with:${kit}:`)).map(entry => entry.key);
  assert.ok(kitKeys.length >= 1 && new Set(kitKeys).size === 1, kitKeys.join(", "));
});

test("renewal: before the period ends, once per period (a lost answer spends the same key); too few, the line comes back on both apps and says why", { timeout: 60_000 }, async () => {
  const w = await world();
  const pebble = await w.lookBot("b0000000000000001", ANA, "pebble", G1, "Rolls dice.");
  const dicey = await w.ownBot("b0000000000000002", ANA, "dicey", "Purrs.");
  w.credits.balance.set(ANA, 400);
  await w.madeWith.set(ANA, pebble, false);
  await w.madeWith.set(ANA, dicey.id, false);
  await w.run();
  assert.deepEqual([w.bio(G1), dicey.app.description, w.credits.balance.get(ANA)], ["Rolls dice.", "Purrs.", 200]);

  // Nothing is due yet.
  assert.deepEqual(await w.madeWith.round(), { owners: 0, renewed: 0, short: 0, apps: 0 });
  // Its period ends in 10 minutes (inside the 30 before it): the next 30 days, from the end of this one, with its key.
  const end = new Date(Date.now() + 10 * 60_000);
  end.setUTCMilliseconds(0);
  assert.ok(10 * 60_000 < RENEW_LEAD_MS);
  await w.db.query("update made_with_off set paid_through = $2 where bot = $1", [pebble, end]);
  assert.equal((await w.madeWith.round()).renewed, 1);
  assert.equal(w.credits.asked.at(-1)!.key, `made-with:${pebble}:${end.toISOString()}`);
  assert.equal(w.credits.balance.get(ANA), 100);
  const view = await w.madeWith.view(ANA, pebble);
  assert.deepEqual([view.why, view.until], ["paid", new Date(end.getTime() + 30 * DAY_MS).toISOString()]);
  // Done: the next round has nothing to renew.
  assert.equal((await w.madeWith.round()).renewed, 0);

  // The spend went through but its answer was lost (the period's start still kept): asked again, the same key, nothing more taken.
  await w.db.query("update made_with_off set paid_through = $2, renewing_from = $2 where bot = $1", [pebble, end]);
  assert.equal((await w.madeWith.round()).renewed, 1);
  assert.equal(w.credits.asked.at(-1)!.key, `made-with:${pebble}:${end.toISOString()}`);
  assert.equal(w.credits.balance.get(ANA), 100);

  // Too few for both: one renews (100 left), the other comes back on; its note says why, and Discord gets the line.
  const soon = new Date(Date.now() + 5 * 60_000);
  await w.db.query("update made_with_off set paid_through = $1", [soon]);
  const round = await w.madeWith.round();
  assert.deepEqual([round.renewed, round.short], [1, 1]);
  assert.equal(w.credits.balance.get(ANA), 0);
  const shortBot = (await w.madeWith.view(ANA, pebble)).why === "short" ? pebble : dicey.id;
  assert.deepEqual(await w.madeWith.view(ANA, shortBot), { shown: true, why: "short", until: null, storeUrl: STORE });
  // Its paid time ends now, so switching off again starts a new period (and costs again).
  assert.equal((await w.db.query("select paid_through <= now() as ended from made_with_off where bot = $1", [shortBot])).rows[0].ended, true);
  // Then the other, at its next end: both back on, with the line on both apps.
  await w.db.query("update made_with_off set paid_through = $1 where off", [new Date(Date.now() + 60_000)]);
  assert.equal((await w.madeWith.round()).short, 1);
  await w.run();
  assert.equal(w.bio(G1), aboutMeForDiscord("Rolls dice.", "camelApp"));
  assert.equal(dicey.app.description, `Purrs.\n\n${MADE_WITH_LINE}`);
  // Switched off again with credits: a new period from now, a new key; the note goes.
  const earlier = w.credits.asked.filter(entry => entry.key.startsWith(`made-with:${pebble}:`)).map(entry => entry.key);
  w.credits.balance.set(ANA, 100);
  await w.madeWith.set(ANA, pebble, false);
  assert.deepEqual([(await w.madeWith.view(ANA, pebble)).why, w.credits.balance.get(ANA)], ["paid", 0]);
  assert.ok(!earlier.includes(w.credits.asked.at(-1)!.key), w.credits.asked.at(-1)!.key);
});

test("camelBot Plus: every bot of theirs goes without the line, free; when it ends, switched-off bots renew from credits and the rest get the line back", { timeout: 60_000 }, async () => {
  const w = await world();
  const mochi = await w.lookBot("b0000000000000011", BO, "mochi", G2, "Bakes.");
  const bun = await w.ownBot("b0000000000000012", BO, "bun", "Rises.");
  w.credits.balance.set(BO, 100);
  // Switched off before the plan: paid for 30 days.
  await w.madeWith.set(BO, mochi, false);
  assert.equal(w.credits.balance.get(BO), 0);

  // The plan bought: a day on, a round reads the wallet again (no word from the purchase needed), and every bot of
  // theirs goes without the line.
  const renewsAt = new Date(Date.now() + 20 * DAY_MS).toISOString();
  w.credits.plans.set(BO, { left: 1_250, renewsAt, endsAt: null });
  assert.equal((await w.madeWith.round()).owners, 0, "read when switched off: not again for a day");
  await w.db.query("update made_with_owners set checked_at = now() - interval '25 hours'");
  assert.equal((await w.madeWith.round()).owners, 1);
  await w.run();
  assert.equal(w.bio(G2), "Bakes.");
  assert.equal(bun.app.description, "Rises.");
  assert.deepEqual(await w.madeWith.view(BO, bun.id), { shown: false, why: "plan", until: null, storeUrl: STORE });
  // Off with the plan costs nothing (it's off already); a bot made now has no line either.
  const asked = w.credits.asked.length;
  await w.madeWith.set(BO, bun.id, false);
  assert.equal(w.credits.asked.length, asked);
  const roll = await w.ownBot("b0000000000000013", BO, "roll", "Rolls.");
  assert.equal(roll.app.description, "Rolls.");
  // mochi's paid days run out during the plan: nothing is charged, it stays without the line.
  await w.db.query("update made_with_off set paid_through = now() - interval '1 day' where bot = $1", [mochi]);
  await w.madeWith.round();
  assert.equal(w.credits.asked.length, asked);
  assert.equal((await w.madeWith.view(BO, mochi)).why, "plan");

  // The plan ends (its renewal came and went): mochi, switched off, renews from credits; the others get the line back.
  w.credits.plans.delete(BO);
  w.credits.balance.set(BO, 100);
  await w.db.query("update made_with_owners set plan_through = now() - interval '1 minute', checked_at = now() - interval '1 hour' where owner = $1", [BO]);
  await w.madeWith.round();
  await w.run();
  assert.equal(w.credits.balance.get(BO), 0);
  assert.equal(w.bio(G2), "Bakes.");
  assert.deepEqual([(await w.madeWith.view(BO, mochi)).why, (await w.madeWith.view(BO, bun.id)).why], ["paid", "shown"]);
  assert.equal(bun.app.description, `Rises.\n\n${MADE_WITH_LINE}`);
  assert.equal(roll.app.description, `Rolls.\n\n${MADE_WITH_LINE}`);
  // A plan's end Discord can't be told of at once (its token reset): marked, and sent once it's ready again.
  w.credits.plans.set(BO, { left: 1_250, renewsAt, endsAt: null });
  await w.db.query("update discord_apps set status = 'needs_token' where application_id = $1", [roll.app.id]);
  await w.madeWith.refreshOwner(BO);
  assert.equal(roll.app.description, `Rolls.\n\n${MADE_WITH_LINE}`);
  assert.equal((await w.db.query("select app_due from made_with_off where bot = $1", [roll.id])).rows[0].app_due, true);
  await w.db.query("update discord_apps set status = 'ready' where application_id = $1", [roll.app.id]);
  assert.equal((await w.madeWith.round()).apps, 1);
  assert.equal(roll.app.description, "Rolls.");
  // A deleted bot leaves nothing behind.
  await w.db.query("delete from discord_bots where bot = $1", [roll.id]);
  await w.db.query("delete from app_bots where bot = $1", [roll.id]);
  assert.equal((await w.db.query("select count(*)::int as n from made_with_off where bot = $1", [roll.id])).rows[0].n, 0);
});

test("a switch-off whose spend got no answer: asked again (days later, renamed), it pays once, for 30 days from then", { timeout: 60_000 }, async () => {
  const w = await world();
  const pebble = await w.lookBot("b0000000000000001", ANA, "pebble", G1, "Rolls dice.");
  const kit = await w.lookBot("b0000000000000003", ANA, "kit", G2, "Fetches.");
  w.credits.balance.set(ANA, 300);
  const quiet = console.error;
  console.error = () => {};
  try {
    // Three days ago a click's spend got no answer, and took nothing: its start is still kept.
    w.credits.failNext = { posted: false };
    await assert.rejects(w.madeWith.set(ANA, pebble, false), /didn't answer/);
    assert.equal(w.credits.balance.get(ANA), 300);
    assert.equal((await w.madeWith.view(ANA, pebble)).why, "shown");
    await w.db.query("update made_with_off set renewing_from = renewing_from - interval '3 days' where bot = $1", [pebble]);
    const { rows: [{ start }] } = await w.db.query("select renewing_from as start from made_with_off where bot = $1", [pebble]);
    // Renamed since, and switched off now: the kept start's key, the same words, paid once, for 30 days from now.
    await w.db.query("update discord_bots set name = 'pebble-two' where bot = $1", [pebble]);
    const before = Date.now();
    await w.madeWith.set(ANA, pebble, false);
    assert.equal(w.credits.balance.get(ANA), 200);
    assert.deepEqual(w.credits.asked.at(-1), { owner: ANA, key: `made-with:${pebble}:${(start as Date).toISOString()}`, reference: `No Made with camelAI line on bot ${pebble} for 30 days` });
    const paid = await w.madeWith.view(ANA, pebble);
    assert.equal(paid.why, "paid");
    assert.ok(Date.parse(paid.until!) >= before + 30 * DAY_MS, `${paid.until} is 30 days from now, not from three days ago`);

    // The other's spend went through but its answer was lost; asked again after a rename, camelRun finds the same key
    // with the same words: nothing more is taken, and it's off.
    w.credits.failNext = { posted: true };
    await assert.rejects(w.madeWith.set(ANA, kit, false), /didn't answer/);
    assert.equal(w.credits.balance.get(ANA), 100);
    await w.db.query("update discord_bots set name = 'kit-two' where bot = $1", [kit]);
    await w.madeWith.set(ANA, kit, false);
    assert.equal(w.credits.balance.get(ANA), 100);
    assert.equal((await w.madeWith.view(ANA, kit)).why, "paid");
    assert.equal(new Set(w.credits.asked.filter(entry => entry.key.startsWith(`made-with:${kit}:`)).map(entry => entry.key)).size, 1);
  } finally { console.error = quiet; }
});

test("camelBot Plus cancelled (ending): kept until its end, read again then; once over, the line comes back", { timeout: 60_000 }, async () => {
  const w = await world();
  const mochi = await w.lookBot("b0000000000000011", BO, "mochi", G2, "Bakes.");
  const endsAt = new Date(Date.now() + 5 * DAY_MS).toISOString();
  w.credits.plans.set(BO, { left: 1_250, renewsAt: null, endsAt });
  await w.madeWith.refreshOwner(BO);
  const kept = async () => (await w.db.query("select plan, plan_through from made_with_owners where owner = $1", [BO])).rows[0];
  assert.deepEqual([(await kept()).plan, (await kept()).plan_through.toISOString()], [true, endsAt]);
  assert.equal((await w.madeWith.view(BO, mochi)).why, "plan");
  // Not read again before its end draws near.
  assert.equal((await w.madeWith.round()).owners, 0);
  // Its end comes: read again, the wallet has no plan, and the line is back.
  w.credits.plans.delete(BO);
  await w.db.query("update made_with_owners set plan_through = now() + interval '10 minutes', checked_at = now() - interval '11 minutes' where owner = $1", [BO]);
  assert.equal((await w.madeWith.round()).owners, 1);
  assert.equal((await kept()).plan, false);
  await w.run();
  assert.equal(w.bio(G2), aboutMeForDiscord("Bakes.", "camelApp"));
});

test("stopped (a drain): no round starts; settled waits for a wallet read under way", { timeout: 60_000 }, async () => {
  const w = await world();
  const pebble = await w.lookBot("b0000000000000001", ANA, "pebble", G1, "Rolls dice.");
  w.credits.balance.set(ANA, 200);
  await w.madeWith.set(ANA, pebble, false);
  // Due for renewal, but stopped: nothing runs.
  await w.db.query("update made_with_off set paid_through = now() + interval '10 minutes' where bot = $1", [pebble]);
  w.madeWith.stop();
  assert.equal(await w.madeWith.run(), undefined);
  assert.equal(w.credits.balance.get(ANA), 100);
  // A purchase's word under way is waited for.
  let read = false;
  void w.madeWith.refreshOwner(ANA).then(() => { read = true; });
  await w.madeWith.settled();
  assert.equal(read, true);
  // Started again, the round renews it.
  w.madeWith.start();
  assert.equal((await w.madeWith.run())?.renewed, 1);
  w.madeWith.stop();
});

test("a lost re-send is found at the next node start; paid credits off, every look keeps the line, whatever the tables hold", { timeout: 60_000 }, async () => {
  const w = await world();
  const pebble = await w.lookBot("b0000000000000001", ANA, "pebble", G1, "Rolls dice.");
  await w.directory.guildInstalled(G1, "Server one");
  await w.run();
  // Paid for, but the node stopped before its server was queued: Discord still shows the line.
  w.credits.balance.set(ANA, 100);
  await w.madeWith.set(ANA, pebble, false);
  await w.db.query("update guild_bot_profiles set due_at = null, seq = seq + 1, applied = $2 where guild = $1", [G1, JSON.stringify({ nick: "pebble", avatar: null, banner: null, bio: aboutMeForDiscord("Rolls dice.", "camelApp") })]);
  assert.equal(await w.profiles.backfill({ delayMs: 0 }), 1);
  await w.run();
  assert.equal(w.bio(G1), "Rolls dice.");
  assert.equal(await w.profiles.backfill({ delayMs: 0 }), 0, "settled: nothing more");
  // Paid credits off: the line, whatever was paid.
  const off = new ServerProfiles({ db: w.db, rest: new DiscordRest({ token: "bot-token", baseUrl: w.discord.url }), appId: APP });
  assert.equal((await off.desired(G1)).member.bio, aboutMeForDiscord("Rolls dice.", "camelApp"));
  assert.equal((await w.profiles.desired(G1)).member.bio, "Rolls dice.");
  assert.equal(await off.backfill({ delayMs: 0 }), 1, "its server gets the line back");
});

test("the About me line test: a bot without the line is out of it (no test line, runs recorded as none, in no arm of the readout)", { timeout: 60_000 }, async () => {
  const w = await world({ bioTest: true });
  let id = 100000000000000100n;
  while (bioArm(String(id)) !== "camel-create") id++;
  const T = String(id);
  const pebble = await w.lookBot("b0000000000000001", ANA, "pebble", T, "Rolls dice.");
  await w.directory.guildInstalled(T, "Test server");
  await w.run();
  assert.equal(w.bio(T), `Rolls dice.\n\n${BIO_TEST_LINE}`);
  w.credits.balance.set(ANA, 100);
  await w.madeWith.set(ANA, pebble, false);
  await w.run();
  assert.equal(w.bio(T), "Rolls dice.");
  await w.db.query("insert into bio_tests (salt) values ($1)", [BIO_TEST.salt]);
  await recordCreateRun(w.db, { user: BO, guild: T, newAccount: false });
  assert.equal((await w.db.query("select shown from camel_create_runs")).rows[0].shown, "none");
  const readout = await bioTestReadout(w.db, []);
  assert.deepEqual(readout.summary.servers, { "camel-create": 0, control: 0, outside: 0, no_line: 1 });
  assert.equal(readout.summary.no_line_runs, 1);
  assert.equal(readout.rows.reduce((sum, row) => sum + row.create_runs, 0), 0);
});

test("the API: a bot's madeWith, its switch, 402 credits_short with words, and 503 while paid credits are off", { timeout: 60_000 }, async () => {
  const w = await world();
  const pebble = await w.lookBot("b0000000000000001", ANA, "pebble", G1, "Rolls dice.");
  const deps = (madeWith?: MadeWithOff) => ({ db: w.db, admin: { directory: w.directory }, rest: new DiscordRest({ token: "bot-token", baseUrl: w.discord.url }), ...(madeWith ? { madeWith } : {}) }) as unknown as BotsDeps;
  const bots = new Bots(deps(w.madeWith));
  const bot = await bots.withMadeWith(ANA, await bots.get(ANA, pebble));
  assert.deepEqual(bot.madeWith, { shown: true, why: "shown", until: null, storeUrl: STORE });
  await assert.rejects(bots.setMadeWith(ANA, pebble, false), (error: unknown) => error instanceof ApiError && error.status === 402 && error.code === "credits_short" && error.message.includes(STORE));
  w.credits.balance.set(ANA, MADE_WITH_OFF_CREDITS);
  const off = await bots.setMadeWith(ANA, pebble, false);
  assert.deepEqual([off.id, off.madeWith?.shown, off.madeWith?.why], [pebble, false, "paid"]);
  // Someone else's bot: not found, as every bot route answers.
  await assert.rejects(bots.setMadeWith(BO, pebble, true), (error: unknown) => error instanceof ApiError && error.status === 404);
  // Off: no field, and the switch says it isn't offered.
  const plain = new Bots(deps());
  assert.equal("madeWith" in await plain.withMadeWith(ANA, await plain.get(ANA, pebble)), false);
  await assert.rejects(plain.setMadeWith(ANA, pebble, true), (error: unknown) => error instanceof ApiError && error.status === 503 && error.code === "credits_unavailable");
});

test("camel-builder hears the line can come off only while paid credits are on: its prompt and the settings guide", () => {
  const fixed = "(it can't be turned off)";
  assert.ok(BUILDER_INSTRUCTIONS.includes(fixed) && readGuide("settings").includes(fixed));
  assert.equal(withMadeWithSwitch(BUILDER_INSTRUCTIONS, false), BUILDER_INSTRUCTIONS);
  for (const text of [BUILDER_INSTRUCTIONS, readGuide("settings")]) {
    const on = withMadeWithSwitch(text, true);
    assert.ok(on.includes(MADE_WITH_SWITCH) && !on.includes(fixed));
  }
  assert.match(MADE_WITH_SWITCH, /"Show 'Made with camelAI'".*Settings.*100 credits every 30 days.*free on all their bots with camelBot Plus/);
});
