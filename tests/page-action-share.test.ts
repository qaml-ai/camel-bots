// A page call's own Discord actions take room in the bot's action window (SendLimiter, 200 per 10 s) only while the
// window, the bot's own events' actions included, holds fewer than half (PAGE_LOOKUP_SHARE: 100), as a page's member
// lookups do (src/app/dispatcher.ts `pageShare`, src/discord/host.ts `share`), and each viewer only a third of that
// (PAGE_VIEWER_SLICE: 33), lookups and calls together. So members looping a page read or a button can't make the bot's
// own posts be told "slow down", and no one of them fills the share for the rest. A call that fails for its share is
// the page's busy answer (page_calls_queued: 429; tests/page-auth.test.ts has the route's side), not the bot failing:
// no event row. Only the share's own refusal is: a handler's own bug stays its bug (`pageBusy`). On a node over
// Postgres, v8-exec and SQLite, with Discord faked at its REST boundary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { pageEvent, type PageViewer } from "../src/app/page-calls.ts";
import { HostError, PAGE_BUSY, PAGE_LOOKUP_SHARE, PAGE_VIEWER_SLICE, SendLimiter } from "../src/discord/index.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { EventOutcome, MessageEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
/** Members with the page open, each a viewer of their own; the first also posts the bot's own events' messages. */
const VIEWERS = ["300000000000000001", "300000000000000002", "300000000000000003", "300000000000000004", "300000000000000005"];
const [ANA, BEA, CAL, DEE, EVE] = VIEWERS as [string, string, string, string, string];
/** Two bots, each alone in its server (no webhook personas), so each has a window of its own: one looped by reads, one by presses. */
const PEEKS = { bot: "peeks", guild: "100000000000000001", channel: "200000000000000001" };
const POKES = { bot: "pokes", guild: "100000000000000002", channel: "200000000000000002" };
type Target = typeof PEEKS;
/** Discord reads a page call makes (each reads its viewer's member): a viewer's slice (33) runs out in their second call. */
const READS = 30;

// What a member's page reads and presses do: Discord reads, none caught. `caught` catches the share's refusal, then
// fails for a bug of its own; `forged` throws the refusal's words without anything refused. Its own event reads as many
// times as its message says, less one, then replies: as many actions as the message says.
const BOT = `
  const look = async (ctx, guild, user, times) => { for (let i = 0; i < times; i++) await ctx.discord.fetchMember(guild, user); };
  export const ui = {
    data: {
      peek: { access: "member", async run(_args, ctx, call) { await look(ctx, call.guild.id, call.user.id, ${READS}); return "seen"; } },
      caught: { access: "member", async run(_args, ctx, call) {
        try { await look(ctx, call.guild.id, call.user.id, 1); } catch (error) { console.log("caught: " + error.message); }
        throw new Error("a bug of its own");
      } },
      forged: { access: "member", async run() { throw new Error(${JSON.stringify(PAGE_BUSY)}); } },
    },
    methods: { poke: { access: "member", async run(_args, ctx, call) { await look(ctx, call.guild.id, call.user.id, ${READS}); return { done: "Poked" }; } } },
  };
  export default {
    async message(event, ctx) {
      await look(ctx, event.guild, event.user.id, Number(event.message.content) - 1);
      await ctx.reply("pong");
    },
  };
`;

