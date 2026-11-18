// A page call's own Discord actions take room in the bot's action window (SendLimiter, 200 per 10 s) only while the
// window, the bot's own events' actions included, holds fewer than half (PAGE_LOOKUP_SHARE: 100), as a page's member
// lookups do (src/app/dispatcher.ts `pageShare`, src/discord/host.ts `share`). So a member looping a page read or a
// button can't make the bot's own posts be told "slow down". A call that fails for its share is the page's busy answer
// (page_calls_queued: 429, try again in a second; tests/page-auth.test.ts has the route's side), not the bot failing:
// no event row. On a node over Postgres, v8-exec and SQLite, with Discord faked at its REST boundary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { pageEvent, type PageViewer } from "../src/app/page-calls.ts";
import { HostError, PAGE_LOOKUP_SHARE, SendLimiter } from "../src/discord/index.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { EventOutcome, MessageEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001", USER = "300000000000000001";
/** Two bots, each alone in its server (no webhook personas), so each has a window of its own: one looped by reads, one by presses. */
const PEEKS = { bot: "peeks", guild: "100000000000000001", channel: "200000000000000001" };
const POKES = { bot: "pokes", guild: "100000000000000002", channel: "200000000000000002" };
/** Discord reads a page call makes: 30, so the share (100) runs out partway through the fourth call. */
const READS = 30;

// What a member's page reads and presses do: Discord reads, none caught. Its own event reads as many times as its
// message says, less one, then replies: as many actions as the message says.
const BOT = `
  const look = async (ctx, guild, user, times) => { for (let i = 0; i < times; i++) await ctx.discord.fetchMember(guild, user); };
  export const ui = {
    data: { peek: { access: "member", async run(_args, ctx, call) { await look(ctx, call.guild.id, call.user.id, ${READS}); return "seen"; } } },
    methods: { poke: { access: "member", async run(_args, ctx, call) { await look(ctx, call.guild.id, call.user.id, ${READS}); return { done: "Poked" }; } } },
  };
  export default {
    async message(event, ctx) {
      await look(ctx, event.guild, event.user.id, Number(event.message.content) - 1);
      await ctx.reply("pong");
    },
  };
`;

test("a member looping a page read, or a button, fills at most half of the bot's action window: past it the call is busy, and the bot's own events keep the other half", { skip, timeout: 120_000 }, async t => {
  const rest = await new FakeRest().start();
  const members = (guild: string) => `/guilds/${guild}/members/${USER}`;
  rest.handler = req => {
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    if (req.method === "GET" && (req.path === members(PEEKS.guild) || req.path === members(POKES.guild))) return { body: { user: { id: USER, username: "ana", global_name: "Ana" }, nick: null, roles: [] } };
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
  // The node's window, 200 actions, but 10 minutes long instead of 10 s: nothing in it ages out while the test runs.
  const limiter = new SendLimiter({ windowMs: 600_000 });
  (node.dispatcher as unknown as { options: { discord: { limiter: SendLimiter } } }).options.discord.limiter = limiter;
  const share = Math.floor(limiter.limit * PAGE_LOOKUP_SHARE);
  assert.equal(share, 100);

  const { script, manifest } = await bundleBot({ "bot.ts": BOT }, "bot.ts", { pool: v8 });
  for (const { bot, guild, channel } of [PEEKS, POKES]) {
    await node.directory.upsertBot({ id: bot, name: bot, description: "A dashboard that reads members" });
    await node.directory.bind(bot, guild, [channel]);
    await node.release(bot, (await node.versions.create(bot, script, manifest)).version);
  }
  const member = (guild: string): PageViewer => ({ user: { id: USER, name: "ana" }, rights: "member", guild: { id: guild, name: "Cafe" }, surface: "web", preview: false });
  const reads = (guild: string) => rest.find("GET", members(guild)).length;
  // Every console line while the pages are looped: the share's refusals are `limit_hit` lines, under their own name.
  const lines: string[] = [];
  const spy = t.mock.method(console, "log", (...said: unknown[]) => { lines.push(said.map(String).join(" ")); });
  /** Six calls in a row from one member, as a page looped by hand or by a script would make them. */
  const loop = async (target: typeof PEEKS, op: "data" | "method", name: string) => {
    const outcomes: EventOutcome[] = [];
    for (let i = 1; i <= 6; i++) {
      const done = await node.dispatcher.dispatch(pageEvent({ bot: target.bot, op, name, args: {}, callId: `${target.bot}-call-${i}` }, member(target.guild)));
      assert.equal(done.ran, true, JSON.stringify(done));
      outcomes.push((done as { outcome: EventOutcome }).outcome);
    }
    return outcomes;
  };
  const peeks = await loop(PEEKS, "data", "peek");
  // A lookup's share is the same half of the same window: the page's names wait for the bot's own events too.
  const lookup = pageEvent({ bot: PEEKS.bot, op: "data", name: "peek", args: {}, callId: "peeks-lookup-1" }, member(PEEKS.guild));
  await assert.rejects(node.dispatcher.pageMember(lookup, manifest, USER), (error: unknown) => error instanceof HostError && /own Discord actions come first/.test(error.message));
  const pokes = await loop(POKES, "method", "poke");
  spy.mock.restore();

  for (const [what, outcomes, answer] of [["a read", peeks, "seen"], ["a press", pokes, { done: "Poked" }]] as const) {
    // Within the share, as before: three whole calls.
    assert.deepEqual(outcomes.slice(0, 3).map(outcome => [outcome.ok, outcome.result]), [[true, answer], [true, answer], [true, answer]], what);
    // The fourth runs out partway (its 11th read), the rest at their first: each the page's busy answer, with the
    // refusal its handler didn't catch, and no fault of the platform's.
    for (const [i, outcome] of outcomes.slice(3).entries()) {
      assert.deepEqual([outcome.ok, outcome.reason, outcome.platform], [false, "page_calls_queued", undefined], `${what} ${i + 4}`);
      assert.match(outcome.error!, /slow down: the bot's own Discord actions come first/, `${what} ${i + 4}`);
    }
  }
  // Discord was asked exactly the share: 3 × 30 + 10, and nothing for the refused ones.
  assert.deepEqual([reads(PEEKS.guild), reads(POKES.guild)], [share, share]);
  // Logged at most once a minute per limit and bot: a minute's turn mid-loop can say one again.
  const hits = new Set(lines.flatMap(line => { try { const said = JSON.parse(line); return said.type === "limit_hit" ? [`${said.limit} ${said.bot} ${said.value}`] : []; } catch { return []; } }));
  assert.deepEqual([...hits], [`page_actions ${PEEKS.bot} ${share}`, `page_lookups ${PEEKS.bot} ${share}`, `page_actions ${POKES.bot} ${share}`]);

  // The bot's own events still have the other half, all of it: 100 actions each (99 reads and a reply), none refused.
  for (const { bot, guild, channel } of [PEEKS, POKES]) {
    const own: MessageEvent = {
      kind: "message", bot, guild, channel, user: { id: USER, name: "ana" }, at: Date.now(),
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
  const { rows } = await node.db.query("select bot, kind, name, ok from bot_events where bot = any($1) and kind = 'page' order by id", [[PEEKS.bot, POKES.bot]]);
  assert.deepEqual(rows.map(row => [row.bot, row.name, row.ok]), [[POKES.bot, "poke", true], [POKES.bot, "poke", true], [POKES.bot, "poke", true]]);
});
