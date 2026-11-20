// Dice's compiled page, its seeded reads and the words shared with Discord replies.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { isPageNode, PAGE_LIMITS, prunePage, type PageItemAccess, type PageNode, type PageProp } from "../src/shared/pages/tree.ts";
import { checkBotClean, unacknowledged } from "./template-harness.ts";
import { DATA, DAY, EMPTY, HELP, NO_PLAYERS, NO_ROLLS, NOTHING, diceFiles, diceRig, ok, read, reply, seedRig, type List, type Overview, type PersonRow, type RollRow } from "./templates-dice-page-rig.ts";
import { COPY, PAGE } from "../templates/lib/dice/copy.ts";
import { escapeMarkdown, localDate } from "../templates/lib/core/index.ts";
import { avatarFor, type Logged } from "../templates/lib/dice/store.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
const options = { skip, timeout: 300_000 };
const lit = (prop: PageProp | undefined): unknown => prop && "lit" in prop ? prop.lit : undefined;
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}

async function compile() {
  const { files } = await assembleTemplate(["dice"]);
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
  const page = checked.pages?.find(page => page.id === "dice");
  assert.ok(page, "the bot has its dice page");
  return { files, checked, page };
}
let compiling: ReturnType<typeof compile> | undefined;
const compiled = () => compiling ??= compile();

test("dice alone and the games combo check cleanly and both have the dice page", options, async () => {
  await compiled();
  const checked = await checkBotClean(await diceFiles(["games"]), { pool });
  // The games combo holds trivia, whose one member method is acknowledged in MEMBER_METHODS.
  assert.deepEqual([checked.problems, unacknowledged(checked.warnings)], [[], []]);
  assert.ok(checked.pages?.some(page => page.id === "dice"));
});

test("the compiled dice page: 35 parts, three fetches in order, three methods and its byte budgets", options, async () => {
  const { files, checked, page } = await compiled();
  assert.deepEqual([lit(page.title), page.access, page.order], ["Dice", "guildAdmin", 32]);
  assert.deepEqual(page.data.map(fetch => [fetch.name, Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, "lit" in value ? value.lit : value]))]), [
    ["dice_overview", {}], ["dice_rolls", { show: "all", page: 1, limit: 25 }], ["dice_people", { page: 1, limit: 25 }],
  ]);
  assert.deepEqual([...page.methods].sort(), ["dice_clear", "dice_save", "dice_try"]);
  const parts: Record<string, number> = {};
  for (const node of nodes(page.root)) parts[node.t] = (parts[node.t] ?? 0) + 1;
  assert.deepEqual(parts, { Page: 1, Section: 5, Stat: 4, Tabs: 1, Tab: 3, Text: 7, Form: 2, FieldList: 1, Field: 4, List: 1, Person: 1, Tag: 1, Button: 1, Chart: 1, Table: 2 });
  const count = Object.values(parts).reduce((sum, n) => sum + n, 0);
  assert.equal(count, 35);
  const treeBytes = Buffer.byteLength(JSON.stringify(page)), sourceBytes = Buffer.byteLength(files["ui/dice.tsx"]!);
  assert.ok(treeBytes < PAGE_LIMITS.treeBytes && sourceBytes < PAGE_LIMITS.sourceBytes);
  console.log(JSON.stringify({ dicePage: { parts: count, fetches: page.data.length, methods: page.methods.length, treeBytes, sourceBytes } }));
  const ui = checked.manifest!.ui!;
  const access: PageItemAccess = { data: Object.fromEntries(Object.entries(ui.data).map(([name, entry]) => [name, entry.access])),
    methods: Object.fromEntries(Object.entries(ui.methods).map(([name, entry]) => [name, entry.access])) };
  assert.equal(prunePage(page, "member", access), null);
  for (const viewer of ["guildAdmin", "owner"] as const) {
    const kept = prunePage(page, viewer, access);
    assert.ok(kept);
    assert.deepEqual([kept.data.length, kept.methods.length], [3, 3]);
  }
});

test("before any event each read is its empty; after a pick it has the command help and still no history", options, async () => {
  const rig = await diceRig(undefined, undefined, pool);
  try {
    assert.deepEqual(await read(rig, "overview"), EMPTY);
    assert.deepEqual(await read(rig, "rolls"), NO_ROLLS); assert.deepEqual(await read(rig, "people"), NO_PLAYERS);
    ok(await rig.command("fun pick", { options: "tea, coffee" }));
    assert.deepEqual(await read(rig, "overview"), NOTHING);
    assert.deepEqual(await read(rig, "rolls"), NO_ROLLS); assert.deepEqual(await read(rig, "people"), NO_PLAYERS);
  } finally { rig.close(); }
});

