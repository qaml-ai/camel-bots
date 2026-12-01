// No "Made with camelAI" line for people who pay (src/app/made-with-off.ts, src/discord/made-with-off.ts;
// docs/paid-credits.md): switching it off with and without credits, renewals once per period, camelBot Plus on up to
// 5 bots (its places, when it starts and when it ends), what both apps send Discord, the About me line test, and the
// API's words. Postgres for real,
// Discord faked at its HTTP boundary, and PaidCredits faked as the interface says it behaves.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { MADE_WITH_OFF_CREDITS, MADE_WITH_PLAN_BOTS, storeUrl, type CreditSkus, type PaidCredits, type Wallet } from "../src/app/credit-skus.ts";
import { FOUNDER_IDS } from "../src/app/founders.ts";
import { transferMadeWithReturns, MadeWithCreditsShort, MadeWithOff, MadeWithPriceChanged, RENEW_LEAD_MS } from "../src/app/made-with-off.ts";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import { BUILDER_INSTRUCTIONS, MADE_WITH_FIXED, MADE_WITH_SWITCH, MADE_WITH_WORKER_SWITCH, withMadeWithSwitch } from "../src/api/builder.ts";
import { readGuide } from "../src/api/guides.ts";
import { ApiError } from "../src/api/http.ts";
import { BIO_TEST, BIO_TEST_LINE, DiscordApps, DiscordRest, LocalTokenVault, MADE_WITH_LINE, PgBotDirectory, ServerProfiles, aboutMeForDiscord, bioArm, recordCreateRun } from "../src/discord/index.ts";
import { LINE_OFF_SQL } from "../src/discord/made-with-off.ts";
import { bioTestReadout } from "../src/ops/bio-test.ts";
import { FakeApps, FakeRest } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

/** The shared app's id. */
const APP = "110000000000000001";
const ANA = "300000000000000001";
const BO = "300000000000000002";
const G1 = "100000000000000011";
const G2 = "100000000000000012";
const G3 = "100000000000000013";
const G4 = "100000000000000014";
const G5 = "100000000000000015";
const G6 = "100000000000000016";
const G7 = "100000000000000017";
const G8 = "100000000000000018";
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
  /** When set, answers a wallet read in its place (a slow or out-of-order camelRun); undefined: the usual answer. */
  onWallet?: (owner: string) => Promise<Wallet> | undefined;
  /** Run once when a spend is refused, before its answer: what happens meanwhile. */
  onShort?: () => Promise<void>;
  /** Each key spent, and its words. */
  readonly #paid = new Map<string, string>();
  async wallet(owner: string): Promise<Wallet> {
    const hooked = this.onWallet?.(owner);
    if (hooked) return hooked;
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
    if (have < credits) {
      const meanwhile = this.onShort;
      this.onShort = undefined;
      if (meanwhile) await meanwhile();
      return false;
    }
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
  /** Its first version released: a live bot. */
  const release = async (id: string) => {
    await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', '{}')", [id]);
    await db.query("insert into bot_releases (bot, version) values ($1, 1)", [id]);
  };
  /** Every due server applied, until none is left. */
  const run = async () => {
    await db.query("update guild_bot_profiles set due_at = now() where due_at is not null and attempts = 0");
    while (await profiles.runDue()) await db.query("update guild_bot_profiles set due_at = now() where due_at is not null and attempts = 0");
  };
  /** The bio a server's member was last sent. */
  const bio = (guild: string) => discord.find("PATCH", `/guilds/${guild}/members/@me`).map(req => req.body).filter(body => "bio" in body).at(-1)?.bio;
  after(() => discord.stop());
  /** The bots of `owner` the plan covers now. */
  const covered = async (owner: string) => (await db.query<{ bot: string }>(
    "select m.bot from made_with_off m join app_bots b using (bot) where b.owner = $1 and m.off and m.plan_at is not null order by m.bot", [owner])).rows.map(row => row.bot);
  return { db, discord, fakes, directory, apps, profiles, credits, madeWith, lookBot, ownBot, release, run, bio, covered };
}

test("founders hide the line on both apps without a wallet, row or renewal charge", async t => {
  const w = await world();
  const founder = FOUNDER_IDS[0];
  await w.db.query("insert into users(id, name) values ($1, 'Founder')", [founder]);
  const shared = await w.lookBot("shared-founder", founder, "notes", G1, "Notes.");
  const own = await w.ownBot("own-founder", founder, "dice", "Rolls dice.");
  const ordinary = await w.lookBot("ordinary", ANA, "cards", G2, "Cards.");
  const { rows } = await w.db.query(`select bot, ${LINE_OFF_SQL("b.bot", "b.owner")} as off
    from app_bots b order by bot`);
  assert.deepEqual(rows, [{ bot: ordinary, off: false }, { bot: own.id, off: true }, { bot: shared, off: true }]);
  const wallet = t.mock.method(w.credits, "wallet");
  const views = await w.madeWith.views(founder, [shared, own.id]);
  for (const bot of [shared, own.id]) assert.deepEqual(views.get(bot), {
    shown: false, why: "plan", until: null, plan: { used: 0, of: null }, price: 0, storeUrl: STORE,
  });
  own.app.description = aboutMeForDiscord("Rolls dice.", "ownApp");
  await assert.rejects(w.madeWith.set(founder, own.id, true), { code: "made_with_founder" });
  await w.madeWith.set(founder, own.id, false);
  await w.madeWith.set(founder, shared, false, MADE_WITH_OFF_CREDITS);
  assert.equal(wallet.mock.callCount(), 0);
  assert.equal((await w.db.query("select bot from made_with_off")).rowCount, 0);
  await w.run();
  assert.equal(own.app.description, "Rolls dice.");
  assert.equal(w.bio(G1), "Notes.");
  assert.equal(w.bio(G2), aboutMeForDiscord("Cards.", "camelApp"));

  // The existing profile still shows the old line after deploy, with paid credits turned off.
  await w.directory.guildInstalled(G1, "Server one");
  await w.db.query("update guild_bot_profiles set applied = jsonb_set(applied, '{bio}', to_jsonb($2::text)) where guild=$1",
    [G1, aboutMeForDiscord("Notes.", "camelApp")]);
  const profiles = new ServerProfiles({ db: w.db, rest: new DiscordRest({ token: "bot-token", baseUrl: w.discord.url }), appId: APP });
  assert.equal(await profiles.backfill({ delayMs: 0 }), 1);
  await profiles.runDue();
  assert.equal(w.bio(G1), "Notes.");
  assert.equal(await profiles.backfill({ delayMs: 0 }), 0);

  const returns = (recipient: string) => w.db.query(`select ${transferMadeWithReturns("$1", "$2")} as returns`, [shared, recipient]);
  assert.equal((await returns(ANA)).rows[0].returns, true);
  assert.equal((await returns(FOUNDER_IDS[1])).rows[0].returns, false);

  await w.db.query("insert into made_with_off(bot, off, paid_through) values ($1, false, now() + interval '1 day')", [shared]);
  assert.equal((await returns(ANA)).rows[0].returns, true);
  await w.db.query("update made_with_off set off=true, paid_through=now() where bot=$1", [shared]);
  await w.db.query(`insert into made_with_off(bot, off, renewing_from, updated_at)
    values ($1, true, date_trunc('milliseconds', now() - interval '1 hour'), now() - interval '1 hour')`, [own.id]);
  assert.equal((await w.madeWith.preview(w.db)).wouldCharge, 0);
  await w.madeWith.round();
  assert.equal(w.credits.asked.length, 0);
  assert.equal((await w.db.query("select renewing_from from made_with_off where bot=$1", [own.id])).rows[0].renewing_from, null);
});

