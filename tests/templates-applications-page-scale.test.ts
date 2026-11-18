// Both guilds deliberately share one database, application numbers and member ids.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { PAGE_LIMITS } from "../src/shared/pages/tree.ts";
import { IDS, TemplateRig } from "./template-harness.ts";
import { DAY, G, doneOf, ok, pageAs, pool, skip, type Args, type Row } from "./templates-applications-rig.ts";
import { PAGE } from "../templates/lib/applications/copy.ts";
import type { Question } from "../templates/lib/applications/positions.ts";

const options = { skip, timeout: 600_000 };
const B = IDS.guildB, countA = 5000, countB = 300, members = 2000;
const statuses = ["waiting", "accepted", "denied", "interview", "withdrawn", "drafting", "cancelled", "expired"] as const;
const uid = (n: number) => String(520000000000000000n + BigInt(n));
const mark = (g: string) => g === G ? "North" : "South";
type Stored = Record<string, string | number | null>;
function insert(rig: TemplateRig, guild: string, table: string, rows: Stored[], batch = 400) {
  const keys = Object.keys(rows[0]!);
  const sql = `insert into applications_${table} (${keys.join(",")}) select ${keys.map(k => `json_extract(value,'$.${k}')`).join(",")} from json_each(?)`;
  for (let i = 0; i < rows.length; i += batch) rig.execIn(guild, sql, JSON.stringify(rows.slice(i, i + batch)));
}

const posId = (i: number) => i === 0 ? "staff" : "team-" + i;
const memberOf = (n: number) => (n - 1) % members;
const positionOf = (n: number) => (n - 1) % 25;
function baseRow(guild: string, n: number, now: number) {
  const member = memberOf(n), p = positionOf(n), status = statuses[(n - 1) % statuses.length]!;
  const sent = !["drafting", "expired", "cancelled"].includes(status);
  const age = ((n * 19) % 390) * DAY + (2 + n % 12) * 3_600_000;
  return {
    guild_id: guild, number: n, position_id: posId(p), position_name: mark(guild) + " team " + p, user_id: uid(member),
    user_name: `${mark(guild)} ${member % 7 === 0 ? "Lark %_" : "Sage"} ${member}`, status, started_at: now - age - 480000, last_at: now - age,
    sent_at: sent ? now - age : null, decided_at: ["accepted", "denied", "withdrawn"].includes(status) ? now - age + 3600000 : null,
    reason: status === "denied" ? mark(guild) + " team is full." : ""
  };
}

async function fixture() {
  const { files, modules } = await assembleTemplate(["applications"]);
  files["bot.ts"] = botTs(modules, true, "bot");
  const rig = await TemplateRig.start(files, pool);
  opened = rig;
  const now = Date.now();
  for (const guild of [G, B]) {
    ok(await rig.message("hello", { guild }));
    const prefix = mark(guild);
    const questions: Question[] = Array.from({ length: 25 }, (_, i) => ({ id: "q" + i, kind: "long", text: `${prefix} example ${i + 1}?` }));
    const small = questions.slice(0, 1);
    const positions = Array.from({ length: 25 }, (_, p) => ({
      guild_id: guild, id: posId(p), sort: p, custom: JSON.stringify({
        name: prefix + " team " + p, emoji: "", description: "Take the next shift.", criteria: "Give an example.", questions: p === 0 ? questions : small
      })
    }));
    insert(rig, guild, "positions", positions);
    const rows = Array.from({ length: guild === G ? countA : countB }, (_, i) => {
      const r = baseRow(guild, i + 1, now);
      return { ...r, questions: JSON.stringify(positionOf(r.number) === 0 ? questions : small) };
    });
    insert(rig, guild, "apps", rows);
    const votes: Stored[] = [], notes: Stored[] = [];
    for (const r of rows.slice(0, 500).filter(r => r.sent_at && r.status !== "withdrawn")) {
      const n = r.number === 1 ? 25 : 2;
      for (let i = 0; i < n; i++) {
        votes.push({ guild_id: guild, number: r.number, user_id: uid(i + 2500), vote: i % 2 ? -1 : 1, at: now - 4000 + i });
        notes.push({ guild_id: guild, number: r.number, id: i + 1, user_id: uid(i + 2500), text: (prefix + " note " + (i + 1) + " ").padEnd(1000, "n"), at: now - 2000 + i });
      }
    }
    insert(rig, guild, "votes", votes);
    insert(rig, guild, "notes", notes);
    insert(rig, guild, "answers", questions.map((q, i) => ({
      guild_id: guild, number: 1, question_id: q.id,
      text: (prefix + " answer " + (i + 1) + " ").padEnd(4000, "x"), at: now - DAY
    })));
  }
  return { rig, now };
}
let opened: TemplateRig | undefined, settingUp: ReturnType<typeof fixture> | undefined;
const world = () => settingUp ??= fixture();
const times = new Map<string, { reads: number; ms: number; args: Args; guild: string }>();
test.after(() => {
  opened?.close();
  for (const [handler, slowest] of times) console.log({ applicationsHandler: handler, ...slowest });
});

