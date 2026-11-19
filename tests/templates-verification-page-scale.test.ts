import { test } from "node:test";
import assert from "node:assert/strict";
import { type PagePerson, type TemplateRig } from "./template-harness.ts";
import { checkRunsAndClose, A, B, DAY, HOUR, STAFF, answer, askDenyAll, configure, denyAllYes, method, ok, read, shown, skip, start, type Answer, type Args } from "./templates-verification-rig.ts";

checkRunsAndClose();

const options = { skip, timeout: 600_000 };
const limit = 25, maxPage = 1_000;
const id = (i: number) => String(410000000000000000n + BigInt(i));
const labels = ["join", "start", "pass", "miss", "staff"];
const periods: Record<string, number> = { day: 1, week: 7, month: 30, quarter: 90 };
const stepNames = ["emoji", "question", "agree", "break", "none"];
const escaped = '"\\'.repeat(250), emoji = "🐪".repeat(250);
type Member = { guild_id: string; user_id: string; name: string; status: string; at: number; account_at: number; joined_at: number;
  reason: string; answer: string; deny_reason: string; break_until: number; by: string; step: string };
type Event = { guild_id: string; user_id: string; at: number; kind: string; account_at: number };
function makeMembers(guild: string, count: number, now: number): Member[] {
  const a = guild === A, prefix = a ? "Alder" : "Birch";
  return Array.from({ length: count }, (_, i) => {
    const status = a ? i < 1_000 ? "pending" : i < 4_000 ? "started" : i < 4_800 ? "denied" : "verified"
      : ["pending", "started", "denied", "removed", "verified"][i % 5]!;
    // Make the oldest page entirely quotes and backslashes, so escaping JSON costs as much as it can.
    const value = i < limit || i % 3 === 0 ? escaped : i % 3 === 1 ? emoji : (`${prefix} workshop notes. `.repeat(40)).slice(0, 500);
    const age = [0.5, 3.5, 12.5, 150.5, 800.5][i % 5]!;
    const at = status === "pending" ? now - 2 * HOUR + i : now - (i % 75 + 0.5) * DAY + i;
    const step = status === "started" ? stepNames[Math.floor(i / (a ? 1 : 5)) % 5]! : "none";
    return { guild_id: guild, user_id: id(i), name: `${prefix} ${String(i).padStart(5, "0")}${i % 17 === 0 ? "%_" : ""}`, at, account_at: now - age * DAY,
      joined_at: now - 3 * HOUR, status, reason: status === "pending" ? value : "", answer: value,
      deny_reason: status === "denied" || status === "removed" ? value : "", break_until: step === "break" ? now + 2 * HOUR : 0,
      by: "", step };
  });
}
function makeEvents(members: Member[], count: number, now: number): Event[] {
  return Array.from({ length: count }, (_, i) => {
    // One long member history; other people have a handful of events.
    const m = members[i % 75 === 0 ? 0 : i % members.length]!;
    return { guild_id: m.guild_id, user_id: m.user_id, at: now - (i % 30 + 0.5) * DAY + i, kind: labels[Math.floor(i / 30) % 5]!, account_at: m.account_at };
  });
}
function insert(rig: TemplateRig, guild: string, table: string, rows: Record<string, unknown>[]) {
  if (!rows.length) return;
  const cols = Object.keys(rows[0]!);
  const sql = `insert into ${table} (${cols.join(",")}) select ${cols.map(c => `json_extract(value,'$.${c}')`).join(",")} from json_each(?)`;
  for (let i = 0; i < rows.length; i += 1_000) rig.execIn(guild, sql, JSON.stringify(rows.slice(i, i + 1_000)));
}
async function prepare() {
  const rig = await start(), now = Date.now();
  ok(await rig.command("help", {}, { guild: B }));
  const guilds = new Map<string, { members: Member[]; events: Event[] }>();
  for (const [guild, n, count] of [[A, 20_000, 50_000], [B, 300, 600]] as const) {
    const members = makeMembers(guild, n, now), events = makeEvents(members, count, now);
    insert(rig, guild, "verification_members", members.map(({ step, ...row }) => row));
    insert(rig, guild, "verification_events", events);
    insert(rig, guild, "verification_attempts", members.filter(m => ["emoji", "agree", "question"].includes(m.step)).map(m =>
      ({ guild_id: guild, user_id: m.user_id, kind: m.step, id: `step-${m.user_id}`, made_at: m.at })));
    guilds.set(guild, { members, events });
    assert.deepEqual(rig.queryIn(guild, "select count(*) as n, count(distinct user_id) as people from verification_members where guild_id = ?", guild), [{ n, people: n }]);
    assert.deepEqual(rig.queryIn(guild, "select count(*) as n from verification_events where guild_id = ?", guild), [{ n: count }]);
  }
  configure(rig, { staffChannel: STAFF });
  ok(await method(rig, "act", { action: "raid_on", verification_raidFor: 2 * HOUR }));
  return { rig, now, guilds };
}
let seeded: ReturnType<typeof prepare> | undefined;
const world = () => seeded ??= prepare();
type World = Awaited<ReturnType<typeof prepare>>;
type Measure = { maxMs: number; maxChars: number; count: number };
const times = new Map<string, Measure>();
async function timed(w: World, name: string, args: Args, guild: string = A): Promise<Answer> {
  const who: PagePerson = guild === A ? "manager" : "otherServer";
  const start = performance.now();
  const run = await w.rig.pageAs(who, "data", `verification_${name}`, args);
  const ms = performance.now() - start;
  ok(run);
  // These rows have no named reviewers, verified role, KICKS or Roblox module.
  const expectedCalls = name === "person" ? [{ method: "fetchMember", args: [guild, args.member] }]
    : args.part === "panel" ? [{ method: "getServer", args: [guild] }] : [];
  assert.deepEqual(run.calls, expectedCalls, JSON.stringify({ name, args, guild }));
  const label = String(args.view ?? args.part ?? name), result = run.outcome.result as Answer, json = JSON.stringify(result);
  const stat = times.get(label) ?? { maxMs: 0, maxChars: 0, count: 0 };
  stat.maxMs = Math.max(stat.maxMs, ms); stat.maxChars = Math.max(stat.maxChars, json.length); stat.count++;
  times.set(label, stat);
  assert.ok(json.length < 64_000, `${label} ${JSON.stringify(args)} returned ${json.length} characters`);
  assert.ok(ms < 5_000, `${label} ${JSON.stringify(args)} took ${Math.round(ms)} ms`);
  assert.doesNotMatch(json, guild === A ? /Birch/ : /Alder/);
  return result;
}
// Work out the matches from the input arrays, independently of the handler's SQL.
function expected(w: World, guild: string, args: Args) {
  const { members, events } = w.guilds.get(guild)!;
  const q = String(args.q ?? "").toLowerCase();
  const matches = (m: Member) => m.user_id === q || m.name.toLowerCase().includes(q);
  if (args.view === "activity" || args.view === "member") {
    const days = args.view === "member" ? 30 : periods[String(args.when ?? "month")]!;
    const ids = new Set(members.filter(matches).map(m => m.user_id));
    return events.filter(e => e.at > w.now - days * DAY && ids.has(e.user_id) && (!args.member || e.user_id === args.member) &&
      (!args.what || args.what === "all" || e.kind === args.what)).sort((a, b) => b.at - a.at).map(e => `${e.kind}:${e.at}:${e.user_id}`);
  }
  const days = periods[String(args.since ?? "day")]!;
  return members.filter(m => {
    if (!matches(m)) return false;
    const age = (w.now - m.account_at) / DAY;
    if (args.view === "waiting") return m.status === "pending" && (args.age === "older" ? age >= 30 : age < (periods[String(args.age)] ?? Infinity));
    if (args.view === "unfinished") return m.status === "started" && m.at > w.now - days * DAY && (!args.step || args.step === "any" || m.step === args.step);
    return m.status === (args.show ?? "denied");
  }).sort((a, b) => args.view === "waiting" ? a.at - b.at : b.at - a.at).map(m => m.user_id);
}
async function pages(w: World, guild: string, args: Args, all = false) {
  const ids = expected(w, guild, args), last = Math.min(maxPage, Math.ceil(ids.length / limit));
  const after = Math.min(maxPage, last + 1);
  const pages = all ? Array.from({ length: after }, (_, i) => i + 1) : [1, Math.max(1, Math.ceil(last / 2)), Math.max(1, last), after];
  for (const page of new Set(pages)) {
    const answer = await timed(w, "people", { ...args, page, limit }, guild);
    assert.deepEqual([answer.total, answer.rows.map((r: Answer) => r.id)], [ids.length, ids.slice((page - 1) * limit, page * limit)], JSON.stringify({ args, page }));
  }
}

