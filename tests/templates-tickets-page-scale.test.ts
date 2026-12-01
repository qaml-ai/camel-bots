// The large server and its smaller neighbour share ticket numbers and opener ids in a single bot database.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { IDS, PAGE_PEOPLE, TemplateRig } from "./template-harness.ts";
import { PAGE, TICKET_TYPES, TEXT } from "../templates/lib/tickets/config.ts";
import { fillTemplate } from "../templates/lib/core/text.ts";
import {
  ADA,
  BO,
  DAY,
  G,
  HOUR,
  REPORT,
  TEAM,
  answer,
  base,
  calls,
  checkStatsCards,
  closePool,
  data,
  filesFor,
  fresh,
  ok,
  options as usual,
  pool,
  said,
  settings,
  type Args,
} from "./templates-tickets-page-rig.ts";

const options = { ...usual, timeout: 600_000 };
const B = IDS.guildB,
  LARGE = 20_000,
  SMALL = 300,
  LIMIT = 25;
const memberId = (i: number) => String(610000000000000000n + BigInt(i));
const channelId = (guild: string, n: number) => String((guild === G ? 710000000000000000n : 720000000000000000n) + BigInt(n));
function ticket(guild: string, n: number, now: number) {
  const type = ["support", "report", "appeal", "partner"][n % 4]!;
  const opener = n % 53 === 0 ? 0 : (n * 7) % 5000;
  const suffix = opener % 9 === 0 ? "50% off" : opener % 9 === 1 ? "blue_bird" : "Maple";
  const open = n <= (guild === G ? 300 : 45);
  // A recent close on an old number must enter the month/week sample even when absent from the all-time 5,000.
  const age = ((n * 29) % 400) * DAY + 5 * HOUR;
  const at = now - age,
    duration = ((n % 4) + 1) * 60000;
  const closed = open ? 0 : n % 19 === 0 ? now - 2 * HOUR : at + duration;
  const side = n % 5 === 0 ? "staff" : "member",
    first = n % 7 === 0 ? 0 : at + ((n % 73) + 1) * 1000;
  const helper = n % 2 ? ADA.id : BO.id;
  return {
    guild_id: guild,
    number: n,
    type,
    type_name: TICKET_TYPES.find((t) => t.id === type)?.name ?? "Partnership",
    opener_id: memberId(opener),
    opener_name: (guild === G ? "North" : "South") + " " + opener + " " + suffix,
    channel_id: channelId(guild, n),
    status: open ? "open" : "closed",
    opened_at: at,
    closed_at: closed,
    closed_by: open ? "" : helper,
    rating: open ? 0 : n % 6,
    priority: n % 4,
    claimed_by: n % 3 === 0 ? ADA.id : n % 3 === 1 ? "" : BO.id,
    last_at: at + duration,
    last_side: side,
    asked_at: n % 11 === 0 ? 0 : at,
    ai_state: n % 11 === 0 ? "answering" : "off",
    close_asked_at: open && n % 13 === 0 ? now - 4 * HOUR : 0,
    first_reply_at: first,
    first_reply_by: first ? helper : "",
    helpers: JSON.stringify(first ? [helper] : []),
    members: JSON.stringify([memberId(opener)]),
    solved_by_ai: open || n % 29 ? 0 : 1,
  };
}
type SeedRow = ReturnType<typeof ticket>;
const who = (guild: string) => (guild === G ? "owner" : "otherServer");
const mark = (t: SeedRow) =>
  t.close_asked_at ? "closing" : !t.asked_at && t.ai_state === "answering" ? "ai" : t.last_side === "member" ? "staff" : "member";
