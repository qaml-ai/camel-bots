// Saved Roblox facts at scale: full totals and pagination, literal searches, bounded answers and timed reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hostname } from "node:os";
import { PAGE_LIMITS } from "../src/shared/bot-ui.ts";
import { IDS, type TemplateRig } from "./template-harness.ts";
import { PAGE } from "../templates/lib/roblox/config.ts";
import { DAY, ok, pool, robloxBot, skip } from "./templates-roblox-rig.ts";
import { bigServer, installPageDiscord, scaleMemberId, SEED_AT } from "./templates-roblox-page-seed.ts";

const options = { skip, timeout: 300_000 };
const PEOPLE = 25_000, RANKS = 36_500, BINDS = 50;
const restoreDiscord = installPageDiscord();
let started: ReturnType<typeof setup> | undefined;
async function setup() {
  const w = await robloxBot();
  try { bigServer(w.rig, IDS.guildA, { people: PEOPLE, ranks: RANKS, binds: BINDS }); return w; } catch (e) { w.rig.close(); throw e; }
}
const world = () => started ??= setup();
test.after(async () => {
  try { if (started) (await started).rig.close(); } finally { restoreDiscord(); await pool.close(); }
});
interface Read { name: string; args: Record<string, unknown>; ms: number; wallMs: number; chars: number }
const timings: Read[] = [];
type Answer = Record<string, any>;
async function read(rig: TemplateRig, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const at = performance.now(), run = await rig.pageAs("owner", "data", `roblox_${name}`, args), ms = performance.now() - at;
  ok(run);
  const chars = JSON.stringify(run.outcome.result).length;
  timings.push({ name, args, ms, wallMs: run.outcome.wallMs, chars });
  assert.ok(chars < 64_000 && chars <= PAGE_LIMITS.resultCharacters, `${name} ${JSON.stringify(args)}: ${chars} characters`);
  return run.outcome.result as Answer;
}
/** First, middle, last and beyond, including filters with fewer than one page. */
async function pages(rig: TemplateRig, name: string, args: Record<string, unknown>, ids: Array<string | number>) {
  assert.ok(ids.length > 0, `${name} ${JSON.stringify(args)} has matches`);
  for (const limit of [25, 50]) {
    const last = Math.ceil(ids.length / limit);
    for (const page of new Set([1, Math.max(1, Math.ceil(last / 2)), last, last + 1])) {
      const answer = await read(rig, name, { ...args, page, limit });
      assert.equal(answer.total, ids.length, `${name} page ${page} total`);
      assert.deepEqual(answer.rows.map((r: Answer) => r.id), ids.slice((page - 1) * limit, page * limit));
      assert.equal(answer.rows.length, Math.min(limit, Math.max(0, ids.length - (page - 1) * limit)));
      if (limit === 50) assert.deepEqual(await read(rig, name, { ...args, page, limit: 200 }), answer, "200 is clamped to 50");
    }
  }
  assert.deepEqual(await read(rig, name, args), await read(rig, name, { ...args, page: 1, limit: 25 }), "the default is 25");
}
const people = Array.from({ length: PEOPLE }, (_, i) => ({
  id: scaleMemberId(i), index: i, rank: [1, 10, 40, 50, 60, 200, 0][i % 7]!,
  flag: i % 17 === 0 ? "young" : i % 19 === 0 ? "unlinked" : null, allowed: i % 34 === 0,
}));
const held = (p: typeof people[number]) => p.flag === "young" && !p.allowed;
const orderPeople = (rows: typeof people) => [...rows].sort((a, b) => Number(held(b)) - Number(held(a)) || a.index - b.index).map(p => p.id);
const ranks = Array.from({ length: RANKS }, (_, i) => RANKS - i);

test("the bulk fixture holds 25,000 linked people, 36,500 rank changes and 50 binds over three groups", options, async () => {
  const { rig } = await world();
  for (const [table, n] of [["roblox_people", PEOPLE], ["roblox_ranks", RANKS], ["roblox_binds", BINDS]] as const) {
    assert.equal(rig.query<{ n: number }>(`select count(*) as n from ${table} where guild_id = ?`, IDS.guildA)[0]!.n, n);
  }
  assert.equal(rig.query<{ n: number }>("select count(distinct group_id) as n from roblox_binds")[0]!.n, 3);
  assert.equal(rig.query<{ n: number }>("select count(*) as n from roblox_people where status = 'linked'")[0]!.n, PEOPLE);
  assert.ok(people.filter(held).length > 500);
  assert.ok(people.filter(p => p.flag === "unlinked").length > 500);
});

