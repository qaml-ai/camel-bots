// Counting's dashboard: its answers, the compiled page and form defaults, and reads that never create a count.
// Actions and permissions have their own files, as on moderation's dashboard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { PAGE } from "../templates/lib/counting/copy.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, PAGE_LIMITS, prunePage, resolvePath, type PageItemAccess, type PageNode, type PageProp } from "../src/shared/pages/tree.ts";
import { checkBotClean, IDS, TemplateRig, type Checked, type PageAs, type PagePerson, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
const options = { skip, timeout: 300_000 };
const opened: TemplateRig[] = [];
test.after(() => { for (const rig of opened) rig.close(); pool.close(); });
const GUILD = IDS.guildA, DAY = 86_400_000;
const ELI = "300000000000000007", FAY = "300000000000000008", GUS = "300000000000000009", HAL = "300000000000000010";
const DIRTY = `**[Cy](https://example.com)**\u202e\u2066\u200b\u0007 <@${IDS.ada}> <#${IDS.general}> <t:123:R> </count:123456789012345678> ${IDS.bo}`;
const EMPTY = {
  setup: true, current: 0, best: 0, saves: 0, people: 0, runs: 0, chasing: false, turns: true, resets: true,
  saves_setting: true, saves_locked: false, react: true, saves_on: true,
  next_line: "1 is next.", best_line: "Nobody has counted yet.", saves_line: "One per 100 numbers.",
  people_line: "Counted at least once.", record_line: "1 more to beat it.",
  saves_hint: "Every 100 numbers earns a save, 3 at most. A mistake uses one instead of starting again.",
  set_line: "It's at 0 now, so the next number is 1.",
};
type Answer = Record<string, any>;
type Counter = { user_id: string; name: string; counts: number; mistakes: number };
const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.reason}: ${run.outcome.error}\n${run.logs.join("\n")}`);

/** IDs belong only in link/key fields. All words a person reads must be plain, including names. */
function plain(value: unknown, key = "") {
  if (typeof value === "string") {
    if (["id", "user_id", "channel", "avatar"].includes(key)) return;
    assert.ok(value.trim(), `${key}: empty words`);
    assert.doesNotMatch(value, /<@|<#|<t:|<\/|\d{15,}|[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/, key);
    assert.doesNotMatch(value, /[*_`~|]|\[[^\]]*\]\([^)]*\)/, key);
  } else if (Array.isArray(value)) value.forEach(item => plain(item));
  else if (value && typeof value === "object") for (const [name, item] of Object.entries(value)) plain(item, name);
}

async function read(rig: TemplateRig, short: string, args: Record<string, unknown> = {}, who: PagePerson = "owner", as: PageAs = {}): Promise<Answer> {
  const name = `counting_${short}`, run = await rig.pageAs(who, "data", name, args, as);
  ok(run);
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[name]!.output!, run.outcome.result, Infinity), null, name);
  assert.deepEqual([run.calls, run.actions], [[], []], `${name}: reads cost no Discord calls`);
  assert.ok(run.sql.every(sql => /^\s*select\b/i.test(sql)), `${name}: no writes or migrations`);
  plain(run.outcome.result);
  return run.outcome.result as Answer;
}

async function start(channel = true) {
  const rig = await TemplateRig.start(["counting"], pool);
  opened.push(rig);
  const panel = await rig.command("settings");
  ok(panel);
  if (channel) ok(await rig.click("core:s:set:counting:channel", { messageId: rig.lastMessageId(panel), values: [IDS.general] }));
  return rig;
}

async function seed() {
  const rig = await start();
  const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: DIRTY };
  for (const [number, user] of [[1, ada], [2, bo], [3, cy], [9, bo], [1, ada], [2, cy]] as const) ok(await rig.message(String(number), { user }));
  for (const [id, name, counts, mistakes] of [[ELI, "Eli", 10, 2], [FAY, "Fay", 0, 4], [GUS, "Gus", 0, 0], [HAL, "Hal", 10, 0]] as const) {
    rig.exec("insert into counting_members (guild_id, user_id, name, counts, mistakes) values (?, ?, ?, ?, ?)", GUILD, id, name, counts, mistakes);
  }
  rig.exec("update counting_channels set saves = 2 where guild_id = ? and channel_id = ?", GUILD, IDS.general);
  return rig;
}
let seeding: Promise<TemplateRig> | undefined;
const board = () => seeding ??= seed();