let rig: TemplateRig;
async function seed() {
  rig = await TemplateRig.start(await filesFor({ storage: "bot" }), pool());
  const now = Date.now(),
    rows = new Map<string, SeedRow[]>();
  for (const [guild, size] of [
    [G, LARGE],
    [B, SMALL],
  ] as const) {
    ok(await rig.command("help", {}, { guild }));
    settings(rig, base, guild);
    // A General staff role settles staffNow after its single member read on both servers.
    settings(rig, { staffRoles: [TEAM] }, guild, "core");
    rig.roles.set(PAGE_PEOPLE[who(guild)].user.id, new Set([TEAM]));
    const tickets = Array.from({ length: size }, (_, i) => ticket(guild, i + 1, now));
    rows.set(guild, tickets);
    const columns = Object.keys(tickets[0]!);
    const insert =
      "insert into tickets_tickets (" +
      columns.join(",") +
      ") select " +
      columns.map((k) => "json_extract(value,'$." + k + "')").join(",") +
      " from json_each(?)";
    for (let i = 0; i < size; i += 250) rig.execIn(guild, insert, JSON.stringify(tickets.slice(i, i + 250)));
    const value = "The front desk checked the manifest. ".repeat(32).slice(0, 1000);
    rig.execIn(
      guild,
      "update tickets_tickets set answers=?,notes=? where guild_id=? and number=1",
      JSON.stringify(Array.from({ length: 5 }, (_, i) => ({ label: "Question " + (i + 1), value }))),
      JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ name: "Ada", by: ADA.id, at: now - (31 - i) * 60000, text: value }))),
      guild,
    );
    for (let i = 0; i < 60; i++) rig.addHistory(channelId(guild, 1), value, { user: ADA, at: now - (60 - i) * 60000 });
  }
  return { rows, now };
}
let world: ReturnType<typeof seed>;
const board = () => (world ??= seed());
const slowest = new Map<string, { ms: number; args: Args; guild: string; chars: number }>();
after(async () => {
  for (const [name, record] of slowest) console.log("Slowest tickets_" + name, JSON.stringify(record));
  rig?.close();
  await closePool();
});
async function fetch(guild: string, name: string, args: Args) {
  const start = performance.now();
  const run = await data(rig, name, args, who(guild));
  const ms = performance.now() - start,
    value = answer(run),
    chars = JSON.stringify(value).length;
  const key = name + " " + String(args.part ?? args.view ?? "window");
  if (ms > (slowest.get(key)?.ms ?? -1)) slowest.set(key, { ms: Math.round(ms), args, guild, chars });
  const maxMs = process.env.CI ? 10_000 : 5_000;
  assert.ok(ms < maxMs, key + " took " + Math.round(ms) + " ms");
  assert.ok(chars < 64000, key + " returned " + chars + " characters");
  const reads =
    name === "ticket" ? [args.part === "messages" ? "fetchMessages" : "fetchMember"] : args.part === "setup" ? ["fetchMember"] : [];
  assert.deepEqual(
    run.calls.map((c) => c.method),
    reads,
    key,
  );
  return value;
}

