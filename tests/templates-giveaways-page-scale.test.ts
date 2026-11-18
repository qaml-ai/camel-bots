// The giveaways dashboard on a full server. Exercise the actual page calls, including the last pages of
// Yours, a 50,000-person entry list and a draw with 2,000 skips. Time the whole read, including the host.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { IDS, TemplateRig, type Run } from "./template-harness.ts";
import { CY, DAY, HOUR, seedServer } from "./templates-giveaways-page-seed.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
const options = { skip, timeout: 180_000 };

const ENDED = 2_000, RUNNING = 25, LARGE = ENDED + 1, SMALL = LARGE + 1;
const DRAW = ENDED, SKIPS = 2_000, LARGE_ENTRIES = 50_000;
const CANCELLED = ENDED + RUNNING + 1;
const firstRecent = ENDED - 290 + 1, firstCyWin = ENDED - 100 + 1, firstAdaWin = firstCyWin - 15;
const firstCyRunning = ENDED + RUNNING - 10 + 1;
const runningEntries = LARGE_ENTRIES + 2 + (RUNNING - 2) * 128;
const sequence = (count: number, first = 1) => Array.from({ length: count }, (_, i) => first + i);
const memberId = (seat: number) => `5${String(seat).padStart(17, "0")}`;
const channelId = (i: number) => `2${String(i + 100).padStart(17, "0")}`;
const runningChannel = (rank: number) => channelId((rank * 5 + 3) % 12);
const running = sequence(RUNNING, LARGE).reverse(); // soonest end first, and the newest first
/**
 * A member's lists ask Discord about 2 channels a call, those of the newest giveaways first. Rows elsewhere are left
 * out. A manager's (the owner's: Manage Server in the first answer) ask about the first alone and show every channel's.
 */
const VIEW_CHANNELS = 2;
const newestChannels = (channels: readonly string[]) => [...new Set(channels)].slice(0, VIEW_CHANNELS);
const runningChannels = newestChannels(running.map((_, rank) => runningChannel(rank)));
const visible = running.filter((_, rank) => runningChannels.includes(runningChannel(rank)));
const ended = sequence(ENDED).reverse(); // newest first, the latest ended first
const endedChannels = newestChannels(ended.map(number => channelId(number % 6)));
const shownEnded = ended.filter(number => endedChannels.includes(channelId(number % 6)));
const key = `${IDS.guildA}:${CY.id}`;

/** The quiet Join should edit a post the bot owns. Keep two actual posts for the bulk fixture. */
async function post(rig: TemplateRig, number: number) {
  const run = await rig.command("giveaway start", {
    prize: `Prize ${number}`, duration: "1d", channel: runningChannel(ENDED + RUNNING - number),
  });
  assert.equal(run.outcome.ok, true, run.outcome.error);
  const sent = run.actions.find(action => action.type === "send");
  assert.ok(sent?.type === "send", "the bot posted the giveaway");
  return sent.id;
}