test("the seeded server: exact week and month counts, saved order, history pages, filters, search and player order", options, async () => {
  const rig = await diceRig(undefined, undefined, pool);
  try {
    const seed = await seedRig(rig), now = Date.now(), today = localDate(now, "UTC"), month = today.slice(0, 7);
    const overview = await read<Overview>(rig, "overview");
    const dates = new Set(Array.from({ length: 7 }, (_, k) => localDate(now - k * DAY, "UTC")));
    const sum = (key: "r" | "n20" | "n1") => [...dates].reduce((n, date) => n + (seed.days[date]?.[key] ?? 0), 0);
    assert.deepEqual([overview.week, overview.n20, overview.n1], [sum("r"), sum("n20"), sum("n1")]);
    // What Clear roll history would delete: every entry kept since the last clear (it shows the button).
    assert.equal(overview.history, seed.entries.length);
    // Under the tiles while the natural 20s one counts any: the seed's last natural 20, by whom and how long ago.
    const lastTwenty = seed.entries.filter(entry => "x" in entry && entry.f === 20).at(-1);
    if (overview.n20 > 0) {
      assert.ok(lastTwenty);
      assert.match(overview.n20_line ?? "", new RegExp(`^${lastTwenty.n} rolled the last natural 20, (just now|\\d+ (minute|hour|day)s? ago)\\.$`));
    } else assert.equal(overview.n20_line, undefined);
    assert.equal(overview.saved_count, 25);
    assert.deepEqual(overview.saved, seed.saved.map(({ name, dice, note }) => ({ name, dice, ...(note ? { note } : {}) })));
    // The Table's rows: the same rolls in the same order, each with its name as id.
    assert.deepEqual((overview as Overview & { saved_rows: unknown }).saved_rows, seed.saved.map(({ name, dice, note }) => ({ id: name, name, dice, ...(note ? { note } : {}) })));
    assert.equal(overview.help_line, HELP);
    const days = Array.from({ length: Number(today.slice(8)) }, (_, i) => {
      const id = `${month}-${String(i + 1).padStart(2, "0")}`, day = seed.days[id] ?? { r: 0, n20: 0, n1: 0, c: 0 };
      return { id, day: String(i + 1), other: day.r - day.n20 - day.n1, n20: day.n20, n1: day.n1 };
    });
    assert.deepEqual(overview.days, days);
    const kept = seed.entries.slice(-200).reverse();
    const rowOf = (entry: Logged): RollRow => ({ id: String(entry.i), name: entry.n, avatar: avatarFor(entry.u, seed.players[month]?.[entry.u]?.a), at: entry.at,
      what: "c" in entry ? `Flipped a coin. **${entry.c === "h" ? "Heads" : "Tails"}**.` : entry.s ? `Rolled **${escapeMarkdown(entry.s)}** (${entry.x}) and got **${entry.t}**.`
        : `Rolled ${entry.x === "d20" ? "a d20" : entry.x} and got **${entry.t}**.`,
      ...("x" in entry && entry.f === 20 ? { tag: "Natural 20", tone: "success" } : "x" in entry && entry.f === 1 ? { tag: "Natural 1", tone: "warning" } : {}) });
    const all: RollRow[] = [];
    for (let page = 1; page <= 8; page++) {
      const found = await read<List<RollRow>>(rig, "rolls", { page, limit: 25 });
      assert.deepEqual(found, { rows: kept.slice((page - 1) * 25, page * 25).map(rowOf), total: 200 });
      all.push(...found.rows);
    }
    assert.equal(new Set(all.map(row => row.id)).size, 200);
    assert.deepEqual(await read(rig, "rolls", { page: 9 }), { rows: [], total: 200 });
    for (const show of ["n20", "n1", "coin"] as const) {
      const entries = kept.filter(entry => show === "coin" ? "c" in entry : "x" in entry && entry.f === (show === "n20" ? 20 : 1));
      assert.ok(entries.length > 0, `the seed has ${show}`);
      assert.deepEqual(await read(rig, "rolls", { show, limit: 50 }), { rows: entries.slice(0, 50).map(rowOf), total: entries.length });
    }
    const saved = kept.find(entry => "x" in entry && entry.s);
    assert.ok(saved && "x" in saved && saved.s);
    for (const q of ["  ROWAN  ", saved.s, "2d6+3"]) {
      const needle = q.trim().toLowerCase();
      const entries = kept.filter(entry => [entry.n, ...("x" in entry ? [entry.x, entry.s ?? ""] : [])].some(text => text.toLowerCase().includes(needle)));
      assert.ok(entries.length > 0, q);
      assert.deepEqual(await read(rig, "rolls", { q, limit: 50 }), { rows: entries.slice(0, 50).map(rowOf), total: entries.length });
    }
    const players = Object.entries(seed.players[month] ?? {}).map(([id, p]) => ({ id, ...p }))
      .sort((a, b) => b.n20 - a.n20 || a.n1 - b.n1 || b.r - a.r || b.last - a.last || a.id.localeCompare(b.id));
    const rows = players.map(p => ({ id: p.id, name: p.n, avatar: avatarFor(p.id, p.a), rolls: p.r, n20: p.n20, n1: p.n1, last: p.last }));
    assert.deepEqual(await read<List<PersonRow>>(rig, "people"), { rows, total: rows.length });
    const needle = rows[0]!.name.toLowerCase(), matched = rows.filter(row => row.name.toLowerCase().includes(needle));
    assert.deepEqual(await read(rig, "people", { q: ` ${needle.toUpperCase()} ` }), { rows: matched, total: matched.length });
  } finally { rig.close(); }
});