function expected(rows: SeedRow[], args: Args, guild: string, now: number) {
  const q = String(args.q ?? "").toLowerCase(),
    view = args.view,
    actor = PAGE_PEOPLE[who(guild)].user.id;
  return rows
    .filter((t) => {
      if (args.type && args.type !== "all" && args.type !== t.type) return false;
      if (q && !t.opener_name.toLowerCase().includes(q) && q !== t.opener_id && q !== String(t.number) && q !== "#" + t.number)
        return false;
      if (view === "member") return t.opener_id === args.member && t.number !== args.except;
      if (view !== t.status) return false;
      if (view === "open")
        return (
          !args.show ||
          args.show === "all" ||
          args.show === mark(t) ||
          (args.show === "mine" && t.claimed_by === actor) ||
          (args.show === "unclaimed" && !t.claimed_by)
        );
      const when = args.when;
      const since = when === "today" ? Math.floor(now / DAY) * DAY : when === "7d" ? now - 7 * DAY : when === "30d" ? now - 30 * DAY : 0;
      return (
        t.closed_at >= since && (!args.rating || args.rating === "all" || (t.rating > 0 && (args.rating === "rated" || t.rating <= 2)))
      );
    })
    .sort((a, b) => {
      if (view === "member") return b.opened_at - a.opened_at || b.number - a.number;
      if (view === "closed") return b.closed_at - a.closed_at || b.number - a.number;
      return (
        Number(mark(b) === "staff") - Number(mark(a) === "staff") ||
        Number(!!a.claimed_by) - Number(!!b.claimed_by) ||
        b.priority - a.priority ||
        a.last_at - b.last_at ||
        a.number - b.number
      );
    });
}
async function pages(guild: string, args: Args, allPages = false) {
  const { rows, now } = await board(),
    matches = expected(rows.get(guild)!, args, guild, now);
  const last = Math.max(1, Math.ceil(matches.length / LIMIT));
  const pages = allPages ? [1, Math.ceil(last / 2), last, last + 1] : [1];
  for (const page of new Set(pages)) {
    const got = await fetch(guild, "tickets", { ...args, page, limit: LIMIT });
    assert.equal(got.total, matches.length, JSON.stringify(args));
    assert.deepEqual(
      got.rows.map((r: Args) => [r.number, r.name, r.opener_id, r.type_name]),
      matches
        .slice((page - 1) * LIMIT, page * LIMIT)
        .map((t) => [t.number, t.opener_name, t.opener_id, t.type === "partner" ? PAGE.typeRemoved(t.type_name) : t.type_name]),
    );
  }
}
test("each large list pages through exact totals in order, including its last and empty following page", options, async () => {
  const { rows, now } = await board();
  for (const guild of [G, B]) {
    const member = { view: "member", member: memberId(0), except: 53 };
    for (const args of [{ view: "open" }, { view: "closed" }, member]) {
      await pages(guild, args, true);
      const first = await fetch(guild, "tickets", { ...args, page: 1, limit: LIMIT });
      assert.deepEqual(await fetch(guild, "tickets", { ...args, page: 1, limit: 200 }), first);
    }
    const others = expected(rows.get(guild)!, member, guild, now);
    const open = others.filter((t) => t.status === "open").length;
    const window = await fetch(guild, "ticket", { number: member.except });
    assert.equal(window.others_line, PAGE.othersLine(open, others.length - open));
  }
});

test("Settings reads only the viewer while Who's pinged checks the first 3 of each type's 10 listed people", options, async (t) => {
  const rig = await fresh(t);
  settings(rig, base);
  const listed = Array.from({ length: 30 }, (_, i) => {
    const id = memberId(i), type = TICKET_TYPES[i % TICKET_TYPES.length]!.id;
    rig.roles.set(id, new Set(i % 4 === 0 ? [TEAM] : i % 4 === 1 ? [REPORT] : []));
    rig.exec("insert into tickets_pings (guild_id, user_id, type) values (?, ?, ?)", G, id, type);
    return { id, type };
  });
  const setup = await data(rig, "overview", { part: "setup" });
  const config = answer(setup);
  assert.deepEqual(calls(setup, "fetchMember").map((c) => c.args), [[G, ADA.id]]);
  assert.ok(!Object.hasOwn(config, "pinged_types"));
  for (const type of config.types) assert.ok(!Object.hasOwn(type, "pinged"));

  // A live page reads the fold again on every refresh once it's opened, so it checks only the first 3 a type (security
  // ruling 26): those of them pinged now, then how many more are on the list.
  const run = await data(rig, "overview", { part: "pinged" });
  const checked = TICKET_TYPES.flatMap((type) => listed.filter((person) => person.type === type.id).slice(0, 3));
  assert.deepEqual(answer(run), {
    pinged_types: TICKET_TYPES.map((type) => {
      const role = type.id === "report" ? REPORT : TEAM, ofType = listed.filter((person) => person.type === type.id);
      const ids = ofType.slice(0, 3).filter((person) => rig.roles.get(person.id)!.has(role));
      return { id: type.id, type: type.emoji + " " + type.name, pinged: PAGE.pingedMore(ids.map(({ id }) => `<@${id}>`).join(" "), ofType.length - 3) };
    }),
  });
  assert.deepEqual(calls(run, "fetchMember").map((c) => c.args[1]).sort(), checked.map((person) => person.id).sort());
  // Nine member reads and the server lookup for the owner's staff check: nothing else asks Discord.
  assert.deepEqual(run.calls.filter((c) => c.method !== "fetchMember").map((c) => c.method), ["getServer"]);
});
test("name, id, ticket number, percent and underscore searches use the literal text in their own server", options, async () => {
  await board();
  for (const guild of [G, B])
    for (const view of ["open", "closed", "member"]) {
      const member = view === "member" ? { member: memberId(0) } : {};
      for (const q of ["Maple", memberId(0), "#53", "53", "%", "_", "South", "North", "no matching badge"]) {
        await pages(guild, { view, ...member, q });
      }
    }
});
test("all open, closed and member filters return the exact matching rows and totals", options, async () => {
  await board();
  for (const type of ["all", ...TICKET_TYPES.map((t) => t.id)]) {
    for (const show of ["all", "staff", "unclaimed", "mine", "member", "closing"]) await pages(G, { view: "open", type, show });
    for (const when of ["all", "today", "7d", "30d"])
      for (const rating of ["all", "rated", "low"]) await pages(G, { view: "closed", when, type, rating });
    await pages(G, { view: "member", member: memberId(0), except: 53, type });
  }
});