/** Seed each table in one statement. The most recent 290 ended giveaways still have their entry lists. */
async function seedScale(rig: TemplateRig) {
  const init = await rig.command("giveaway list");
  assert.equal(init.outcome.ok, true, init.outcome.error);
  const largePost = await post(rig, LARGE), smallPost = await post(rig, SMALL);
  const now = Date.now();
  const archived = ended.map(number => {
    const age = ENDED - number;
    const end = number >= firstRecent ? now - HOUR - age * (DAY / 10)
      : now - 31 * DAY - Math.floor((age - 290) * 333 * DAY / (ENDED - 291));
    return {
      number, channel: channelId(number % 6), prize: number === DRAW ? "Anniversary bundle" : `Prize ${number}`,
      status: "ended", start: end - DAY, end, entries: number === DRAW ? SKIPS + 1 : number >= firstRecent ? 2 : 1,
      // Staff drew again after each 200 consecutive skips. The only winner came in round 11.
      round: number === DRAW ? 11 : 1,
    };
  });
  const active = running.map((number, rank) => ({
    number, channel: runningChannel(rank), prize: `Prize ${number}`, status: "running", round: 0,
    start: now - DAY, end: now + (rank + 1) * HOUR, entries: number === LARGE ? LARGE_ENTRIES : number === SMALL ? 2 : 128,
  }));
  const cancelled = { number: CANCELLED, channel: channelId(0), prize: "Cancelled prize", status: "cancelled", round: 0, start: now - DAY, end: now - HOUR, entries: 0 };
  const giveaways = [...archived, ...active, cancelled].map(g => ({
    ...g, message: g.number === LARGE ? largePost : g.number === SMALL ? smallPost : `7${String(g.number).padStart(17, "0")}`,
  }));
  // Replace the two starter rows with the numbered archive, retaining their post IDs on the two Join targets.
  rig.exec(`insert or replace into giveaways_giveaways
    (guild_id, number, channel_id, message_id, host_id, host_name, prize, about, winners, level, status,
     starts_at, ends_at, ended_at, entries, tickets, shown_entries, shown_at, seed, round)
    select ?, value->>'number', value->>'channel', value->>'message', ?, 'Ada', value->>'prize', '', 1, 0, value->>'status',
      value->>'start', value->>'end', case when value->>'status' != 'running' then value->>'end' end,
      value->>'entries', value->>'entries', value->>'entries', value->>'start', '0123456789abcdef0123456789abcdef', value->>'round'
    from json_each(?)`, IDS.guildA, IDS.ada, JSON.stringify(giveaways));

  // Cy takes the last seat in 290 recent draws and ten running ones. Ada takes the first in 15 of those draws.
  rig.exec(`with recursive seats(number, seat, total, start) as (
      select number, 1, entries, starts_at from giveaways_giveaways
      where guild_id = ? and entries > 0 and (status = 'running' or ends_at > ?)
      union all select number, seat + 1, total, start from seats where seat < total
    ), entrants as (
      select *, case when seat = total and (number between ${firstRecent} and ${ENDED} or number >= ${firstCyRunning}) then ?
        when seat = 1 and number between ${firstAdaWin} and ${firstCyWin - 1} then ? else printf('5%017d', seat) end as person from seats
    )
    insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at)
    select ?, number, person, case person when ? then 'Cy' when ? then 'Ada' else printf('Member %05d', seat) end, 1, start + seat
    from entrants`, IDS.guildA, now - 30 * DAY, CY.id, IDS.ada, IDS.guildA, CY.id, IDS.ada);

  // One final winner per ended giveaway. The anniversary draw retains the preceding skips in draw order.
  rig.exec(`with recursive picks(number, pick, total, ended_at) as (
      select number, 1, case when number = ? then entries else 1 end, ended_at
      from giveaways_giveaways where guild_id = ? and status = 'ended'
      union all select number, pick + 1, total, ended_at from picks where pick < total
    ), drawn as (
      select *, case when number >= ${firstCyWin} and pick = total then ?
        when number between ${firstAdaWin} and ${firstCyWin - 1} then ? else printf('5%017d', pick) end as person from picks
    )
    insert into giveaways_winners (guild_id, number, user_id, name, round, status, reason, drawn_at)
    select ?, number, person, case person when ? then 'Cy' when ? then 'Ada' else printf('Member %05d', pick) end,
      1 + (pick - 1) / 200, case when pick = total then 'won' else 'skipped' end,
      case when pick = total then '' else 'left' end, ended_at + pick
    from drawn`, DRAW, IDS.guildA, CY.id, IDS.ada, IDS.guildA, CY.id, IDS.ada);

  assert.deepEqual(rig.query("select count(*) as entries, count(distinct number) as giveaways from giveaways_entries where guild_id = ? and user_id = ?", IDS.guildA, CY.id),
    [{ entries: 300, giveaways: 300 }]);
  assert.deepEqual(rig.query("select count(*) as wins from giveaways_winners where guild_id = ? and user_id = ? and status = 'won'", IDS.guildA, CY.id), [{ wins: 100 }]);
}

type Args = Record<string, unknown>;
type Row = { id: number | string; number: number; prize: string; tag?: string; skipped_line?: string; won_line?: string };
type List = { total: number; rows: Row[] };
type Caller = "owner" | "member" | "Cy with Manage Server";
type Handler = "giveaways_board" | "giveaways_admin" | "giveaways_preview";
type Timing = { caller: Caller; handler: Handler; args: Args; ms: number; chars: number };