/** A node with both bots released, its window 200 actions but 10 minutes long: nothing in it ages out while a test runs. */
async function setup() {
  const rest = await new FakeRest().start();
  const memberPath = /^\/guilds\/(\d+)\/members\/(\d+)$/;
  rest.handler = req => {
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    const found = req.method === "GET" ? memberPath.exec(req.path) : null;
    if (found && VIEWERS.includes(found[2]!)) return { body: { user: { id: found[2], username: "member", global_name: "Member" }, nick: null, roles: [] } };
    return undefined;
  };
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 2 });
  const node: BotsNode = await createNode({
    node: "node-a", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false },
  });
  after(async () => { await node.crash().catch(() => {}); v8.close(); await rest.stop(); });
  const limiter = new SendLimiter({ windowMs: 600_000 });
  (node.dispatcher as unknown as { options: { discord: { limiter: SendLimiter } } }).options.discord.limiter = limiter;
  const share = Math.floor(limiter.limit * PAGE_LOOKUP_SHARE), slice = Math.floor(share * PAGE_VIEWER_SLICE);
  assert.deepEqual([share, slice], [100, 33]);
  const { script, manifest } = await bundleBot({ "bot.ts": BOT }, "bot.ts", { pool: v8 });
  for (const { bot, guild, channel } of [PEEKS, POKES]) {
    await node.directory.upsertBot({ id: bot, name: bot, description: "A dashboard that reads members" });
    await node.directory.bind(bot, guild, [channel]);
    await node.release(bot, (await node.versions.create(bot, script, manifest)).version);
  }
  const member = (guild: string, user: string): PageViewer => ({ user: { id: user, name: "member" }, rights: "member", guild: { id: guild, name: "Cafe" }, surface: "web", preview: false });
  /** Discord's member reads in the bot's server: all of them, or one person's. */
  const reads = (guild: string, user?: string) => rest.requests.filter(req => {
    const found = req.method === "GET" ? memberPath.exec(req.path) : null;
    return !!found && found[1] === guild && (user === undefined || found[2] === user);
  }).length;
  let calls = 0;
  /** One page call from `user`, as a page (looped by hand or by a script) makes it; `id`: its call id, new by default. */
  const call = async (target: Target, user: string, op: "data" | "method", name: string, id = `${target.bot}-call-${++calls}`): Promise<EventOutcome> => {
    const done = await node.dispatcher.dispatch(pageEvent({ bot: target.bot, op, name, args: {}, callId: id }, member(target.guild, user)));
    assert.equal(done.ran, true, JSON.stringify(done));
    return (done as { outcome: EventOutcome }).outcome;
  };
  /** A page lookup of a name, by `user`'s page (Dispatcher.pageMember, as names, mentions and picks are). */
  const lookup = (target: Target, user: string) => node.dispatcher.pageMember(pageEvent({ bot: target.bot, op: "data", name: "peek", args: {}, callId: `${target.bot}-lookup-${++calls}` }, member(target.guild, user)), manifest, ANA);
  /** Its rows in bot_events for page calls, in order: [name, ok]. */
  const rows = async (target: Target) => (await node.db.query("select name, ok from bot_events where bot = $1 and kind = 'page' order by id", [target.bot])).rows.map(row => [row.name, row.ok]);
  return { node, rest, limiter, share, slice, reads, call, lookup, rows };
}

const ok = (outcome: EventOutcome) => outcome.ok;
/**
 * The busy answer: its share's refusal, uncaught, and no fault of the platform's. It may ask again once what refused has
 * room: here, with a 10-minute window, the most, 10 s (the host's own wait is checked in tests/page-discord-scope.test.ts).
 */
const isBusy = (outcome: EventOutcome) => !outcome.ok && outcome.reason === "page_calls_queued" && outcome.platform === undefined
  && outcome.error!.startsWith(`Error: ${PAGE_BUSY}`) && outcome.retryAfterMs === 10_000;