test("live rolls and coin flips have the same totals and natural faces on Discord and the page", options, async () => {
  const rig = await diceRig(undefined, undefined, pool);
  try {
    const replies = [reply(await rig.command("fun roll", { dice: "2d6+3" })).content];
    for (let i = 0; i < 20; i++) replies.push(reply(await rig.command("fun roll", { dice: "d20" })).content);
    for (let i = 0; i < 3; i++) replies.push(reply(await rig.command("fun coinflip")).content);
    const history = await read<List<RollRow>>(rig, "rolls");
    assert.equal(history.total, 24);
    for (const [i, text] of replies.entries()) {
      const row = history.rows.find(row => row.id === String(i));
      assert.ok(row, text);
      if (i >= 21) assert.equal(row.what, `Flipped a coin. **${text.includes("Heads") ? "Heads" : "Tails"}**.`);
      else {
        const total = Number(/got \*\*(\d+)\*\*/.exec(text)?.[1]);
        assert.ok(Number.isInteger(total));
        assert.equal(row.what, `Rolled ${i === 0 ? "2d6+3" : "a d20"} and got **${total}**.`);
      }
      assert.deepEqual([row.tag, row.tone], text.endsWith(COPY.natural20) ? ["Natural 20", "success"] : text.endsWith(COPY.natural1) ? ["Natural 1", "warning"] : [undefined, undefined]);
    }
    const overview = await read<Overview>(rig, "overview");
    assert.equal(overview.week, 21);
    // A natural 20 among them: the line under the tiles says Ada rolled it, a moment ago.
    assert.equal(overview.n20_line, replies.some(text => text.endsWith(COPY.natural20)) ? "Ada rolled the last natural 20, just now." : undefined);
  } finally { rig.close(); }
});

test("every compiled fetch previews for owner and manager; camel turns a member away before calls or SQL", options, async () => {
  const { page } = await compiled(), rig = await diceRig(undefined, undefined, pool);
  try {
    await seedRig(rig);
    for (const fetch of page.data) {
      const args = Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, "lit" in value ? value.lit : undefined]));
      for (const who of ["owner", "manager"] as const) await read(rig, fetch.name.slice(5), args, who, { preview: true });
      const run = await rig.pageAs("member", "data", fetch.name, args, { preview: true });
      assert.deepEqual([run.outcome.ok, run.outcome.reason, run.calls, run.sql], [false, "request", [], []]);
    }
    assert.deepEqual(page.data.map(fetch => fetch.name), DATA.map(name => `dice_${name}`));
  } finally { rig.close(); }
});

test("the help line names the commands as the bot has them: /roll and /rolls alone, /fun roll and /fun rolls in the games combo", options, async () => {
  const alone = await diceRig(undefined, undefined, pool), games = await diceRig(["games"], undefined, pool);
  try {
    for (const rig of [alone, games]) ok(await rig.command("fun pick", { options: "tea, coffee" }));
    assert.equal((await read<Overview>(alone, "overview")).help_line, HELP);
    assert.equal((await read<Overview>(games, "overview")).help_line,
      "Players roll a saved roll by typing its name, like /fun roll fireball, or by picking it from /fun rolls.");
    // Each is a command the bot has.
    assert.ok((alone.version.manifest.commands ?? []).some(command => command.name === "rolls" && !command.group));
    assert.ok((games.version.manifest.commands ?? []).some(command => command.name === "rolls" && command.group === "fun"));
  } finally { alone.close(); games.close(); }
});

test("the page's natural tags and big-roll refusal use the cards' words", () => {
  assert.equal(PAGE.tryBig, COPY.tooMany);
  assert.equal(PAGE.natural20, COPY.natural20.trim().replace(/!$/, ""));
  assert.deepEqual([PAGE.natural1, COPY.natural1], ["Natural 1", " Ouch, a 1."]);
});
