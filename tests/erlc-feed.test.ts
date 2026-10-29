// The ER:LC log feed (src/app/erlc-feed.ts): bots that hear ER:LC share one read per private server, each gets only
// the new entries of the kinds it hears, through the inbox, once; a first read delivers nothing; a failed read backs off;
// a bot paused, unpublished or in no server is dropped. Postgres for its tables; PRC faked at fetch.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Erlc } from "../src/app/erlc.ts";
import { ErlcFeed } from "../src/app/erlc-feed.ts";
import type { BotEvent, ErlcEvent } from "../src/types.ts";
import { testDatabase } from "./discord/pg.ts";

const pg = await testDatabase();
after(() => pg?.close());
const skip = !pg && "TEST_DATABASE_URL is not set";
const db = pg?.db;

const KEY_A = "privateA123-Server1abc", KEY_B = "privateB456-Server1abc", KEY_C = "privateC789-Server2xyz";
let logs: Array<Record<string, unknown>> = [];
let failing = false;
const reads: string[] = [];
// The client keeps a read 5 s; the feed reads every 10 s: each tick here is 10 s later.
let clock = 0;
const erlc = new Erlc({
  base: "https://prc.test", apiKey: "app", now: () => clock,
  fetch: (async (_input: string | URL, init: RequestInit = {}) => {
    const key = new Headers(init.headers).get("server-key")!;
    reads.push(key);
    if (failing) return new Response(JSON.stringify({ code: 1001 }), { status: 500 });
    return new Response(JSON.stringify({ Name: key.endsWith("1abc") ? "Tampa" : "Miami", JoinLogs: logs, KillLogs: [] }), { status: 200 });
  }) as typeof globalThis.fetch,
});
const keys: Record<string, Record<string, string>> = { tampa1: { ERLC_SERVER_KEY: KEY_A }, tampa2: { TAMPA: KEY_B }, miami: { ERLC_SERVER_KEY: KEY_C } };
let delivered: Array<{ key: string; event: ErlcEvent }> = [];
const feed = () => new ErlcFeed({ db: db!, erlc, secret: async (bot, name) => keys[bot]?.[name], deliver: async (key, events: BotEvent[]) => { delivered.push({ key, event: events[0] as ErlcEvent }); } });

async function bot(id: string, manifest: Record<string, unknown>, { paused = false, bound = true, handler = true } = {}) {
  await db!.query("insert into users (id, name) values ('owner1', 'o') on conflict do nothing");
  await db!.query("insert into discord_bots (bot, name, manifest) values ($1, $1, $2)", [id, manifest]);
  await db!.query("insert into app_bots (bot, owner, paused) values ($1, 'owner1', $2)", [id, paused]);
  await db!.query("insert into bot_versions (bot, version, script, manifest, handlers) values ($1, 1, '', $2, $3)", [id, manifest, handler ? ["erlc"] : ["message"]]);
  await db!.query("insert into bot_releases (bot, version) values ($1, 1)", [id]);
  if (bound) await db!.query("insert into discord_bindings (guild, bot, channels) values ('900000000000000001', $1, '{}')", [id]);
}
const due = () => { clock += 10_000; return db!.query("update erlc_servers set next_at = now() - interval '1 second'"); };

beforeEach(async () => {
  if (!db) return;
  await db.query("delete from erlc_servers; delete from erlc_feeds; delete from bot_releases; delete from bot_versions; delete from app_bots; delete from discord_bindings; delete from discord_bots");
  logs = []; failing = false; reads.length = 0; delivered = [];
});

test("bots of one server share a read; each gets the new entries it hears, once; a first read delivers nothing", { skip }, async () => {
  await bot("tampa1", { erlc: {} });
  await bot("tampa2", { erlc: { secret: "TAMPA", events: ["kill", "leave"] } });
  await bot("miami", { erlc: {} }, { paused: true });
  await bot("quiet", { erlc: {} }, { bound: false });
  await bot("nohandler", { erlc: {} }, { handler: false });
  const f = feed();
  assert.deepEqual(await f.sync(), { feeds: 2, added: 2, removed: 0 });
  assert.deepEqual((await db!.query("select bot, server from erlc_feeds order by bot")).rows, [{ bot: "tampa1", server: "Server1abc" }, { bot: "tampa2", server: "Server1abc" }]);
  logs = [{ Join: true, Timestamp: 100, Player: "Ana:10" }];
  assert.equal(await f.tick(), 1);
  assert.equal(reads.length, 1, "one read for the server");
  assert.equal(delivered.length, 0, "the first read only sets the cursor");
  logs = [{ Join: true, Timestamp: 100, Player: "Ana:10" }, { Join: false, Timestamp: 101, Player: "Ana:10" }, { Join: true, Timestamp: 102, Player: "Ben:11" }];
  assert.equal(await f.tick(), 0, "not due yet");
  await due();
  await f.tick();
  assert.deepEqual(delivered.map(({ event }) => [event.bot, event.entries.map(entry => entry.type)]), [["tampa1", ["leave", "join"]], ["tampa2", ["leave"]]]);
  assert.deepEqual(delivered[0]!.event.server, { id: "Server1abc", name: "Tampa" });
  assert.match(delivered[0]!.key, /^erlc:tampa1:Server1abc:101000:/);
  await due();
  await f.tick();
  assert.equal(delivered.length, 2, "nothing new, nothing delivered");
  // Unpublished from ER:LC: its feed goes, and the server with its last feed.
  await db!.query("update discord_bots set manifest = '{}' where bot in ('tampa1', 'tampa2')");
  assert.deepEqual(await f.sync(), { feeds: 0, added: 0, removed: 2 });
  assert.equal((await db!.query("select count(*)::int as n from erlc_servers")).rows[0].n, 0);
});

test("a failed read backs off and says why; a bot without its key has no server", { skip }, async () => {
  await bot("tampa1", { erlc: { secret: "MISSING" } });
  await bot("miami", { erlc: {} });
  const f = feed();
  await f.sync();
  assert.deepEqual((await db!.query("select bot, server from erlc_feeds order by bot")).rows, [{ bot: "miami", server: "Server2xyz" }, { bot: "tampa1", server: null }]);
  failing = true;
  await f.tick();
  const { rows: [row] } = await db!.query("select failures, last_error, next_at > now() + interval '15 seconds' as later from erlc_servers");
  assert.deepEqual([row.failures, row.later], [1, true]);
  assert.match(row.last_error, /PRC answered 500/);
});