test("members looping a page read, or a button: each viewer at most a third of pages' share, all of them at most half of the bot's window; past either the call is busy, and the bot's own events keep the other half", { skip, timeout: 180_000 }, async t => {
  const { node, rest, limiter, share, slice, reads, call, lookup, rows } = await setup();
  // Every console line while the pages are looped: the share's refusals are `limit_hit` lines, under their own name.
  const lines: string[] = [];
  const spy = t.mock.method(console, "log", (...said: unknown[]) => { lines.push(said.map(String).join(" ")); });
  /** Three calls in a row from one viewer. */
  const loop = async (target: Target, user: string, op: "data" | "method", name: string) => {
    const outcomes: EventOutcome[] = [];
    for (let i = 1; i <= 3; i++) outcomes.push(await call(target, user, op, name, `${target.bot}-${user}-${i}`));
    return outcomes;
  };
  const refused = (error: unknown) => error instanceof HostError && error.message === PAGE_BUSY;

  // Reads. Ana's first read works; her second runs out of her slice partway (3 more reads), her third at its first.
  const ana = await loop(PEEKS, ANA, "data", "peek");
  assert.deepEqual([ana.map(ok), ana.slice(1).every(isBusy), reads(PEEKS.guild, ANA)], [[true, false, false], true, slice]);
  // Her page's name lookups share her slice: refused too. Bea's lookup still has room, in her own slice.
  await assert.rejects(lookup(PEEKS, ANA), refused);
  assert.equal(await lookup(PEEKS, BEA), "Member");
  // Bea, then Cal, each get their own slice: Bea's lookup took one of hers.
  const bea = await loop(PEEKS, BEA, "data", "peek"), cal = await loop(PEEKS, CAL, "data", "peek");
  for (const [who, outcomes] of [["Bea", bea], ["Cal", cal]] as const) assert.deepEqual([outcomes.map(ok), outcomes.slice(1).every(isBusy)], [[true, false, false], true], who);
  // 33 + 1 + 32 + 33: one read is left of the share. Dee's first read takes it, her second finds the share full.
  const dee = await loop(PEEKS, DEE, "data", "peek");
  assert.deepEqual([dee.map(ok), dee.every(isBusy), reads(PEEKS.guild, DEE)], [[false, false, false], true, 1]);
  await assert.rejects(lookup(PEEKS, EVE), refused, "the share is full: a new viewer's lookup waits for the bot's own events too");

  // Presses: the same, a viewer's slice each, and the share for all of them.
  const presses = [];
  for (const user of [ANA, BEA, CAL, DEE]) presses.push(await loop(POKES, user, "method", "poke"));
  spy.mock.restore();
  assert.deepEqual(presses.map(outcomes => outcomes.map(ok)), [[true, false, false], [true, false, false], [true, false, false], [false, false, false]]);
  assert.ok(presses.every(outcomes => outcomes.filter(outcome => !outcome.ok).every(isBusy)));
  assert.deepEqual(presses.map(outcomes => outcomes.filter(ok).map(outcome => outcome.result)), [[{ done: "Poked" }], [{ done: "Poked" }], [{ done: "Poked" }], []]);
  // A busy press tried again with its call id is told so again, without running (its kept record says busy).
  const again = await call(POKES, ANA, "method", "poke", `${POKES.bot}-${ANA}-3`);
  assert.deepEqual([again.ok, again.reason, again.replayed], [false, "page_calls_queued", true]);

  // Discord was asked exactly the share in each server, no viewer more than a slice, and nothing for the refused calls.
  assert.deepEqual([reads(PEEKS.guild), reads(POKES.guild)], [share, share]);
  assert.deepEqual(VIEWERS.map(user => reads(POKES.guild, user)), [slice, slice, slice, share - 3 * slice, 0]);
  // Logged at most once a minute per limit and bot: a minute's turn mid-loop can say one again.
  const hits = new Set(lines.flatMap(line => { try { const said = JSON.parse(line); return said.type === "limit_hit" ? [`${said.limit} ${said.bot} ${said.value}`] : []; } catch { return []; } }));
  // A viewer's slice is its own limit, at its own number; the share's are its calls' and its lookups', at 100.
  assert.deepEqual([...hits], [
    `page_viewer_slice ${PEEKS.bot} ${slice}`, `page_actions ${PEEKS.bot} ${share}`, `page_lookups ${PEEKS.bot} ${share}`,
    `page_viewer_slice ${POKES.bot} ${slice}`, `page_actions ${POKES.bot} ${share}`,
  ]);

  // The bot's own events still have the other half, all of it: 100 actions each (99 reads and a reply), none refused.
  for (const { bot, guild, channel } of [PEEKS, POKES]) {
    const own: MessageEvent = {
      kind: "message", bot, guild, channel, user: { id: ANA, name: "ana" }, at: Date.now(),
      message: { id: snowflake(), content: String(limiter.limit - share), mentionsBot: true }, delivery: `inbox:${snowflake()}`,
    };
    const done = await node.dispatcher.dispatch(own);
    assert.ok(done.ran && done.outcome.ok, JSON.stringify(done));
    assert.equal(reads(guild), limiter.limit - 1, bot);
    assert.equal(rest.find("POST", `/channels/${channel}/messages`).length, 1, bot);
    // And that was the whole window: the next action of either kind is refused.
    assert.equal(limiter.tryTake(bot), false, bot);
  }

  // A busy call is not the bot failing: only the presses that worked have rows (successful reads never do).
  assert.deepEqual(await rows(PEEKS), []);
  assert.deepEqual(await rows(POKES), [["poke", true], ["poke", true], ["poke", true]]);
});

test("only the share's own refusal, uncaught, is busy: a handler that caught it and then failed for its own bug is that bug, with its event row, and so are the words thrown with nothing refused", { skip, timeout: 120_000 }, async () => {
  const { call, rows } = await setup();
  // The refusal's words, with the window empty: the bot's own failure.
  const forged = await call(PEEKS, ANA, "data", "forged");
  assert.deepEqual([forged.ok, forged.reason], [false, "code"]);
  // Use up Ana's room, until a read is busy.
  const busy: EventOutcome[] = [];
  for (let i = 0; i < 6 && !busy.length; i++) { const outcome = await call(PEEKS, ANA, "data", "peek"); if (!outcome.ok) busy.push(outcome); }
  assert.ok(busy[0] && isBusy(busy[0]), JSON.stringify(busy[0]));
  // Now a handler whose read is refused, which it catches, then fails for a bug of its own: that bug, not busy.
  const caught = await call(PEEKS, ANA, "data", "caught");
  assert.deepEqual([caught.ok, caught.reason], [false, "code"]);
  assert.match(caught.error!, /^Error: a bug of its own/);
  assert.ok(caught.logs.some(line => line.message.includes(`caught: ${PAGE_BUSY}`)), "its read was refused for the share");
  // Rows: the two failures of its own, not the busy read (successful reads never have one).
  assert.deepEqual(await rows(PEEKS), [["forged", false], ["caught", false]]);
});