test("members: first, middle and last pages for every filter and literal name/id searches, at 25 and the clamp of 50", options, async () => {
  const { rig } = await world();
  const filters: Record<string, (p: typeof people[number]) => boolean> = {
    all: () => true, held, allowed: p => p.flag === "young" && p.allowed, notin: p => p.rank === 0, kept: p => p.flag === "unlinked",
  };
  for (const [show, filter] of Object.entries(filters)) await pages(rig, "members", { show }, orderPeople(people.filter(filter)));
  await pages(rig, "members", { q: "MAPLE 01" }, orderPeople(people.filter(p => String(p.index).padStart(5, "0").startsWith("01"))));
  await pages(rig, "members", { q: "50%_off" }, orderPeople(people.filter(p => p.index % 23 === 0)));
  await pages(rig, "members", { q: "RiverRunner_123" }, orderPeople(people.filter(p => String(p.index).startsWith("123"))));
  await pages(rig, "members", { q: scaleMemberId(1234) }, [scaleMemberId(1234)]);
  await pages(rig, "members", { show: "held", q: "Maple 01" }, orderPeople(people.filter(p => held(p) && String(p.index).padStart(5, "0").startsWith("01"))));
});

test("rank log: first, middle and last pages for every filter and a reason/name/id search, including long reasons", options, async () => {
  const { rig } = await world();
  const filters: Record<string, (n: number) => boolean> = {
    all: () => true, up: n => n % 2 === 1, down: n => n % 2 === 0, staff: n => n % 5 < 2, apps: n => n % 5 === 2, roblox: n => n % 5 === 3,
  };
  for (const [show, filter] of Object.entries(filters)) await pages(rig, "ranks", { show }, ranks.filter(filter));
  await pages(rig, "ranks", { q: "Patrol review 1" }, ranks.filter(n => n <= RANKS - 50 && String(n).startsWith("1")));
  await pages(rig, "ranks", { q: "MAPLE 01" }, ranks.filter(n => String(n % PEOPLE).padStart(5, "0").startsWith("01")));
  await pages(rig, "ranks", { q: scaleMemberId(1234) }, ranks.filter(n => n % PEOPLE === 1234));
  await pages(rig, "ranks", { show: "apps", q: "50%_off" }, ranks.filter(n => n % 5 === 2 && (n % PEOPLE) % 23 === 0));
  const first = await read(rig, "ranks");
  assert.equal(first.rows[0].id, RANKS);
  assert.equal(first.rows[0].reason.length, 300);
});

test("overview, all 50 binds and the member window also fit the result limit and read no Roblox", options, async () => {
  const { rig, roblox } = await world(), before = [...roblox.calls], beforeRead = Date.now();
  const overview = await read(rig, "overview"), binds = await read(rig, "binds"), detail = await read(rig, "members", { member: scaleMemberId(1) });
  assert.equal(overview.linked, PEOPLE - people.filter(p => p.flag === "unlinked").length);
  assert.equal(overview.held, people.filter(held).length);
  // If the seven-day boundary passes a row during this read, either count at its endpoints is valid.
  const recent = (at: number) => ranks.filter(n => SEED_AT - (RANKS - n) * 60_000 >= at - 7 * DAY).length;
  assert.ok(overview.ranked_week >= recent(Date.now()) && overview.ranked_week <= recent(beforeRead));
  assert.equal(binds.rows.length, BINDS);
  assert.ok(binds.rows.every((r: Answer) => typeof r.id === "number"));
  assert.equal(detail.person.account, PAGE.account("River 1", "RiverRunner_1"));
  assert.deepEqual(roblox.calls, before);
});

test("every read finishes in under five seconds on the pool; print the slowest of each handler", options, async () => {
  await world();
  assert.ok(timings.length > 100, "timed all pages, filters and searches");
  const slowest = Object.fromEntries(["overview", "members", "binds", "ranks"].map(name => {
    const reads = timings.filter(r => r.name === name); assert.ok(reads.length, name);
    const worst = reads.reduce((a, b) => a.ms > b.ms ? a : b);
    return [name, { ...worst, ms: Math.round(worst.ms), reads: reads.length }];
  }));
  console.log(JSON.stringify({ robloxScale: { host: hostname(), people: PEOPLE, ranks: RANKS, binds: BINDS, reads: timings.length, slowest } }));
  for (const read of timings) assert.ok(read.ms < 5_000, `${read.name} ${JSON.stringify(read.args)}: ${Math.round(read.ms)} ms`);
});