async function timed(rig: TemplateRig, guild: string, name: string, args: Args = {}): Promise<Row> {
  const start = performance.now(), run = await pageAs(rig, guild === G ? "owner" : "otherServer", "data", name, args);
  const ms = performance.now() - start, was = times.get(name);
  times.set(name, { ...(was && was.ms > ms ? was : { ms, args, guild }), reads: (was?.reads ?? 0) + 1 });
  ok(run);
  assert.ok(ms < 5000, `${name} ${JSON.stringify(args)} took ${ms} ms`);
  const json = JSON.stringify(run.outcome.result);
  assert.ok(json.length < PAGE_LIMITS.resultCharacters, `${name}: ${json.length}`);
  assert.ok(!json.includes(guild === G ? "South" : "North"), "another server's text escaped");
  return run.outcome.result as Row;
}

test("Five thousand applications page to the end with independent totals, orders, filters and searches", options, async () => {
  const { rig, now } = await world();
  for (const guild of [G, B]) {
    const all = Array.from({ length: guild === G ? countA : countB }, (_, i) => baseRow(guild, i + 1, now)).filter(r => r.sent_at !== null)
      .sort((a, b) => b.sent_at! - a.sent_at! || b.number - a.number);
    const open = all.filter(r => r.status === "waiting" || r.status === "interview");
    const check = async (args: Args, expected: typeof all, exhaust = false) => {
      for (let page = 1; page <= (exhaust ? Math.ceil(expected.length / 25) + 1 : 1); page++) {
        const answer = await timed(rig, guild, "list", { ...args, page, limit: 25 });
        assert.equal(answer.total, expected.length, JSON.stringify(args));
        const slice = expected.slice((page - 1) * 25, page * 25);
        assert.deepEqual(answer.rows.map((r: Row) => [r.number, r.name, r.user_id, r.position]), slice.map(r => [r.number, r.user_name, r.user_id, r.position_name]));
      }
    };
    await check({ view: "history" }, all, true);
    for (const order of ["oldest", "newest"]) for (const show of ["open", "waiting", "interview"]) {
      const selected = open.filter(r => show === "open" || r.status === show);
      await check({ view: "waiting", order, show }, order === "oldest" ? selected.reverse() : selected, show === "open");
    }
    for (const outcome of ["open", "accepted", "denied", "withdrawn"]) await check({ view: "history", outcome }, outcome === "open" ? open : all.filter(r => r.status === outcome));
    for (const days of [30, 90, 365]) await check({ view: "history", when: days === 365 ? "year" : days + "d" }, all.filter(r => r.sent_at! >= now - days * DAY));
    for (let p = 0; p < 25; p++) {
      const position = posId(p);
      await check({ view: "history", position }, all.filter(r => r.position_id === position));
      await check({ view: "waiting", position }, open.filter(r => r.position_id === position).reverse());
    }
    for (const q of ["lArK", "%_", "#12", "12", uid(0), "absent"]) {
      const matches = (r: typeof all[number]) => r.user_name.toLowerCase().includes(q.toLowerCase()) || r.user_id === q || String(r.number) === q.replace(/^#/, "");
      await check({ view: "history", q }, all.filter(matches));
      await check({ view: "waiting", q }, open.filter(matches).reverse());
    }
    const overview = await timed(rig, guild, "overview");
    assert.equal(overview.waiting, open.length);
    assert.equal(overview.accepted, all.filter(r => r.status === "accepted" && r.decided_at! >= now - 30 * DAY).length);
    assert.equal(overview.positions.length, 25);
    const setup = await timed(rig, guild, "setup");
    assert.equal(setup.positions.length, 25);
    assert.equal(setup.full_line, PAGE.full);
    const detail = await timed(rig, guild, "setup", { position: "staff" });
    assert.equal(detail.questions.length, 25);
    assert.equal(detail.position.questions_full, true);
  }
});

test("Waiting and History offer All and the first 24 positions, and search finds the last position's applications", options, async () => {
  const { rig, now } = await world();
  const expected = [{ label: PAGE.allPositions, value: "all" }, ...Array.from({ length: PAGE_LIMITS.filterChoices - 1 },
    (_, i) => ({ label: "North team " + i, value: posId(i) }))];
  const applicant = baseRow(G, 1025, now);
  assert.equal(applicant.position_id, posId(24));
  for (const view of ["waiting", "history"]) {
    const list = await timed(rig, G, "list", { view });
    assert.deepEqual(list.positions, expected);
    for (const q of [applicant.user_name, "#" + applicant.number]) {
      const { rows } = await timed(rig, G, "list", { view, q });
      assert.ok(rows.some((r: Row) => r.number === applicant.number && r.position === applicant.position_name), q);
    }
  }
});

test("The largest application window pages all 25 full answers, voters and thousand-character notes", options, async () => {
  const { rig } = await world();
  for (const guild of [G, B]) {
    const head = await timed(rig, guild, "app", { app: 1 });
    assert.deepEqual(head.voters.map((r: Row) => [r.user_id, r.tag]), Array.from({ length: 25 }, (_, i) => [uid(2500 + i), i % 2 ? PAGE.voteAgainst : PAGE.voteFor]));
    for (const part of ["answers", "notes"]) {
      const rows: Row[] = [];
      for (let page = 1; page <= 4; page++) {
        const result = await timed(rig, guild, "app", { app: 1, part, page, limit: 10 });
        assert.equal(result.total, 25);
        assert.equal(result.rows.length, [10, 10, 5, 0][page - 1]);
        rows.push(...result.rows);
      }
      for (const [i, r] of rows.entries()) {
        if (part === "answers") {
          assert.equal(r.id, "q" + i);
          assert.equal(r.answer, (mark(guild) + " answer " + (i + 1) + " ").padEnd(4000, "x"));
        } else {
          assert.equal(r.id, String(25 - i));
          assert.equal(r.text, (mark(guild) + " note " + (25 - i) + " ").padEnd(1000, "n"));
        }
      }
    }
  }
});

test("A full answers page fits the serialized limit when answers contain quotes and backslashes", options, async () => {
  const { rig, now } = await world(), app = 26; // Another Staff application with 25 questions.
  const escaped = '"\\'.repeat(2000), ordinary = "x".repeat(4000);
  const atLimit = "x".repeat(3002) + "\\".repeat(998);
  assert.equal(JSON.stringify(atLimit).length, 5000);
  const answers = Array.from({ length: 25 }, (_, i) => ({
    guild_id: G, number: app, question_id: "q" + i, text: i === 10 ? ordinary : i === 11 ? atLimit : escaped, at: now
  }));
  insert(rig, G, "answers", answers, 10);
  const ids: string[] = [];
  for (let page = 1; page <= 3; page++) {
    const answer = await timed(rig, G, "app", { app, part: "answers", page, limit: 10 });
    assert.equal(answer.total, 25);
    assert.equal(answer.rows.length, page === 3 ? 5 : 10);
    for (const row of answer.rows) {
      const input = answers[ids.length]!.text;
      if (input === escaped) {
        assert.match(row.answer, /^.+…$/u);
        assert.ok(escaped.startsWith(row.answer.slice(0, -1)));
        assert.ok(JSON.stringify(row.answer).length < 5000);
      } else assert.equal(row.answer, input);
      ids.push(row.id);
    }
  }
  assert.deepEqual(ids, answers.map(a => a.question_id));
});

test("A full position window keeps whole choice lists that fit its JSON budget", options, async () => {
  const { rig } = await world(), position = posId(24);
  const select = "select custom,updated_at from applications_positions where guild_id=? and id=?";
  const [original] = rig.queryIn<{ custom: string; updated_at: number }>(B, select, B, position);
  const update = "update applications_positions set custom=? where guild_id=? and id=?";
  try {
    // Old positions may have longer choices, hints and good answers. Quotes and backslashes cost extra in JSON.
    for (const [width, fill] of [[40, "x"], [100, "x"], [40, '"\\']] as const) {
      const choices = Array.from({ length: 25 }, (_, i) => String(i + 1).padEnd(width, fill));
      const text = "Pick a shift".padEnd(200, "?"), help = "h".repeat(100), good = "g".repeat(300);
      const questions: Question[] = Array.from({ length: 25 }, (_, i) => ({
        id: "q" + i, text, kind: "one", choices, help: fill === "x" ? help : help + "h", good: fill === "x" ? good : good + "g",
      }));
      rig.execIn(B, update, JSON.stringify({ ...JSON.parse(original.custom), questions }), B, position);
      const detail = await timed(rig, B, "setup", { position });
      const size = JSON.stringify(detail).length;
      assert.ok(size < 60_000, `${size} characters with ${width}-character choices`);
      assert.equal(detail.questions.length, 25);
      const kept = detail.questions.filter((q: Row) => q.choices.length).length;
      if (width === 40 && fill === "x") assert.equal(kept, 25);
      else assert.ok(kept > 0 && kept < 25);
      for (const [i, q] of detail.questions.entries()) {
        assert.deepEqual([q.id, q.text, q.choices], ["q" + i, text, i < kept ? choices : []]);
        assert.deepEqual([q.help, q.good], fill === "x" ? [help, good] : [help.slice(0, 99) + "…", good.slice(0, 299) + "…"]);
      }
      if (width === 100) {
        const omitted = detail.questions[kept];
        const edited = await pageAs(rig, "otherServer", "method", "position", {
          action: "q-edit", position, question: omitted.id, text: "Which weekend shift?", applications_choices: omitted.choices,
        });
        assert.equal(doneOf(edited), PAGE.done.questionSaved);
        const [saved] = rig.queryIn<{ custom: string }>(B, select, B, position);
        const question = JSON.parse(saved.custom).questions[kept];
        assert.deepEqual([question.id, question.text, question.choices], [omitted.id, "Which weekend shift?", choices]);
      }
    }
  } finally {
    rig.execIn(B, "update applications_positions set custom=?,updated_at=? where guild_id=? and id=?", original.custom, original.updated_at, B, position);
  }
});