async function compile() {
  const { files } = await assembleTemplate(["counting"]);
  const checked = await checkBotClean(files, { pool });
  const page = checked.pages?.find(found => found.id === "counting");
  assert.ok(page, `ui/counting.tsx: ${checked.problems.join("; ")}`);
  return { files, checked, page };
}
let compiling: ReturnType<typeof compile> | undefined;
const compiled = () => compiling ??= compile();
const lit = (prop: PageProp | undefined): unknown => prop && "lit" in prop ? prop.lit : undefined;
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
const accessOf = (checked: Checked): PageItemAccess => ({
  data: Object.fromEntries(Object.entries(checked.manifest!.ui!.data).map(([name, spec]) => [name, spec.access])),
  methods: Object.fromEntries(Object.entries(checked.manifest!.ui!.methods).map(([name, spec]) => [name, spec.access])),
});
const valueOf = (prop: PageProp | undefined, answers: unknown[]) => prop && "lit" in prop ? prop.lit
  : prop && "data" in prop ? resolvePath(answers[prop.data], prop.path) : undefined;

test("counting's page compiles without problems or warnings, with two fetches and three methods", options, async () => {
  const { checked, files, page } = await compiled();
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
  assert.deepEqual([page.access, lit(page.title)], ["guildAdmin", "Counting"]);
  assert.equal(page.refresh, "live");
  assert.equal(page.order, 31);
  assert.deepEqual(page.data.map(fetch => [fetch.name, Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, lit(value)]))]), [
    ["counting_overview", {}], ["counting_people", { order: "counts", page: 1, limit: 25 }],
  ]);
  assert.deepEqual([...page.methods].sort(), ["counting_channel", "counting_rule", "counting_set"]);
  const all = [...nodes(page.root)];
  assert.deepEqual(all.filter(node => node.t === "Tab").map(node => lit(node.p?.title)), ["Rules", "Counters", "Fix the count"]);
  assert.deepEqual(all.filter(node => node.t === "Switch").map(node => lit(node.p?.label)), ["Take turns", "A wrong number starts again from 1", "Saves", "React to right numbers"]);
  assert.equal(all.filter(node => node.t === "Form").length, 2);
  assert.equal(all.filter(node => node.t === "Field").length, 3);
  for (const form of all.filter(node => node.t === "Form")) {
    assert.equal(lit(form.p?.action), "counting_channel");
    const field = (form.c ?? []).filter(isPageNode).find(node => node.t === "Field")!;
    assert.deepEqual([lit(field.p?.name), lit(field.p?.type), lit(field.p?.channelTypes), lit(field.p?.required), field.p?.default],
      ["counting_channel", "channel", ["text"], true, undefined]);
    assert.equal(jsonValueProblem(checked.manifest!.ui!.methods.counting_channel!.input, { counting_channel: IDS.general }), null);
  }
  for (const node of all.filter(node => node.t === "Button" || node.t === "Switch")) {
    const name = String(lit(node.p?.action)), prop = node.p?.args;
    const args = prop && "args" in prop ? Object.fromEntries(Object.entries(prop.args).map(([key, value]) => [key, lit(value)])) : {};
    // The Set button supplies its Field below; Switch supplies on, and the two shortcut buttons are complete.
    if (node.t === "Switch") for (const on of [false, true]) assert.equal(jsonValueProblem(checked.manifest!.ui!.methods[name]!.input, { ...args, on }), null);
    else if (Object.keys(args).length) assert.equal(jsonValueProblem(checked.manifest!.ui!.methods[name]!.input, args), null);
  }
  const off = all.find(node => node.t === "Button" && lit(node.p?.label) === "Turn counting off");
  assert.ok(off);
  assert.deepEqual([lit(off.p?.action), off.p?.args], ["counting_channel", { args: { off: { lit: true } } }]);
  const table = all.find(node => node.t === "Table")!;
  assert.equal(lit(table.p?.limit), 25);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= PAGE_LIMITS.treeBytes);
  assert.ok(Buffer.byteLength(files["ui/counting.tsx"]!) <= PAGE_LIMITS.sourceBytes);
});