test("20,000 members during a raid, fifty thousand events, and 300 overlapping ids in another server: list order, totals, worst-case JSON, filters and searches", options, async () => {
  const w = await world();
  const overview = await timed(w, "overview", {});
  assert.equal(overview.waiting, 1_000); assert.ok(overview.raid);
  const args: Args[] = [
    { view: "waiting" }, { view: "unfinished", since: "quarter" }, { view: "turned" }, { view: "turned", show: "removed" },
    { view: "activity", when: "month" }, { view: "member", member: id(0) },
  ];
  for (const guild of [A, B]) {
    for (const a of args) await pages(w, guild, a, a.view !== "activity");
    const data = await timed(w, "person", { member: id(0) }, guild);
    assert.equal(data.answer, escaped);
    for (const a of args) for (const q of [guild === A ? "ALDER 000" : "BIRCH 00", "%_", id(0), guild === A ? "Birch" : "Alder"]) await pages(w, guild, { ...a, q });
  }
  for (const age of ["day", "week", "month", "older"]) await pages(w, A, { view: "waiting", age });
  for (const since of ["day", "week", "month", "quarter"]) for (const step of stepNames) await pages(w, A, { view: "unfinished", since, step });
  for (const when of ["day", "week", "month"]) for (const what of labels) await pages(w, A, { view: "activity", when, what });
  await pages(w, A, { view: "member", member: id(0), what: "start" });
  const other = await timed(w, "overview", {}, B);
  assert.equal(other.waiting, 60); assert.equal(other.raid, undefined);
  for (const guild of [A, B]) {
    const p = await timed(w, "person", { member: id(62) }, guild);
    const r = w.guilds.get(guild)!.members[62]!;
    assert.equal(p.answer, r.answer);
    if (guild === A) assert.match(p.status_line, /^Waiting for staff/); else assert.match(p.status_line, /^Turned away/);
  }
});
test("Activity's Everything for 30 days counts all 50,000 events within five seconds", options, async () => {
  const w = await world(), before = performance.now();
  const page = await timed(w, "people", { view: "activity", what: "all", when: "month", page: 1, limit });
  const ms = performance.now() - before;
  assert.equal(page.total, 50_000); assert.equal(page.rows.length, limit);
  console.log(`Activity, Everything for 30 days: ${ms.toFixed(1)} ms`);
});