test("switching off: 100 credits now takes the line off on both apps; too few changes nothing and says so; back on keeps what was paid", { timeout: 60_000 }, async () => {
  const w = await world();
  const pebble = await w.lookBot("b0000000000000001", ANA, "pebble", G1, "Rolls dice.");
  const dicey = await w.ownBot("b0000000000000002", ANA, "dicey", "Purrs on command.");
  await w.run();
  assert.equal(w.bio(G1), aboutMeForDiscord("Rolls dice.", "camelApp"));
  assert.equal(dicey.app.description, `Purrs on command.\n\n${MADE_WITH_LINE}`);
  w.credits.balance.set(ANA, 150);
  assert.deepEqual(await w.madeWith.view(ANA, pebble), { shown: true, why: "shown", until: null, plan: null, price: 100, storeUrl: STORE });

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
  assert.deepEqual(await w.madeWith.view(ANA, dicey.id), { shown: true, why: "shown", until: null, plan: null, price: 100, storeUrl: STORE });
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
  assert.deepEqual(await w.madeWith.view(ANA, pebble), { shown: true, why: "shown", until: paid.until, plan: null, price: 0, storeUrl: STORE });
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

test("renewal: before the period ends, once per period (a lost answer is found in the ledger); too few, the line comes back on both apps and says why", { timeout: 60_000 }, async () => {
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

  // A lost response is settled from the receipt even when the period starts in the future.
  const callsBeforeRecovery = w.credits.asked.length;
  await w.db.query("insert into credit_spends(key,owner,credits,reference) values($1,$2,100,'fixture')", [`made-with:${pebble}:${end.toISOString()}`, ANA]);
  await w.db.query("update made_with_off set paid_through = $2, renewing_from = $2, updated_at = now() - interval '6 minutes' where bot = $1", [pebble, end]);
  assert.equal((await w.madeWith.round()).renewed, 1);
  assert.equal(w.credits.asked.length, callsBeforeRecovery);
  assert.equal(w.credits.balance.get(ANA), 100);

  // Too few for both: one renews (100 left), the other comes back on; its note says why, and Discord gets the line.
  const soon = new Date(Date.now() + 5 * 60_000);
  await w.db.query("update made_with_off set paid_through = $1", [soon]);
  const round = await w.madeWith.round();
  assert.deepEqual([round.renewed, round.short], [1, 1]);
  assert.equal(w.credits.balance.get(ANA), 0);
  const shortBot = (await w.madeWith.view(ANA, pebble)).why === "short" ? pebble : dicey.id;
  assert.deepEqual(await w.madeWith.view(ANA, shortBot), { shown: true, why: "short", until: null, plan: null, price: 100, storeUrl: STORE });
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

test("camelBot Plus: switching off is free on 5 bots and the 6th is charged; on again frees a place, which a renewal takes free", { timeout: 60_000 }, async () => {
  const w = await world();
  const [a, b, c, d, e, f] = [
    await w.lookBot("b0000000000000021", ANA, "ash", G1, "One."),
    await w.lookBot("b0000000000000022", ANA, "birch", G2, "Two."),
    await w.lookBot("b0000000000000023", ANA, "cedar", G3, "Three."),
    await w.lookBot("b0000000000000024", ANA, "dogwood", G4, "Four."),
    await w.lookBot("b0000000000000025", ANA, "elm", G5, "Five."),
    await w.lookBot("b0000000000000026", ANA, "fir", G6, "Six."),
  ] as const;
  w.credits.plans.set(ANA, { tier: "plus", provider: "discord", left: 1_000, renewsAt: new Date(Date.now() + 20 * DAY_MS).toISOString(), endsAt: null });
  // None is live, so the plan's start fills no place: each is switched off by hand.
  await w.madeWith.refreshOwner(ANA);
  assert.deepEqual(await w.covered(ANA), []);
  assert.deepEqual(await w.madeWith.view(ANA, a), { shown: true, why: "shown", until: null, plan: { used: 0, of: 5 }, price: 0, storeUrl: STORE });
  for (const bot of [a, b, c, d, e]) await w.madeWith.set(ANA, bot, false);
  assert.equal(w.credits.asked.length, 0, "the plan's 5: nothing charged");
  assert.deepEqual(await w.madeWith.view(ANA, b), { shown: false, why: "plan", until: null, plan: { used: 5, of: 5 }, price: 0, storeUrl: STORE });
  // Off again: one it covers already, nothing changes.
  await w.madeWith.set(ANA, a, false);
  assert.deepEqual([await w.covered(ANA), w.credits.asked.length], [[a, b, c, d, e], 0]);

  // The 6th: as without the plan, and its words say the plan's 5 are in use.
  await assert.rejects(w.madeWith.set(ANA, f, false), (error: unknown) => error instanceof MadeWithCreditsShort && error.credits === 0
    && error.message === `camelBot Plus covers 5 bots, and all 5 are in use. Turning off “Made with camelAI” on this one costs 100 credits for 30 days, and you have 0. Get more credits in our store: ${STORE}`);
  assert.deepEqual(await w.madeWith.view(ANA, f), { shown: true, why: "shown", until: null, plan: { used: 5, of: 5 }, price: 100, storeUrl: STORE });
  w.credits.balance.set(ANA, 100);
  await w.madeWith.set(ANA, f, false);
  assert.equal(w.credits.balance.get(ANA), 0);
  const asked = w.credits.asked.length;
  const paid = await w.madeWith.view(ANA, f);
  assert.deepEqual([paid.shown, paid.why, paid.plan], [false, "paid", { used: 5, of: 5 }]);
  await w.run();
  assert.deepEqual([G1, G2, G3, G4, G5, G6].map(w.bio), ["One.", "Two.", "Three.", "Four.", "Five.", "Six."]);

  // birch back on: its place is free, the line comes back.
  await w.madeWith.set(ANA, b, true);
  assert.deepEqual(await w.covered(ANA), [a, c, d, e]);
  assert.deepEqual(await w.madeWith.view(ANA, b), { shown: true, why: "shown", until: null, plan: { used: 4, of: 5 }, price: 0, storeUrl: STORE });
  await w.run();
  assert.equal(w.bio(G2), aboutMeForDiscord("Two.", "camelApp"));
  // fir's paid days end: its renewal takes the free place, nothing charged, and it stays without the line.
  await w.db.query("update made_with_off set paid_through = now() + interval '10 minutes' where bot = $1", [f]);
  await w.madeWith.round();
  assert.equal(w.credits.asked.length, asked);
  assert.deepEqual(await w.covered(ANA), [a, c, d, e, f]);
  assert.deepEqual(await w.madeWith.view(ANA, f), { shown: false, why: "plan", until: null, plan: { used: 5, of: 5 }, price: 0, storeUrl: STORE });
  // A bot the plan covers is never due while it lasts, whatever its paid days say.
  await w.db.query("update made_with_off set paid_through = now() - interval '1 day' where bot = $1", [f]);
  assert.deepEqual([(await w.madeWith.round()).renewed, w.credits.asked.length], [0, asked]);
  await w.run();
  assert.equal(w.bio(G6), "Six.");
});

test("camelBot Plus: two bots switched off at once can't both take the last place", { timeout: 60_000 }, async () => {
  const w = await world();
  const bots = [
    await w.lookBot("b0000000000000031", ANA, "one", G1, "1."),
    await w.lookBot("b0000000000000032", ANA, "two", G2, "2."),
    await w.lookBot("b0000000000000033", ANA, "three", G3, "3."),
    await w.lookBot("b0000000000000034", ANA, "four", G4, "4."),
    await w.lookBot("b0000000000000035", ANA, "five", G5, "5."),
    await w.lookBot("b0000000000000036", ANA, "six", G6, "6."),
  ] as const;
  w.credits.plans.set(ANA, { tier: "plus", provider: "discord", left: 1_000, renewsAt: new Date(Date.now() + 20 * DAY_MS).toISOString(), endsAt: null });
  for (const bot of bots.slice(0, 4)) await w.madeWith.set(ANA, bot, false);
  const results = await Promise.allSettled([w.madeWith.set(ANA, bots[4], false), w.madeWith.set(ANA, bots[5], false)]);
  assert.deepEqual(results.map(result => result.status).sort(), ["fulfilled", "rejected"]);
  assert.ok(results.some(result => result.status === "rejected" && result.reason instanceof MadeWithCreditsShort));
  assert.equal((await w.covered(ANA)).length, MADE_WITH_PLAN_BOTS);
  assert.equal(w.credits.balance.get(ANA) ?? 0, 0);
});

test("camelBot Plus starts: paid bots take its places first (longest off first), then live bots with the line, most servers first, newest on a tie; never more than 5, never again at a renewal", { timeout: 60_000 }, async () => {
  const w = await world();
  // Bo: six bots switched off and paid for before the plan, a live bot in 3 servers and a live bot in 1.
  const p1 = await w.lookBot("b0000000000000041", BO, "first-paid", G1, "P1.");
  const p2 = await w.lookBot("b0000000000000042", BO, "second-paid", G2, "P2.");
  const p3 = await w.lookBot("b0000000000000045", BO, "third-paid", G5, "P3.");
  const p4 = await w.lookBot("b0000000000000046", BO, "fourth-paid", G6, "P4.");
  const p5 = await w.lookBot("b0000000000000047", BO, "fifth-paid", G7, "P5.");
  const p6 = await w.lookBot("b0000000000000048", BO, "sixth-paid", G8, "P6.");
  const wide = await w.lookBot("b0000000000000043", BO, "wide", G3, "Wide.");
  const narrow = await w.lookBot("b0000000000000044", BO, "narrow", G4, "Narrow.");
  for (const bot of [p1, p2, p3, p4, p5, p6, wide, narrow]) await w.release(bot);
  for (const guild of [G4, G5]) await w.directory.bind(wide, guild, ["200000000000000001"]);
  w.credits.balance.set(BO, 600);
  for (const bot of [p6, p5, p4, p3, p2, p1]) await w.madeWith.set(BO, bot, false);
  // p2 has been off the longest and p4 the shortest.
  for (const [daysAgo, bot] of [p4, p3, p6, p5, p1, p2].entries()) {
    await w.db.query("update made_with_off set off_at = now() - make_interval(days => $2) where bot = $1", [bot, daysAgo]);
  }
  const p2Through = (await w.db.query("select paid_through from made_with_off where bot = $1", [p2])).rows[0].paid_through as Date;
  const asked = w.credits.asked.length;
  w.credits.plans.set(BO, { tier: "plus", provider: "discord", left: 1_000, renewsAt: new Date(Date.now() + 20 * DAY_MS).toISOString(), endsAt: null });
  await w.madeWith.refreshOwner(BO);
  assert.deepEqual(await w.covered(BO), [p1, p2, p3, p5, p6].sort());
  assert.equal(w.credits.asked.length, asked, "nothing charged");
  // Their paid days stay.
  assert.equal(((await w.db.query("select paid_through from made_with_off where bot = $1", [p2])).rows[0].paid_through as Date).getTime(), p2Through.getTime());
  assert.deepEqual(await Promise.all([p4, wide, narrow].map(async bot => (await w.madeWith.view(BO, bot)).why)), ["paid", "shown", "shown"]);
  // p3 and p4 back on, then a new plan (the old one ended): the longest off take the places, then the widest live bot.
  await w.madeWith.set(BO, p3, true);
  await w.madeWith.set(BO, p4, true);
  w.credits.plans.delete(BO);
  await w.madeWith.refreshOwner(BO);
  w.credits.plans.set(BO, { tier: "plus", provider: "discord", left: 1_000, renewsAt: new Date(Date.now() + 20 * DAY_MS).toISOString(), endsAt: null });
  await w.madeWith.refreshOwner(BO);
  assert.deepEqual(await w.covered(BO), [p1, p2, p5, p6, wide].sort());
  await w.run();
  assert.deepEqual([w.bio(G3), w.bio(G4)], ["Wide.", aboutMeForDiscord("Narrow.", "camelApp")]);

  // Ana: six live bots with a look (one in 2 servers, five in 1, made a day apart), one not live in 5 servers, and
  // a live one in 4 servers with no look (its About me never shows the line).
  const made = (bot: string, daysAgo: number) => w.db.query("update app_bots set created_at = now() - make_interval(days => $2) where bot = $1", [bot, daysAgo]);
  const two = await w.lookBot("b0000000000000051", ANA, "two-servers", G1, "Two.");
  await w.directory.bind(two, G2, ["200000000000000001"]);
  const old = await w.lookBot("b0000000000000052", ANA, "old", G3, "Old.");
  const mid = await w.lookBot("b0000000000000053", ANA, "mid", G4, "Mid.");
  const young = await w.lookBot("b0000000000000054", ANA, "young", G5, "Young.");
  const older = await w.lookBot("b0000000000000057", ANA, "older", G6, "Older.");
  const newer = await w.lookBot("b0000000000000058", ANA, "newer", G7, "Newer.");
  for (const [bot, daysAgo] of [[two, 9], [old, 5], [older, 4], [mid, 3], [newer, 2], [young, 1]] as const) {
    await w.release(bot);
    await made(bot, daysAgo);
  }
  const draft = await w.lookBot("b0000000000000055", ANA, "draft", G2, "Draft.");
  for (const guild of [G1, G3, G4, G5]) await w.directory.bind(draft, guild, ["200000000000000001"]);
  const faceless = "b0000000000000056";
  await w.db.query("insert into app_bots (bot, owner) values ($1, $2)", [faceless, ANA]);
  await w.directory.createBot({ id: faceless, name: "faceless" });
  for (const guild of [G1, G2, G3, G4]) await w.directory.bind(faceless, guild, ["200000000000000001"]);
  await w.release(faceless);
  w.credits.plans.set(ANA, { tier: "plus", provider: "discord", left: 1_000, renewsAt: new Date(Date.now() + 20 * DAY_MS).toISOString(), endsAt: null });
  await w.madeWith.refreshOwner(ANA);
  assert.deepEqual(await w.covered(ANA), [two, older, mid, newer, young].sort());
  assert.deepEqual(await w.madeWith.view(ANA, two), { shown: false, why: "plan", until: null, plan: { used: 5, of: 5 }, price: 0, storeUrl: STORE });
  assert.equal((await w.madeWith.view(ANA, old)).why, "shown");

  // Switched back on, then the plan renews: not filled again; it stays on.
  await w.madeWith.set(ANA, young, true);
  w.credits.plans.set(ANA, { tier: "plus", provider: "discord", left: 1_000, renewsAt: new Date(Date.now() + 50 * DAY_MS).toISOString(), endsAt: null });
  await w.madeWith.refreshOwner(ANA);
  assert.deepEqual(await w.covered(ANA), [two, older, mid, newer].sort());
  assert.equal((await w.madeWith.view(ANA, young)).why, "shown");
});

test("camelBot Plus ends: a bot it covered without paid days gets the line back; one with paid days keeps them and renews from credits; paid bots carry on", { timeout: 60_000 }, async () => {
  const w = await world();
  const mochi = await w.lookBot("b0000000000000011", BO, "mochi", G2, "Bakes.");
  const bun = await w.ownBot("b0000000000000012", BO, "bun", "Rises.");
  const roll = await w.ownBot("b0000000000000013", BO, "roll", "Rolls.");
  const loaf = await w.lookBot("b0000000000000015", BO, "loaf", G4, "Loaf.");
  const rye = await w.lookBot("b0000000000000016", BO, "rye", G5, "Rye.");
  const crumb = await w.lookBot("b0000000000000014", BO, "crumb", G3, "Crumbs.");
  w.credits.balance.set(BO, 100);
  // Switched off before the plan: paid for 30 days.
  await w.madeWith.set(BO, mochi, false);
  assert.equal(w.credits.balance.get(BO), 0);

  // The plan bought: a day on, a round reads the wallet again (no word from the purchase needed). mochi, paid for,
  // takes a place; then four more bots are switched off free, and crumb, the 6th, is paid for.
  const renewsAt = new Date(Date.now() + 20 * DAY_MS).toISOString();
  w.credits.plans.set(BO, { tier: "plus", provider: "discord", left: 1_000, renewsAt, endsAt: null });
  assert.equal((await w.madeWith.round()).owners, 0, "read when switched off: not again for a day");
  await w.db.query("update made_with_owners set checked_at = now() - interval '25 hours'");
  assert.equal((await w.madeWith.round()).owners, 1);
  assert.deepEqual(await w.covered(BO), [mochi]);
  for (const bot of [bun.id, roll.id, loaf, rye]) await w.madeWith.set(BO, bot, false);
  assert.deepEqual(await w.covered(BO), [mochi, bun.id, roll.id, loaf, rye].sort());
  w.credits.balance.set(BO, 100);
  await w.madeWith.set(BO, crumb, false);
  assert.equal(w.credits.balance.get(BO), 0);
  await w.run();
  assert.deepEqual([w.bio(G2), w.bio(G3), bun.app.description, roll.app.description], ["Bakes.", "Crumbs.", "Rises.", "Rolls."]);
  assert.deepEqual([(await w.madeWith.view(BO, bun.id)).why, (await w.madeWith.view(BO, crumb)).why], ["plan", "paid"]);
  const asked = w.credits.asked.length;

  // The plan ends (its renewal came and went). mochi still has paid days: it keeps them, without the plan's place.
  // The four switched off for free had none: the line comes back. crumb, paid for, carries on.
  w.credits.plans.delete(BO);
  await w.db.query("update made_with_owners set plan_through = now() - interval '1 minute', checked_at = now() - interval '1 hour' where owner = $1", [BO]);
  await w.madeWith.round();
  await w.run();
  assert.deepEqual(await w.covered(BO), []);
  assert.equal(w.credits.asked.length, asked, "nothing due yet");
  assert.deepEqual([w.bio(G2), w.bio(G3)], ["Bakes.", "Crumbs."]);
  assert.deepEqual(await Promise.all([mochi, bun.id, roll.id, loaf, rye, crumb].map(async bot => (await w.madeWith.view(BO, bot)).why)), ["paid", "shown", "shown", "shown", "shown", "paid"]);
  assert.equal(bun.app.description, `Rises.\n\n${MADE_WITH_LINE}`);
  assert.equal(roll.app.description, `Rolls.\n\n${MADE_WITH_LINE}`);
  // mochi's paid days end: renewed from credits, as any paid bot.
  w.credits.balance.set(BO, 100);
  await w.db.query("update made_with_off set paid_through = now() + interval '10 minutes' where bot = $1", [mochi]);
  assert.equal((await w.madeWith.round()).renewed, 1);
  assert.equal(w.credits.balance.get(BO), 0);

  // A plan's start Discord can't be told of at once (roll's token reset): marked, and sent once it's ready again.
  await w.release(roll.id);
  w.credits.plans.set(BO, { tier: "plus", provider: "discord", left: 1_000, renewsAt, endsAt: null });
  await w.db.query("update discord_apps set status = 'needs_token' where application_id = $1", [roll.app.id]);
  await w.madeWith.refreshOwner(BO);
  assert.ok((await w.covered(BO)).includes(roll.id));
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

test("the line's rule (LINE_OFF_SQL): off with the plan's place while the plan lasts, or off and paid for; the plan alone takes it off no bot", { timeout: 60_000 }, async () => {
  const w = await world();
  const bot = await w.lookBot("b0000000000000061", ANA, "rule", G1, "Rule.");
  const off = async () => (await w.db.query(`select ${LINE_OFF_SQL("$1::text", "$2::text")} as off`, [bot, ANA])).rows[0].off as boolean;
  const state = async (row: { off: boolean; plan: boolean; paid: "future" | "past" | null; place: boolean }) => {
    await w.db.query("delete from made_with_off");
    await w.db.query("insert into made_with_owners (owner, plan) values ($1, $2) on conflict (owner) do update set plan = excluded.plan", [ANA, row.plan]);
    await w.db.query(`insert into made_with_off (bot, off, paid_through, plan_at)
      values ($1, $2, case $3::text when 'future' then now() + interval '1 day' when 'past' then now() - interval '1 day' end, case when $4 then now() end)`,
      [bot, row.off, row.paid, row.place]);
    return off();
  };
  assert.equal(await state({ off: true, plan: true, paid: null, place: true }), true, "the plan's place");
  assert.equal(await state({ off: true, plan: false, paid: null, place: true }), false, "a place, the plan over");
  assert.equal(await state({ off: true, plan: false, paid: "future", place: true }), true, "a place, the plan over, paid days left");
  assert.equal(await state({ off: true, plan: false, paid: "future", place: false }), true, "paid for");
  assert.equal(await state({ off: true, plan: true, paid: "past", place: false }), false, "the plan, but no place and no paid days");
  assert.equal(await state({ off: false, plan: true, paid: "future", place: true }), false, "switched on");
  await w.db.query("delete from made_with_off");
  assert.equal(await off(), false, "the plan alone");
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
    // Its Settings say a payment is going through, at a period's price (asked again, it's the same spend).
    const paying = await w.madeWith.view(ANA, pebble);
    assert.deepEqual([paying.shown, paying.why, paying.price], [true, "paying", 100]);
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
  await w.release(mochi);
  const endsAt = new Date(Date.now() + 5 * DAY_MS).toISOString();
  w.credits.plans.set(BO, { tier: "plus", provider: "discord", left: 1_000, renewsAt: null, endsAt });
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

test("backfill finds a lost re-send, and a paid removal applies only while paid credits are on", { timeout: 60_000 }, async () => {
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
  assert.deepEqual(bot.madeWith, { shown: true, why: "shown", until: null, plan: null, price: 100, storeUrl: STORE });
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
  const fixed = MADE_WITH_FIXED;
  assert.ok(BUILDER_INSTRUCTIONS.includes(fixed) && readGuide("settings").includes(fixed));
  assert.equal(withMadeWithSwitch(BUILDER_INSTRUCTIONS, false, "builder"), BUILDER_INSTRUCTIONS);
  for (const text of [BUILDER_INSTRUCTIONS, readGuide("settings")]) {
    const on = withMadeWithSwitch(text, true, "builder");
    assert.ok(on.includes(MADE_WITH_SWITCH) && !on.includes(fixed));
  }
  assert.match(MADE_WITH_SWITCH, /call set_made_with.*madeWith.price.*card shows the charge/);
  assert.match(MADE_WITH_SWITCH, /100 credits every 30 days.*line comes back.*free on up to 5.*no confirm step/);
  const worker = withMadeWithSwitch(readGuide("settings", "worker"), true, "worker");
  assert.ok(worker.includes(MADE_WITH_WORKER_SWITCH));
  assert.doesNotMatch(worker, /set_made_with/);
  assert.match(MADE_WITH_WORKER_SWITCH, /"Show 'Made with camelAI'".*Settings.*100 credits every 30 days.*camelBot Plus makes it free on up to 5 of their bots/);
});

/** A plan as the fake wallet gives one: renewing in 20 days. */
const PLAN = (): NonNullable<Wallet["plan"]> => ({ tier: "plus", provider: "discord", left: 1_000, renewsAt: new Date(Date.now() + 20 * DAY_MS).toISOString(), endsAt: null });
/** Until `done()` says so, a turn of the event loop at a time. */
const until = async (done: () => boolean) => { while (!done()) await new Promise(resolve => setImmediate(resolve)); };

test("a plan's end found by a renewal charges the bot once, for 30 days; two rounds at once pay a due bot once", { timeout: 60_000 }, async () => {
  const w = await world();
  const bots = [
    await w.lookBot("b0000000000000091", ANA, "one", G1, "1."),
    await w.lookBot("b0000000000000092", ANA, "two", G2, "2."),
    await w.lookBot("b0000000000000093", ANA, "three", G3, "3."),
    await w.lookBot("b0000000000000094", ANA, "four", G4, "4."),
    await w.lookBot("b0000000000000095", ANA, "five", G5, "5."),
    await w.lookBot("b0000000000000096", ANA, "six", G6, "6."),
  ] as const;
  w.credits.plans.set(ANA, PLAN());
  w.credits.balance.set(ANA, 500);
  for (const bot of bots) await w.madeWith.set(ANA, bot, false);
  assert.equal(w.credits.balance.get(ANA), 400, "the 6th paid for, the plan's 5 free");
  const asked = w.credits.asked.length;
  // The 6th's period ends in 10 minutes, and the plan has ended, unread: the round's renewal is what finds it.
  const end = new Date(Date.now() + 10 * 60_000);
  end.setUTCMilliseconds(0);
  await w.db.query("update made_with_off set paid_through = $2 where bot = $1", [bots[5], end]);
  w.credits.plans.delete(ANA);
  await w.db.query("update made_with_owners set checked_at = now() where owner = $1", [ANA]);
  await w.madeWith.round();
  assert.deepEqual(w.credits.asked.slice(asked).map(entry => entry.key), [`made-with:${bots[5]}:${end.toISOString()}`]);
  assert.equal(w.credits.balance.get(ANA), 300);
  const through = (await w.db.query("select paid_through from made_with_off where bot = $1", [bots[5]])).rows[0].paid_through as Date;
  assert.equal(through.getTime(), end.getTime() + 30 * DAY_MS);
  // The plan's 5 had no paid days: back on, nothing charged.
  assert.deepEqual(await w.covered(ANA), []);
  assert.deepEqual(await Promise.all(bots.slice(0, 5).map(async bot => (await w.madeWith.view(ANA, bot)).why)), ["shown", "shown", "shown", "shown", "shown"]);

  // Due again; two rounds at once (a stale list): paid once.
  const soon = new Date(Date.now() + 5 * 60_000);
  soon.setUTCMilliseconds(0);
  await w.db.query("update made_with_off set paid_through = $2 where bot = $1", [bots[5], soon]);
  await Promise.all([w.madeWith.round(), w.madeWith.round()]);
  assert.equal(w.credits.balance.get(ANA), 200);
  assert.deepEqual([...new Set(w.credits.asked.slice(asked + 1).map(entry => entry.key))], [`made-with:${bots[5]}:${soon.toISOString()}`]);
  assert.equal(((await w.db.query("select paid_through from made_with_off where bot = $1", [bots[5]])).rows[0].paid_through as Date).getTime(), soon.getTime() + 30 * DAY_MS);
});

test("a click that meets the plan's end takes no place after it; a wallet answer older than one kept counts for nothing", { timeout: 60_000 }, async () => {
  const w = await world();
  const kit = await w.lookBot("b0000000000000071", ANA, "kit", G1, "Kit.");
  const other = await w.lookBot("b0000000000000072", ANA, "other", G2, "Other.");
  w.credits.plans.set(ANA, PLAN());
  await w.madeWith.refreshOwner(ANA);
  // The click reads the wallet (the plan), and before it takes a place, the plan's end is kept: the transaction that
  // would take it waits until then (a db whose second transaction runs the end first).
  let transactions = 0;
  const gated = new Proxy(w.db, {
    get(target, prop) {
      if (prop === "connect") {
        return async () => {
          if (++transactions === 2) {
            w.credits.plans.delete(ANA);
            await w.madeWith.refreshOwner(ANA);
          }
          return target.connect();
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const clicker = new MadeWithOff({ db: gated, paidCredits: w.credits, apps: w.apps });
  await assert.rejects(clicker.set(ANA, kit, false), (error: unknown) => error instanceof MadeWithCreditsShort);
  assert.equal(transactions >= 2, true);
  assert.deepEqual(await w.covered(ANA), []);
  assert.equal((await w.madeWith.view(ANA, kit)).why, "shown");

  // A read that started before the kept one, answering "plan" late: let go, nothing covered.
  w.credits.plans.set(ANA, PLAN());
  await w.db.query("update made_with_owners set plan = false, checked_at = now() + interval '1 minute' where owner = $1", [ANA]);
  await w.madeWith.refreshOwner(ANA);
  assert.equal((await w.db.query("select plan from made_with_owners where owner = $1", [ANA])).rows[0].plan, false);
  await w.madeWith.set(ANA, other, true);
  assert.deepEqual(await w.covered(ANA), []);
});

test("Plus bought and refunded at once: whichever answer is newer is kept, and nothing is charged or marked short", { timeout: 60_000 }, async () => {
  const w = await world();
  const a = await w.lookBot("b0000000000000081", BO, "a", G1, "A.");
  const b = await w.lookBot("b0000000000000082", BO, "b", G2, "B.");
  for (const bot of [a, b]) await w.release(bot);
  const answer = (plan: Wallet["plan"]) => ({ credits: 0, plan });
  const short = async () => (await w.db.query("select count(*)::int as n from made_with_off where short_at is not null")).rows[0].n as number;

  // The "plan" read starts first and answers last: the "ended" one, started later, is kept.
  let calls = 0;
  let late!: () => void;
  const held = new Promise<void>(resolve => { late = resolve; });
  w.credits.onWallet = () => ++calls === 1 ? held.then(() => answer(PLAN())) : Promise.resolve(answer(null));
  const first = w.madeWith.refreshOwner(BO);
  await until(() => calls === 1);
  await w.madeWith.refreshOwner(BO);
  late();
  await first;
  assert.equal((await w.db.query("select plan from made_with_owners where owner = $1", [BO])).rows[0].plan, false);
  assert.deepEqual(await w.covered(BO), []);

  // The other way round: "plan" kept first (its places filled), then "ended": the places are let go with no charge.
  calls = 0;
  let release!: () => void;
  const ending = new Promise<void>(resolve => { release = resolve; });
  w.credits.onWallet = () => ++calls === 1 ? Promise.resolve(answer(PLAN())) : ending.then(() => answer(null));
  const started = w.madeWith.refreshOwner(BO);
  await until(() => calls === 1);
  const ended = (async () => { await until(() => calls === 2); release(); })();
  await Promise.all([started, ended, w.madeWith.refreshOwner(BO)]);
  w.credits.onWallet = undefined;
  assert.equal((await w.db.query("select plan from made_with_owners where owner = $1", [BO])).rows[0].plan, false);
  assert.deepEqual(await w.covered(BO), []);
  assert.deepEqual([w.credits.asked.length, await short()], [0, 0]);
  assert.deepEqual([(await w.madeWith.view(BO, a)).why, (await w.madeWith.view(BO, b)).why], ["shown", "shown"]);
  await w.madeWith.round();
  assert.deepEqual([w.credits.asked.length, await short()], [0, 0]);
});

test("a place the plan no longer backs: a renewal lets it go (no paid days: back on, free); every switch that isn't a place clears it", { timeout: 60_000 }, async () => {
  const w = await world();
  const [s1, s2, s3, s4] = [
    await w.lookBot("b00000000000000a1", ANA, "s1", G1, "S1."),
    await w.lookBot("b00000000000000a2", ANA, "s2", G2, "S2."),
    await w.lookBot("b00000000000000a3", ANA, "s3", G3, "S3."),
    await w.lookBot("b00000000000000a4", ANA, "s4", G4, "S4."),
  ] as const;
  await w.madeWith.refreshOwner(ANA);
  // Places left behind without the plan: s1 with no paid days, s2 and s3 with some ending soon; s4 switched on, with paid days.
  await w.db.query(`insert into made_with_off (bot, off, plan_at, paid_through) values
    ($1, true, now(), null), ($2, true, now(), now() + interval '5 minutes'), ($3, true, now(), now() + interval '10 minutes'), ($4, false, now(), now() + interval '9 days')`, [s1, s2, s3, s4]);
  w.credits.balance.set(ANA, 100);
  const round = await w.madeWith.round();
  assert.deepEqual([round.renewed, round.short], [1, 1]);
  assert.equal(w.credits.balance.get(ANA), 0);
  assert.deepEqual(w.credits.asked.map(entry => entry.key.split(":")[1]), [s2, s3]);
  assert.deepEqual(await Promise.all([s1, s2, s3].map(async bot => (await w.madeWith.view(ANA, bot)).why)), ["shown", "paid", "short"]);
  // Switched off again within its paid days: off, and not one of the plan's.
  await w.madeWith.set(ANA, s4, false);
  assert.equal((await w.madeWith.view(ANA, s4)).why, "paid");
  assert.equal((await w.db.query("select count(*)::int as n from made_with_off where plan_at is not null")).rows[0].n, 0);
  await w.run();
  assert.deepEqual([w.bio(G1), w.bio(G2), w.bio(G3), w.bio(G4)], [aboutMeForDiscord("S1.", "camelApp"), "S2.", aboutMeForDiscord("S3.", "camelApp"), "S4."]);
});

test("a click that finds the plan starting sends every bot the start changed, even when the click itself is short", { timeout: 60_000 }, async () => {
  const w = await world();
  const roll = await w.ownBot("b00000000000000b1", BO, "roll", "Rolls.");
  const k1 = await w.lookBot("b00000000000000b2", BO, "k1", G1, "K1.");
  const k2 = await w.lookBot("b00000000000000b3", BO, "k2", G2, "K2.");
  const k3 = await w.lookBot("b00000000000000b5", BO, "k3", G4, "K3.");
  const k4 = await w.lookBot("b00000000000000b6", BO, "k4", G5, "K4.");
  const crumb = await w.lookBot("b00000000000000b4", BO, "crumb", G3, "Crumbs.");
  for (const bot of [roll.id, k1, k2, k3, k4]) await w.release(bot);
  // crumb's last click got no answer a moment ago (nothing taken): its spend is under way, so it gets no place.
  const quiet = console.error;
  console.error = () => {};
  try {
    w.credits.failNext = { posted: false };
    await assert.rejects(w.madeWith.set(BO, crumb, false), /didn't answer/);
  } finally { console.error = quiet; }
  w.credits.plans.set(BO, PLAN());
  // The plan unread until the click: its start takes the 5 live bots, and crumb's spend, asked again, is short.
  await assert.rejects(w.madeWith.set(BO, crumb, false), (error: unknown) => error instanceof MadeWithCreditsShort && error.message.startsWith("camelBot Plus covers 5 bots, and all 5 are in use."));
  assert.deepEqual(await w.covered(BO), [roll.id, k1, k2, k3, k4].sort());
  assert.equal(roll.app.description, "Rolls.");
  await w.run();
  assert.deepEqual([G1, G2, G4, G5, G3].map(w.bio), ["K1.", "K2.", "K3.", "K4.", aboutMeForDiscord("Crumbs.", "camelApp")]);
});

test("a plan's start that failed to fill its places is found again at the next read", { timeout: 60_000 }, async () => {
  const w = await world();
  const a = await w.lookBot("b00000000000000c1", ANA, "a", G1, "A.");
  await w.release(a);
  await w.db.query(`create function no_places() returns trigger language plpgsql as $$ begin raise exception 'no places today'; end $$`);
  await w.db.query("create trigger no_places before insert or update on made_with_off for each row when (new.plan_at is not null) execute function no_places()");
  w.credits.plans.set(ANA, PLAN());
  await assert.rejects(w.madeWith.refreshOwner(ANA), /no places today/);
  assert.notEqual((await w.db.query("select plan from made_with_owners where owner = $1", [ANA])).rows[0]?.plan, true, "the plan isn't kept without its places");
  await w.db.query("drop trigger no_places on made_with_off");
  await w.madeWith.refreshOwner(ANA);
  assert.deepEqual(await w.covered(ANA), [a]);
});

test("a bot whose spend is under way gets no place in the plan: its spend goes on with its key", { timeout: 60_000 }, async () => {
  const w = await world();
  const x = await w.lookBot("b00000000000000d1", ANA, "x", G1, "X.");
  const y = await w.lookBot("b00000000000000d2", ANA, "y", G2, "Y.");
  for (const bot of [x, y]) await w.release(bot);
  w.credits.balance.set(ANA, 100);
  const quiet = console.error;
  console.error = () => {};
  try {
    w.credits.failNext = { posted: true };
    await assert.rejects(w.madeWith.set(ANA, x, false), /didn't answer/);
  } finally { console.error = quiet; }
  assert.equal(w.credits.balance.get(ANA), 0);
  w.credits.plans.set(ANA, PLAN());
  await w.madeWith.refreshOwner(ANA);
  assert.deepEqual(await w.covered(ANA), [y]);
  // Clicked again: the same key, nothing more taken, paid for, and still not one of the plan's.
  await w.madeWith.set(ANA, x, false);
  assert.equal(w.credits.balance.get(ANA), 0);
  assert.equal(new Set(w.credits.asked.map(entry => entry.key)).size, 1);
  assert.equal((await w.madeWith.view(ANA, x)).why, "paid");
  assert.deepEqual(await w.covered(ANA), [y]);
});

test("a click that is the first to find Plus started gets its bot the first place, free, though its page showed 100", { timeout: 60_000 }, async () => {
  const w = await world();
  // Four paid bots and the bot in the most servers would fill all five places before the clicked bot.
  const [p1, p2, p3, p4, wide, click] = [
    await w.lookBot("b00000000000000e1", BO, "p1", G1, "P1."),
    await w.lookBot("b00000000000000e2", BO, "p2", G2, "P2."),
    await w.lookBot("b00000000000000e5", BO, "p3", G5, "P3."),
    await w.lookBot("b00000000000000e6", BO, "p4", G6, "P4."),
    await w.lookBot("b00000000000000e3", BO, "wide", G3, "Wide."),
    await w.lookBot("b00000000000000e4", BO, "click", G4, "Click."),
  ] as const;
  for (const bot of [p1, p2, p3, p4, wide, click]) await w.release(bot);
  for (const guild of [G1, G2, G5]) await w.directory.bind(wide, guild, ["200000000000000001"]);
  w.credits.balance.set(BO, 500);
  for (const bot of [p1, p2, p3, p4]) await w.madeWith.set(BO, bot, false, 100);
  const asked = w.credits.asked.length;
  w.credits.plans.set(BO, PLAN());
  await w.madeWith.set(BO, click, false, 100);
  assert.equal(w.credits.asked.length, asked, "nothing charged");
  assert.deepEqual(await w.covered(BO), [p1, p2, p3, p4, click].sort());
  assert.equal((await w.madeWith.view(BO, wide)).why, "shown");
});

test("the price the page showed: another price now charges nothing and says the new one (409 price_changed); none sent, the price now", { timeout: 60_000 }, async () => {
  const w = await world();
  const [a, b, c, d, e, f, g] = [
    await w.lookBot("b00000000000000f1", ANA, "a", G1, "A."),
    await w.lookBot("b00000000000000f2", ANA, "b", G2, "B."),
    await w.lookBot("b00000000000000f3", ANA, "c", G3, "C."),
    await w.lookBot("b00000000000000f4", ANA, "d", G4, "D."),
    await w.lookBot("b00000000000000f5", ANA, "e", G5, "E."),
    await w.lookBot("b00000000000000f6", ANA, "f", G6, "F."),
    await w.lookBot("b00000000000000f7", ANA, "g", G7, "G."),
  ] as const;
  const changedTo = (price: 0 | 100, words: string) => (error: unknown) => error instanceof MadeWithPriceChanged && error.price === price && error.message === words;
  const NOW_FREE = "This changed since the page loaded. It's free now with camelBot Plus.";
  const NOW_100 = "This changed since the page loaded. It now costs 100 credits every 30 days. Turn it off again to pay.";
  w.credits.balance.set(ANA, 500);
  w.credits.plans.set(ANA, PLAN());
  // A page from before Plus showed 100, but a place is free: nothing taken, nothing charged, the words say it's free.
  await w.madeWith.refreshOwner(ANA);
  await assert.rejects(w.madeWith.set(ANA, a, false, 100), changedTo(0, NOW_FREE));
  assert.deepEqual([await w.covered(ANA), w.credits.balance.get(ANA)], [[], 500]);
  await w.madeWith.set(ANA, a, false, 0);
  // Another tab took the last place since this page showed "free": 100 now, nothing charged.
  for (const bot of [b, c, d, e]) await w.madeWith.set(ANA, bot, false, 0);
  await assert.rejects(w.madeWith.set(ANA, f, false, 0), changedTo(100, NOW_100));
  assert.deepEqual([(await w.madeWith.view(ANA, f)).why, w.credits.balance.get(ANA)], ["shown", 500]);
  await w.madeWith.set(ANA, f, false, 100);
  assert.equal(w.credits.balance.get(ANA), 400);
  // Paid days left, and the page showed 100: free now, for the days already paid.
  await w.madeWith.set(ANA, f, true);
  await assert.rejects(w.madeWith.set(ANA, f, false, 100), changedTo(0, "This changed since the page loaded. It's free now, for the days already paid."));
  // Plus ended since the page showed "free, 4 of 5": 100 now, nothing charged; g stays as it was.
  await w.madeWith.set(ANA, c, true);
  w.credits.plans.delete(ANA);
  await w.madeWith.refreshOwner(ANA);
  await assert.rejects(w.madeWith.set(ANA, g, false, 0), changedTo(100, NOW_100));
  assert.deepEqual([(await w.madeWith.view(ANA, g)).why, w.credits.balance.get(ANA)], ["shown", 400]);
  // Already off as asked: nothing to do, whatever the page showed.
  await w.madeWith.set(ANA, f, false);
  await w.madeWith.set(ANA, f, false, 0);
  assert.equal(w.credits.balance.get(ANA), 400);
  // No price sent: the price now (the old way).
  await w.madeWith.set(ANA, g, false);
  assert.deepEqual([(await w.madeWith.view(ANA, g)).why, w.credits.balance.get(ANA)], ["paid", 300]);

  // The API: 409 price_changed with the words.
  const bots = new Bots({ db: w.db, admin: { directory: w.directory }, rest: new DiscordRest({ token: "bot-token", baseUrl: w.discord.url }), madeWith: w.madeWith } as unknown as BotsDeps);
  await assert.rejects(bots.setMadeWith(ANA, c, false, 0), (error: unknown) => error instanceof ApiError && error.status === 409 && error.code === "price_changed" && error.message === NOW_100);
  assert.equal(w.credits.balance.get(ANA), 300);
});

test("a spend whose answer was lost long ago doesn't keep its bot out of the plan: it takes a free place and keeps the key", { timeout: 60_000 }, async () => {
  const w = await world();
  const x = await w.lookBot("b0000000000000101", ANA, "x", G1, "X.");
  w.credits.balance.set(ANA, 100);
  const quiet = console.error;
  console.error = () => {};
  try {
    w.credits.failNext = { posted: false };
    await assert.rejects(w.madeWith.set(ANA, x, false), /didn't answer/);
  } finally { console.error = quiet; }
  const { rows: [{ start }] } = await w.db.query("update made_with_off set renewing_from = renewing_from - interval '1 hour' where bot = $1 returning renewing_from as start", [x]);
  w.credits.plans.set(ANA, PLAN());
  await w.madeWith.set(ANA, x, false, 0);
  assert.deepEqual(await w.covered(ANA), [x]);
  assert.equal(w.credits.balance.get(ANA), 100, "nothing charged");
  assert.equal(((await w.db.query("select renewing_from from made_with_off where bot = $1", [x])).rows[0].renewing_from as Date).getTime(), (start as Date).getTime(), "its key kept");
  // The plan ends; switched off again, the charge asks with the kept key.
  w.credits.plans.delete(ANA);
  await w.madeWith.refreshOwner(ANA);
  await w.madeWith.set(ANA, x, false, 100);
  assert.equal(w.credits.asked.at(-1)!.key, `made-with:${x}:${(start as Date).toISOString()}`);
  assert.equal((await w.madeWith.view(ANA, x)).why, "paid");
  assert.equal(w.credits.balance.get(ANA), 0);
});

test("a renewal refused while a click pays for the bot keeps the period the click paid for", { timeout: 60_000 }, async () => {
  const w = await world();
  const x = await w.lookBot("b0000000000000111", ANA, "x", G1, "X.");
  w.credits.balance.set(ANA, 100);
  await w.madeWith.set(ANA, x, false);
  // Its period ended a minute ago and the round is late; with no credits, the renewal is refused, and before it
  // answers the person buys credits and clicks off again: that click pays.
  await w.db.query("update made_with_off set paid_through = now() - interval '1 minute' where bot = $1", [x]);
  w.credits.onShort = async () => {
    w.credits.balance.set(ANA, 100);
    await w.madeWith.set(ANA, x, false);
  };
  const round = await w.madeWith.round();
  assert.deepEqual([round.renewed, round.short], [0, 0]);
  assert.equal(w.credits.balance.get(ANA), 0);
  const view = await w.madeWith.view(ANA, x);
  assert.equal(view.why, "paid");
  assert.ok(Date.parse(view.until!) > Date.now() + 29 * DAY_MS, view.until!);
});

test("a bot's price in its Settings is what switching it off then charges, in every state, and sending it back never gets a 409", { timeout: 60_000 }, async () => {
  const w = await world();
  /** Its view's price, then off with that price as `expect`: what was taken must be that price. */
  const offAtShownPrice = async (owner: string, bot: string) => {
    const view = await w.madeWith.view(owner, bot);
    const before = w.credits.balance.get(owner) ?? 0;
    await w.madeWith.set(owner, bot, false, view.price);
    assert.equal(before - (w.credits.balance.get(owner) ?? 0), view.price, `${bot}: ${view.why}`);
    return view;
  };
  const quiet = console.error;
  console.error = () => {};
  const lostAnswer = async (owner: string, bot: string) => {
    w.credits.failNext = { posted: false };
    await assert.rejects(w.madeWith.set(owner, bot, false), /didn't answer/);
  };
  try {
    // Without the plan: nothing paid (100); paid days left (0); back on after a short renewal (100); off already (0).
    const [a1, a2, a3] = [
      await w.lookBot("b0000000000000121", ANA, "a1", G1, "A1."),
      await w.lookBot("b0000000000000122", ANA, "a2", G2, "A2."),
      await w.lookBot("b0000000000000123", ANA, "a3", G3, "A3."),
    ] as const;
    w.credits.balance.set(ANA, 1_000);
    assert.equal((await offAtShownPrice(ANA, a1)).price, 100);
    assert.equal((await offAtShownPrice(ANA, a1)).price, 0, "off already");
    await w.madeWith.set(ANA, a2, false);
    await w.madeWith.set(ANA, a2, true);
    assert.equal((await offAtShownPrice(ANA, a2)).price, 0, "paid days left");
    await w.madeWith.set(ANA, a3, false);
    await w.db.query("update made_with_off set paid_through = now() + interval '5 minutes' where bot = $1", [a3]);
    w.credits.balance.set(ANA, 0);
    assert.equal((await w.madeWith.round()).short, 1);
    w.credits.balance.set(ANA, 1_000);
    const short = await offAtShownPrice(ANA, a3);
    assert.deepEqual([short.why, short.price], ["short", 100]);

    // With the plan: a payment going through (100, and it says so), a free place (0), one whose payment's answer was
    // lost long ago (0), a place held (0), all places in use (100), all in use but paid days left (0).
    const [c1, c2, c3, c4, c5, c6, c7, c8] = [
      await w.lookBot("b0000000000000131", BO, "c1", G1, "C1."),
      await w.lookBot("b0000000000000132", BO, "c2", G2, "C2."),
      await w.lookBot("b0000000000000133", BO, "c3", G3, "C3."),
      await w.lookBot("b0000000000000134", BO, "c4", G4, "C4."),
      await w.lookBot("b0000000000000135", BO, "c5", G5, "C5."),
      await w.lookBot("b0000000000000136", BO, "c6", G6, "C6."),
      await w.lookBot("b0000000000000137", BO, "c7", G7, "C7."),
      await w.lookBot("b0000000000000138", BO, "c8", G8, "C8."),
    ] as const;
    w.credits.balance.set(BO, 1_000);
    await w.madeWith.set(BO, c8, false);
    await w.madeWith.set(BO, c8, true);
    await lostAnswer(BO, c1);
    await lostAnswer(BO, c3);
    await w.db.query("update made_with_off set renewing_from = renewing_from - interval '1 hour' where bot = $1", [c3]);
    w.credits.plans.set(BO, PLAN());
    await w.madeWith.refreshOwner(BO);
    const paying = await offAtShownPrice(BO, c1);
    assert.deepEqual([paying.why, paying.price, paying.plan], ["paying", 100, { used: 0, of: 5 }]);
    assert.equal((await offAtShownPrice(BO, c2)).price, 0, "a free place");
    assert.equal((await offAtShownPrice(BO, c3)).price, 0, "an old lost answer takes a free place");
    for (const bot of [c4, c5]) assert.equal((await offAtShownPrice(BO, bot)).price, 0);
    assert.equal((await offAtShownPrice(BO, c6)).price, 0, "the last free place");
    assert.deepEqual(await w.covered(BO), [c2, c3, c4, c5, c6]);
    assert.equal((await offAtShownPrice(BO, c2)).price, 0, "a place held");
    const full = await offAtShownPrice(BO, c7);
    assert.deepEqual([full.why, full.price, full.plan], ["shown", 100, { used: 5, of: 5 }]);
    assert.equal((await offAtShownPrice(BO, c8)).price, 0, "all in use, paid days left");
  } finally { console.error = quiet; }
});


test("views reads one wallet for many bots, shares the plan count, and falls back when the wallet fails", async () => {
  const w = await world();
  const one = await w.lookBot("b00000000000000a1", ANA, "one", G1, "One.");
  const two = await w.lookBot("b00000000000000a2", ANA, "two", G2, "Two.");
  let reads = 0;
  w.credits.onWallet = async () => { reads++; return { credits: 0, plan: PLAN() }; };
  const views = await w.madeWith.views(ANA, [one, two]);
  assert.equal(reads, 1);
  assert.equal(views.size, 2);
  for (const view of views.values()) assert.deepEqual(view, { shown: true, why: "shown", until: null, price: 0, plan: { used: 0, of: 5 }, storeUrl: STORE });
  w.credits.onWallet = async () => { reads++; throw new Error("wallet offline"); };
  assert.deepEqual(await w.madeWith.views(ANA, [one, two]), views);
  assert.equal(reads, 2);
  assert.deepEqual(await w.madeWith.view(ANA, one), views.get(one));
  assert.equal(reads, 3);
  assert.equal((await w.madeWith.views(ANA, [])).size, 0);
  assert.equal(reads, 3);
});

test("Plus to Pro fills all eligible bots, then Plus keeps the five longest off and preserves paid time", async () => {
  const w = await world();
  const bots = [];
  for (const [i, guild] of [G1, G2, G3, G4, G5, G6, G7].entries()) {
    const bot = await w.lookBot(`b00000000000000a${i}`, ANA, `bot${i}`, guild, "A bot.");
    await w.release(bot);
    bots.push(bot);
  }
  w.credits.plans.set(ANA, PLAN());
  await w.madeWith.refreshOwner(ANA);
  assert.equal((await w.covered(ANA)).length, 5);
  w.credits.plans.set(ANA, { ...PLAN(), tier: "pro", left: 2200 });
  await w.madeWith.refreshOwner(ANA);
  assert.deepEqual(await w.covered(ANA), bots);
  for (const bot of bots) {
    const view = await w.madeWith.view(ANA, bot);
    assert.deepEqual([view.shown, view.price, view.plan], [false, 0, { used: 7, of: null }]);
  }
  await w.madeWith.set(ANA, bots[6], true);
  assert.equal((await w.madeWith.view(ANA, bots[6])).price, 0);
  await w.madeWith.set(ANA, bots[6], false, 0);
  // Four have been off longer. The fifth place goes to the first bot ID among the three tied for it.
  await w.db.query(`update made_with_off set off_at = case when bot = any($2) then now() - interval '1 day' else now() end
    where bot = any($1)`, [bots, bots.slice(0, 4)]);
  await w.db.query("update made_with_off set paid_through = now() + interval '7 days' where bot = $1", [bots[6]]);
  w.credits.plans.set(ANA, PLAN());
  await w.madeWith.refreshOwner(ANA);
  assert.deepEqual(await w.covered(ANA), bots.slice(0, 5));
  assert.equal((await w.madeWith.view(ANA, bots[5])).shown, true);
  assert.equal((await w.madeWith.view(ANA, bots[6])).why, "paid");
  assert.equal(w.credits.asked.length, 0);
});