test("picker fields, multiple fields and field lists all have counting-prefixed names", options, async () => {
  const { page } = await compiled();
  const pickerTypes = new Set(["channel", "role", "member", "date", "datetime", "duration", "time", "color", "emoji"]);
  for (const node of nodes(page.root)) {
    if (node.t === "FieldList" || (node.t === "Field" && (pickerTypes.has(String(lit(node.p?.type))) || node.p?.multiple !== undefined))) {
      assert.match(String(lit(node.p?.name)), /^counting_/, `${node.t} ${lit(node.p?.name)} must use its module prefix`);
    }
  }
});

test("the problem section is hidden when problem_line is absent", options, async () => {
  const { page } = await compiled();
  const section = [...nodes(page.root)].find(node => node.t === "Section" && lit(node.p?.title) === "Something needs fixing");
  assert.ok(section);
  const overview = page.data.findIndex(fetch => fetch.name === "counting_overview");
  assert.deepEqual(section.p?.when, { data: overview, path: ["problem_line"] });
  const answers = page.data.map(fetch => fetch.name === "counting_overview" ? EMPTY : { rows: [], total: 0 });
  assert.equal(valueOf(section.p?.when, answers), undefined);
});

test("a member gets no page; the manager and owner retain every fetch and action", options, async () => {
  const { checked, page } = await compiled(), access = accessOf(checked);
  assert.deepEqual(Object.values(access.data!), ["guildAdmin", "guildAdmin"]);
  assert.deepEqual(Object.values(access.methods!), Array(3).fill("guildAdmin"));
  assert.equal(prunePage(page, "member", access), null);
  for (const rights of ["guildAdmin", "owner"] as const) {
    const kept = prunePage(page, rights, access);
    assert.ok(kept);
    assert.deepEqual([kept.data, kept.methods], [page.data, page.methods]);
    assert.equal([...nodes(kept.root)].filter(node => node.t === "Field").length, 3);
  }
});

test("a new server with no tables gets each empty, in its output schema, after one read and no writes", options, async () => {
  const rig = await TemplateRig.start(["counting"], pool);
  opened.push(rig);
  for (const [short, empty] of [["overview", EMPTY], ["people", { rows: [], total: 0 }]] as const) {
    assert.deepEqual(await read(rig, short), empty);
    assert.deepEqual(rig.runs.at(-1)!.sql, ["select module, count from core_migrations"]);
  }
});

test("overview after numbers, a mistake and a new run: every field, plain names and relative words", options, async () => {
  const rig = await board();
  rig.exec("update counting_channels set best_at = ?, last_at = ? where guild_id = ?", Date.now() - 3.5 * DAY, Date.now() - 5.5 * 60_000, GUILD);
  assert.deepEqual(await read(rig, "overview"), {
    ...EMPTY, setup: false, channel: IDS.general, current: 2, best: 3, saves: 2, people: 5, runs: 1, chasing: true,
    next_line: "3 is next.", best_line: "Reached 3 days ago.", record_line: "2 more to beat it.",
    last_line: "Last counted by Cy, 5 minutes ago.",
    set_line: "It's at 2 now, so the next number is 3.",
  });
});

test("people: each row's rank, clean name, default avatar and right fraction; mistakes-only members count here, zero rows do not", options, async () => {
  const rig = await board();
  const expected = [
    [ELI, "Eli", 10, 2], [HAL, "Hal", 10, 0], [IDS.cy, "Cy", 2, 0], [IDS.ada, "Ada", 2, 0], [IDS.bo, "Bo", 1, 1], [FAY, "Fay", 0, 4],
  ] as const; // The stored markdown name sorts before Ada; it is cleaned only for display.
  assert.deepEqual(await read(rig, "people"), { rows: expected.map(([id, name, counts, mistakes], index) => ({
    id, user_id: id, place: index + 1, name, avatar: `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(id) >> 22n) % 6n)}.png`,
    counts, mistakes, right: Math.round(100 * counts / (counts + mistakes)) / 100,
  })), total: 6 });
});