// Counts use the whole period. Durations and staff use the newest 5,000 qualifying numbers in that period.
/** A period's stats as statsOf makes them: `keep` the types counted (every type when left out), sampled after the newest 5,000. */
function period(all: SeedRow[], since: number, keep: (t: SeedRow) => boolean = () => true) {
  const inPeriod = (t: SeedRow) => t.status === "open" || t.opened_at >= since || t.closed_at >= since;
  const closed = (t: SeedRow) => t.status === "closed" && t.closed_at >= since;
  const sample = all
    .filter(inPeriod)
    .sort((a, b) => b.number - a.number)
    .slice(0, 5000)
    .filter(keep);
  const rows = all.filter(keep);
  const firsts = sample
    .filter((t) => t.opened_at >= since && t.first_reply_at)
    .map((t) => t.first_reply_at - t.opened_at)
    .sort((a, b) => a - b);
  const times = sample
    .filter(closed)
    .map((t) => t.closed_at - t.opened_at)
    .sort((a, b) => a - b);
  const staff = new Map<string, { id: string; user_id: string; helped: number; closed: number; stars: number[] }>();
  function person(id: string) {
    if (!staff.has(id)) staff.set(id, { id, user_id: id, helped: 0, closed: 0, stars: [] });
    return staff.get(id)!;
  }
  for (const t of sample) {
    for (const id of JSON.parse(t.helpers)) person(id).helped++;
    if (closed(t) && t.closed_by) person(t.closed_by).closed++;
    const credited = t.claimed_by || t.first_reply_by;
    if (t.rating > 0 && credited) person(credited).stars.push(t.rating);
  }
  const rating = (stars: number[]) =>
    stars.length ? PAGE.ratingCell((stars.reduce((a, b) => a + b, 0) / stars.length).toFixed(1), stars.length) : PAGE.noRating;
  const quantile = (v: number[], p: number) => v[Math.ceil(v.length * p) - 1];
  return {
    opened: rows.filter((t) => t.opened_at >= since).length,
    closed: rows.filter(closed).length,
    rating: rating(rows.filter((t) => closed(t) && t.rating > 0).map((t) => t.rating)),
    first_half: quantile(firsts, 0.5),
    first_most: quantile(firsts, 0.9),
    close_half: quantile(times, 0.5),
    staff: [...staff.values()]
      .sort((a, b) => b.helped - a.helped || b.closed - a.closed)
      .map(({ stars, ...person }) => ({ ...person, rating: rating(stars) })),
  };
}
test("period counts include all tickets and sampled durations and staff use each period's own newest rows", options, async () => {
  const { rows, now } = await board();
  for (const guild of [G, B]) {
    const ours = rows.get(guild)!,
      got = await fetch(guild, "overview", { part: "stats" });
    assert.equal(got.cap_line, guild === G ? PAGE.capped : undefined);
    const periods = [7, 30, 0].map((days) => period(ours, days ? now - days * DAY : 0));
    assert.deepEqual(
      got.periods,
      periods.map(({ staff, ...p }, i) => ({
        ...p,
        id: ["7d", "30d", "all"][i],
        label: [PAGE.periods.week, PAGE.periods.month, PAGE.periods.all][i],
      })),
    );
    assert.deepEqual(got.staff, periods[1]!.staff);
    assert.equal(got.days.length, 30);
    const top = await fetch(guild, "overview", { part: "top" });
    assert.deepEqual(
      [top.open, top.waiting, top.unclaimed],
      ["all", "staff", "unclaimed"].map((show) => expected(ours, { view: "open", show }, guild, now).length),
    );
    // Stats' Open now, by type: every type of the bot in its order, with the queue's own Waiting on staff and Unclaimed.
    assert.deepEqual(
      got.by_type.slice(0, TICKET_TYPES.length).map((s: Args) => [s.id, s.open, s.waiting, s.unclaimed]),
      TICKET_TYPES.map((t) => [t.id, ...["all", "staff", "unclaimed"].map((show) => expected(ours, { view: "open", show, type: t.id }, guild, now).length)]),
    );
  }
});