/** Measure only the page call. Check the serialized answer and its schema outside the timed interval. */
function reader(rig: TemplateRig, caller: Caller, timings: Timing[]) {
  return async function read<T = List>(handler: Handler, args: Args = {}): Promise<T> {
    const start = performance.now();
    const run = caller === "Cy with Manage Server"
      ? await rig.page("data", handler, args, { user: CY, rights: "manager" })
      : await rig.pageAs(caller, "data", handler, args);
    const ms = performance.now() - start;
    const value = run.outcome.result;
    const timing = { caller, handler, args, ms, chars: JSON.stringify(value ?? run.outcome.error ?? null).length };
    console.log(JSON.stringify({ ...timing, error: run.outcome.error }));
    timings.push(timing);
    assert.equal(run.outcome.ok, true, `${caller} ${handler} ${JSON.stringify(args)}: ${run.outcome.error}`);
    assert.ok(timing.chars < 64_000, JSON.stringify(timing));
    const schema = rig.version.manifest.ui!.data[handler]!.output;
    assert.ok(schema, handler);
    assert.equal(jsonValueProblem(schema, value, Infinity), null, handler);
    if (handler === "giveaways_board" && args.view !== "mine") {
      // Running and Results: one read for each of the 2 channels a member's show, the first alone for the owner (a
      // manager), and none of anything else.
      const asked = run.calls.map(call => [call.method, call.args[2]]);
      const shown = (args.view === "ended" ? endedChannels : runningChannels).slice(0, caller === "owner" ? 1 : VIEW_CHANNELS);
      assert.deepEqual(asked, shown.map(channel => ["memberPermissions", channel]), `${caller} ${JSON.stringify(args)}`);
    }
    if (handler === "giveaways_board" && args.view === "mine") assert.deepEqual(run.calls, []);
    return value as T;
  };
}
type Read = ReturnType<typeof reader>;

/** Verify total even on a short last page and compare every row's ID to its expected position. */
async function page(read: Read, handler: Handler, args: Args, pageNumber: number, limit: number, ids: readonly (number | string)[]) {
  const answer = await read(handler, { ...args, page: pageNumber, limit });
  const label = `${handler} ${JSON.stringify(args)} page ${pageNumber} at ${limit}`;
  assert.equal(answer.total, ids.length, label);
  assert.deepEqual(answer.rows.map(row => row.id), ids.slice((pageNumber - 1) * limit, pageNumber * limit), label);
  return answer.rows;
}

/** `cy`: Cy, a member, who sees the 2 newest channels' giveaways; else the owner, a manager, who sees every channel's. */
async function boardReads(read: Read, cy: boolean) {
  const board = "giveaways_board";
  const shownRunning = cy ? visible : running, shownResults = cy ? shownEnded : ended;
  const home = await read<{ running_count: number; running: Row[]; mine: number; wins: number }>(board, { view: "home" });
  assert.deepEqual(home.running.map(row => row.number), shownRunning);
  assert.equal(home.running_count, shownRunning.length);
  assert.deepEqual([home.mine, home.wins], cy ? [10, 100] : [0, 15]);

  const mine = cy ? [...running.slice(0, 10), ...ended.slice(0, 100)] : sequence(15, firstAdaWin).reverse();
  for (const n of [1, Math.ceil(mine.length / 10)]) await page(read, board, { view: "mine" }, n, 10, mine);
  for (const limit of [10, 25]) {
    for (const n of [1, 2]) await page(read, board, { view: "ended" }, n, limit, shownResults);
  }
  const [found] = await page(read, board, { view: "ended", q: "anniversary" }, 1, 25, [DRAW]);
  assert.equal(found!.won_line, "Won by Cy.");
  assert.match(found!.skipped_line ?? "", /^2,000 people drawn were skipped\./);
}