test("overview says the newest problem in PAGE words: never the stored detail", options, async () => {
  const rig = await start();
  const detail = `DO NOT SHOW: **Discord refused** <@${IDS.bo}> <t:123:R> </count:123456789012345678>`;
  rig.exec("insert into core_problems (guild, module, purpose, kind, detail, at) values (?, 'counting', 'counting-react', 'no_permission', ?, ?)", GUILD, detail, Date.now());
  let answer = await read(rig, "overview");
  assert.equal(answer.problem_line, PAGE.problems["counting-react"]);
  assert.doesNotMatch(JSON.stringify(answer), /DO NOT SHOW|Discord refused/);
  rig.exec("insert into core_problems (guild, module, purpose, kind, detail, at) values (?, 'counting', 'other-thing', 'other', ?, ?)", GUILD, detail, Date.now() + 1000);
  answer = await read(rig, "overview");
  assert.equal(answer.problem_line, PAGE.problemOther);
  assert.doesNotMatch(JSON.stringify(answer), /DO NOT SHOW|Discord refused/);
});

test("with a channel set but no counting row, all reads leave counting_channels empty", options, async () => {
  const rig = await start(false);
  assert.deepEqual(await read(rig, "overview"), EMPTY, "a migrated server with no channel has the same empty overview");
  rig.exec("insert into core_settings (guild, module, value) values (?, 'counting', ?)", GUILD, JSON.stringify({ channel: IDS.general }));
  for (const who of ["owner", "manager"] as const) for (const preview of [false, true]) {
    assert.deepEqual(await read(rig, "overview", {}, who, { preview }), { ...EMPTY, setup: false, channel: IDS.general });
    assert.deepEqual(await read(rig, "people", {}, who, { preview }), { rows: [], total: 0 });
    assert.deepEqual(rig.query("select * from counting_channels"), [], "findChannel must not insert");
  }
});

test("rule flags describe ignored mistakes, locked saves and a run that has reached its best", options, async () => {
  const rig = await start();
  rig.exec("update core_settings set value = ? where guild = ? and module = 'counting'", JSON.stringify({ channel: IDS.general, twice: true, onMistake: "ignore", saves: true, react: false }), GUILD);
  rig.exec("update counting_channels set current = 1234, best = 1234, best_at = ? where guild_id = ?", Date.now(), GUILD);
  const answer = await read(rig, "overview");
  assert.deepEqual([answer.turns, answer.resets, answer.saves_setting, answer.saves_locked, answer.saves_on, answer.react, answer.chasing], [false, false, true, true, false, false, false]);
  assert.equal(answer.saves_hint, "Saves only work when a wrong number starts again.");
  assert.equal(answer.next_line, "1,235 is next.");
  assert.equal(answer.set_line, "It's at 1,234 now, so the next number is 1,235.");
  assert.equal(answer.record_line, "1 more to beat it.");
  assert.equal(answer.best_line, "Reached just now.");
  assert.equal("last_line" in answer, false);
});

test("people searches take percent, underscore, backslash and SQL-looking words literally; both sorts page with places", options, async () => {
  const rig = await start();
  const names = ["Same", "Same", "Ada", "Fay", "100%", "100X", "under_score", "underXscore", "back\\slash", "x' OR 1=1 --", "Nobody"];
  const seeded = names.map((name, index) => ({ user_id: String(310000000000000000n + BigInt(index)), name, counts: index === 10 ? 0 : index % 3, mistakes: index === 10 ? 0 : 10 - index }));
  for (const row of seeded) rig.exec("insert into counting_members (guild_id, user_id, name, counts, mistakes) values (?, ?, ?, ?, ?)", GUILD, row.user_id, row.name, row.counts, row.mistakes);
  for (const order of ["counts", "mistakes"] as const) for (const q of ["", "same", "%", "_", "\\", "' OR 1=1 --", "No match", "  Ada  "]) {
    const expected = seeded.filter(row => row.counts + row.mistakes > 0 && row.name.toLowerCase().includes(q.trim().toLowerCase()))
      .sort((a, b) => b[order] - a[order] || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.user_id < b.user_id ? -1 : 1));
    // The place is the real rank among all counters in this sort, also while searching.
    const ranked = seeded.filter(row => row.counts + row.mistakes > 0)
      .sort((a, b) => b[order] - a[order] || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.user_id < b.user_id ? -1 : 1));
    for (let page = 1; page <= Math.ceil(expected.length / 3) + 1; page++) {
      const answer = await read(rig, "people", { order, q, page, limit: 3 });
      assert.equal(answer.total, expected.length);
      assert.deepEqual(answer.rows.map((row: Answer) => [row.id, row.place]), expected.slice((page - 1) * 3, page * 3).map(row => [row.user_id, ranked.indexOf(row) + 1]));
    }
  }
  const raw = rig.query<Counter>("select user_id, name, counts, mistakes from counting_members where guild_id = ?", GUILD);
  assert.equal(raw.length, names.length, "SQL-looking searches changed nothing");
});