function seedWaiting(rig: TemplateRig, count: number) {
  rig.exec(`with recursive n(i) as (values(1) union all select i + 1 from n where i < ?)
    insert into verification_members (guild_id, user_id, name, status, at)
    select ?, cast(410000000000000000 + i as text), 'Member ' || i, 'pending', ? + i from n`, count, A, Date.now() - count);
}
const totals = (rig: TemplateRig) => rig.query("select status, count(*) as n from verification_members where guild_id = ? group by status order by status", A);
async function denyWaitingPage(rig: TemplateRig, words: string) {
  const { newest_wait_at } = await read(rig, "overview");
  const run = await method(rig, "act", { action: "deny_all", before: newest_wait_at });
  ok(run);
  assert.deepEqual(run.outcome.result, { done: words });
}

test("one Deny all press turns away 10,500 waiting on either the page or the pending card", options, async () => {
  const page = await start(), card = await start();
  for (const rig of [page, card]) seedWaiting(rig, 10_500);
  await denyWaitingPage(page, "Turned away 10,500.");
  const ask = await askDenyAll(card);
  const yes = await card.click(denyAllYes(ask), { messageId: shown(card, ask) });
  ok(yes);
  assert.equal(answer(yes), "Turned away 10,500.");
  for (const rig of [page, card]) assert.deepEqual(totals(rig), [{ status: "denied", n: 10_500 }]);
});

test("Deny all reports how many still wait at the per-press limit and a second press finishes", options, async () => {
  const rig = await start({ edit(files) {
    const path = "lib/verification/config.ts", original = "DENY_ALL_MOST = 20_000";
    assert.ok(files[path]!.includes(original));
    files[path] = files[path]!.replace(original, "DENY_ALL_MOST = 2_500");
  } });
  seedWaiting(rig, 3_000);
  await denyWaitingPage(rig, "Turned away 2,500. 500 more are still waiting. Press Deny all again.");
  assert.deepEqual(totals(rig), [{ status: "denied", n: 2_500 }, { status: "pending", n: 500 }]);
  await denyWaitingPage(rig, "Turned away 500.");
  assert.deepEqual(totals(rig), [{ status: "denied", n: 3_000 }]);
});
test("the overview, panel, person window and each full-size list finish in five seconds with bounded Discord reads", options, async () => {
  const w = await world();
  await timed(w, "overview", {});
  await timed(w, "overview", { part: "panel" });
  await timed(w, "person", { member: id(0) });
  for (const view of ["waiting", "unfinished", "turned", "activity", "member"]) {
    await timed(w, "people", { view, limit, ...(view === "member" ? { member: id(0) } : {}) });
  }
  for (const label of ["overview", "panel", "person", "waiting", "unfinished", "turned", "activity", "member"]) {
    const s = times.get(label);
    assert.ok(s?.count, label);
    console.log(`Verification ${label}: slowest ${s.maxMs.toFixed(1)} ms in ${s.count} reads; largest answer ${s.maxChars} characters`);
  }
});