async function adminReads(read: Read) {
  const admin = "giveaways_admin";
  const summary = await read<{ running: number; entries: number; waiting: number }>(admin);
  assert.deepEqual([summary.running, summary.entries, summary.waiting], [RUNNING, runningEntries, 0]);
  const filters = { all: [...running, CANCELLED, ...ended], running, ended, cancelled: [CANCELLED] };
  for (const [show, numbers] of Object.entries(filters)) {
    for (const limit of [10, 50]) {
      const ids = numbers.map(String);
      for (const n of new Set([1, Math.min(2, Math.ceil(ids.length / limit)), Math.ceil(ids.length / limit)])) {
        await page(read, admin, { view: "list", show }, n, limit, ids);
      }
    }
  }
  await page(read, admin, { view: "list", q: "Anniversary bundle" }, 1, 50, [String(DRAW)]);
  for (const giveaway of [LARGE, DRAW]) {
    const one = await read<{ number: number; has_entries: boolean; has_drawn: boolean }>(admin, { view: "one", giveaway });
    assert.deepEqual([one.number, one.has_entries, one.has_drawn], [giveaway, true, giveaway === DRAW]);
  }
  const drawn = [...sequence(SKIPS).map(memberId), CY.id];
  for (const limit of [10, 50]) {
    const args = { view: "drawn", giveaway: DRAW };
    const first = await page(read, admin, args, 1, limit, drawn);
    assert.ok(first.every(row => row.tag === "Skipped"));
    const last = await page(read, admin, args, Math.ceil(drawn.length / limit), limit, drawn);
    assert.deepEqual(last.map(row => row.tag), ["Won"]);
  }
  const entrants = sequence(LARGE_ENTRIES).map(memberId), entries = { view: "entries", giveaway: LARGE };
  await page(read, admin, entries, 1, 10, entrants);
  for (const n of [1, LARGE_ENTRIES / 50]) await page(read, admin, entries, n, 50, entrants);
  await page(read, admin, { ...entries, q: "member 49999" }, 1, 50, [memberId(49_999)]);
  const preview = await read<{ layout: unknown[] }>("giveaways_preview", { action: "start", prize: "Next prize" });
  assert.ok(preview.layout.length > 0);
}

function joinStatements(run: Run) {
  assert.equal(run.outcome.ok, true, run.outcome.error);
  assert.deepEqual(run.outcome.result, { done: "You're in! Good luck." });
  assert.ok(run.actions.some(action => action.type === "edit"), "the post's count was refreshed");
  return run.sql.filter(statement => /\bgiveaways_/i.test(statement));
}

test("a full server's page reads fit their schemas and take under two seconds, and Join costs four giveaway statements at either size", options, async t => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  t.after(() => rig.close());
  // The fixture's channels aren't the test server's: everyone may view them (the seed's server).
  seedServer(rig);
  await seedScale(rig);
  const timings: Timing[] = [];
  rig.inServer.set(key, ["view", "send"]);
  const owner = reader(rig, "owner", timings);
  await t.test("the owner's Running, Yours and Results", () => boardReads(owner, false));
  await t.test("Cy's Running, Yours and Results", () => boardReads(reader(rig, "member", timings), true));
  await t.test("the owner's Manage lists and Start preview", () => adminReads(owner));
  await t.test("Cy's Manage lists and Start preview after she gains Manage Server", async () => {
    rig.inServer.set(key, ["manageServer", "view", "send"]);
    try { await adminReads(reader(rig, "Cy with Manage Server", timings)); }
    finally { rig.inServer.set(key, ["view", "send"]); }
  });
  await t.test("the last ten people can be reached at the Entries table's displayed page size", async () => {
    const answer = await owner("giveaways_admin", { view: "entries", giveaway: LARGE, page: LARGE_ENTRIES / 10, limit: 10 });
    assert.equal(answer.total, LARGE_ENTRIES);
    assert.deepEqual(answer.rows.map(row => row.id), sequence(10, LARGE_ENTRIES - 9).map(memberId));
  });
  await t.test("joining the large and small giveaways costs the same four SQL statements", async () => {
    const join = (giveaway: number) => rig.page("method", "giveaways_entry", { action: "join", giveaway }, { user: CY, rights: "member" });
    const large = joinStatements(await join(LARGE)), small = joinStatements(await join(SMALL));
    assert.equal(small.length, 4, small.join("\n"));
    assert.deepEqual(large, small, "the same four statements with 50,000 entrants as with two");
    assert.deepEqual(rig.query("select number, entries from giveaways_giveaways where guild_id = ? and number in (?, ?) order by number", IDS.guildA, LARGE, SMALL),
      [{ number: LARGE, entries: LARGE_ENTRIES + 1 }, { number: SMALL, entries: 3 }]);
  });
  assert.ok(timings.length > 0, "at least one read answered");
  const slowest = timings.reduce((worst, next) => next.ms > worst.ms ? next : worst);
  assert.ok(slowest.ms < 2_000, JSON.stringify(slowest));
});