test("above five thousand tickets the three Stats cards count the viewer's types as the page counts them, staff lines too", options, async () => {
  const { rows, now } = await board(),
    ours = rows.get(G)!;
  // The page counts every ticket, a removed type's too (the test above); /ticket queue's Stats the types the viewer
  // handles, from the same newest 5,000.
  const current = (t: SeedRow) => TICKET_TYPES.some((type) => type.id === t.type);
  const model = [7, 30, 0].map((days) => period(ours, days ? now - days * DAY : 0, current));
  await checkStatsCards(rig, { periods: model.map(({ staff, ...p }) => p), staff: model[1]!.staff }, ours.filter((t) => current(t) && t.status === "open").length);
  const queue = await rig.command("ticket queue");
  ok(queue);
  for (const days of [7, 30, 0]) {
    const run = await rig.click("tickets:q:stats:" + days, { messageId: rig.lastMessageId(queue) });
    ok(run);
    const lines = said(run)
      .split("\n")
      .filter((l) => l.includes(" · helped with "));
    const staff = period(ours, days ? now - days * DAY : 0, current).staff;
    assert.deepEqual(
      lines,
      staff.map((s) =>
        fillTemplate(TEXT.staffLine, {
          staff: "<@" + s.id + ">",
          helped: s.helped,
          closed: s.closed,
          stars: s.rating === PAGE.noRating ? "" : " · ★ " + s.rating.split(" ")[0],
        }),
      ),
    );
  }
});

test(
  "the longest ticket and fifty messages fit in separate answers and overlapping numbers open the correct channel",
  options,
  async () => {
    await board();
    for (const guild of [G, B]) {
      const window = await fetch(guild, "ticket", { number: 1 });
      assert.equal(window.channel_id, channelId(guild, 1));
      assert.deepEqual(
        window.answers.map((a: Args) => String(a.value).length),
        Array(5).fill(1000),
      );
      // The newest 15 of its 30 notes, each whole.
      assert.equal(window.notes_line, PAGE.notesMore(15, 30));
      assert.deepEqual(
        window.notes.map((a: Args) => String(a.text).length),
        Array(15).fill(1000),
      );
      const messages = await fetch(guild, "ticket", { number: 1, part: "messages" });
      assert.equal(messages.messages.length, 50);
      assert.equal(messages.messages_line, PAGE.messages(50));
      assert.ok(messages.messages.every((m: Args) => String(m.text).length <= 400));
      assert.equal(rig.runs.at(-1)!.calls[0]!.args[0], channelId(guild, 1));
    }
  },
);

test("JSON escaping in five long answers and thirty long notes still fits camel's response limit, the newest 15 notes shown", options, async () => {
  await board();
  // Number two is otherwise unused by the window tests. Quotes and backslashes each double in serialized JSON.
  const text = '"\\'.repeat(500);
  rig.exec(
    "update tickets_tickets set answers=?, notes=? where guild_id=? and number=2",
    JSON.stringify(Array.from({ length: 5 }, (_, i) => ({ label: "Example " + i, value: text }))),
    JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ name: "Bo", by: BO.id, at: Date.now() - i * 60000, text }))),
    G,
  );
  const window = await fetch(G, "ticket", { number: 2 });
  // The newest 15 notes show, with a line saying how many there are.
  assert.deepEqual([window.answers.length, window.notes.length, window.notes_line], [5, 15, PAGE.notesMore(15, 30)]);
});