test("a name made only of markup, IDs and direction controls falls back to Member in the table and last-counter sentence", options, async () => {
  const rig = await start();
  const name = `**\u202e\u2066 <@${IDS.bo}> <#${IDS.general}> ${IDS.bo}**`;
  ok(await rig.message("1", { user: { id: IDS.bo, name } }));
  assert.equal((await read(rig, "people")).rows[0].name, "Member");
  assert.equal((await read(rig, "overview")).last_line, "Last counted by Member, just now.");
});

test("every compiled fetch answers live and in preview as owner and manager, with a current count as the form default; members get no answers", options, async () => {
  const { page, checked } = await compiled(), rig = await start();
  const all = [...nodes(page.root)], field = all.find(node => node.t === "Field" && lit(node.p?.name) === "number")!;
  assert.deepEqual([lit(field.p?.min), lit(field.p?.max), lit(field.p?.required)], [0, 10_000_000, true]);
  for (const current of [0, 1234, 7]) {
    rig.exec("update counting_channels set current = ?, best = 1234 where guild_id = ?", current, GUILD);
    for (const who of ["owner", "manager"] as const) for (const preview of [false, true]) {
      const answers: unknown[] = [];
      for (const fetch of page.data) {
        const args = Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, valueOf(value, answers)]));
        answers.push(await read(rig, fetch.name.slice("counting_".length), args, who, { preview }));
      }
      assert.equal(valueOf(field.p?.default, answers), current, `${who}, preview ${preview}: fresh form default`);
      assert.equal(jsonValueProblem(checked.manifest!.ui!.methods.counting_set!.input, { number: valueOf(field.p?.default, answers) }), null);
      const text = all.filter(node => node.t === "Text").flatMap(node => (node.c ?? []).filter(child => !isPageNode(child)).map(child => valueOf(child as PageProp, answers)));
      assert.ok(text.includes(`It's at ${current.toLocaleString("en-US")} now, so the next number is ${(current + 1).toLocaleString("en-US")}.`));
    }
  }
  for (const preview of [false, true]) for (const fetch of page.data) {
    const args = Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, lit(value)]));
    const run = await rig.pageAs("member", "data", fetch.name, args, { preview });
    assert.deepEqual([run.outcome.ok, run.outcome.reason, run.calls, run.sql], [false, "request", [], []]);
  }
});

test("Right answers is floored: 999 right of 1,000 is 99%, and 100% only when there are no mistakes", options, async () => {
  const rig = await start();
  for (const [id, name, counts, mistakes] of [[ELI, "Eli", 999, 1], [FAY, "Fay", 1000, 0], [GUS, "Gus", 199, 1], [HAL, "Hal", 7, 3]] as const) {
    rig.exec("insert into counting_members (guild_id, user_id, name, counts, mistakes) values (?, ?, ?, ?, ?)", GUILD, id, name, counts, mistakes);
  }
  const rows = (await read(rig, "people", { order: "counts" })).rows as Array<{ name: string; right: number }>;
  assert.deepEqual(Object.fromEntries(rows.map(row => [row.name, row.right])), { Eli: 0.99, Fay: 1, Gus: 0.99, Hal: 0.7 });
});
