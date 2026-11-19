// Saving, trying and clearing rolls, and the Discord commands that use the same store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { Ctx } from "camel-bots";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { components, IDS, lastMessage, TemplateRig, type Run } from "./template-harness.ts";
import { bo, cy } from "./templates-games-rig.ts";
import { DAY, NOTHING, NO_PLAYERS, NO_ROLLS, diceFiles, diceRig, done, kvOf, kvRows, ok, putKv, read, reply, savedVersionOf, type List, type Overview, type RollRow } from "./templates-dice-page-rig.ts";
import { fitText, type Core, type PageCaller } from "../templates/lib/core/index.ts";
import { COPY, PAGE } from "../templates/lib/dice/copy.ts";
import { dashboardUi } from "../templates/lib/dice/dashboard.ts";
import { diceText, parseNotation, plainDice, roll } from "../templates/lib/dice/notation.ts";
import { avatarFor, checkSaved, cleanName, cleanNote, findSaved, keepRoll, memoryKv, readLog, readPlayers, readSaved, readStats, shardOf, writeSaved, type SavedRoll } from "../templates/lib/dice/store.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
const options = { skip, timeout: 300_000 };
const LIST = "/rolls";
const words: string[] = [];
const method = (rig: TemplateRig, name: string, args: Record<string, unknown> = {}) => rig.pageAs("owner", "method", `dice_${name}`, args);
/** Save as the page does: the list, and the version it read. */
const save = async (rig: TemplateRig, rows: unknown[], who: "owner" | "manager" = "owner") =>
  rig.pageAs(who, "method", "dice_save", { dice_rolls: rows, version: await savedVersionOf(rig) });
const saved = async (rig: TemplateRig, rows: unknown[]) => {
  const text = done(rig, "save", await save(rig, rows));
  words.push(text);
  return text;
};
function refused(run: Run, text: string) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", text]);
  assert.deepEqual(run.actions, []);
  words.push(run.outcome.error!);
}
const totalOf = (text: string) => Number(/got \*\*([\d,]+)\*\*/.exec(text)?.[1]?.replaceAll(",", ""));

test("a saved roll works by name and select, publicly in the roller's name; the list is private and picks share the cooldown", options, async () => {
  const rig = await diceRig(undefined, undefined, pool);
  try {
    assert.equal(await saved(rig, [{ name: "fireball", dice: "8d6", note: "Fire damage" }]), "Saved 1 roll.");
    const rolled = await rig.command("fun roll", { dice: "fireball" }), text = reply(rolled).content;
    assert.match(text, /^🎲 Ada rolled \*\*fireball\*\* \(8d6\) and got \*\*(\d+)\*\* \((\d \+ ){7}\d\)\.$/);
    assert.ok(totalOf(text) >= 8 && totalOf(text) <= 48);
    assert.equal(reply(rolled).ephemeral, undefined);
    assert.equal(components(lastMessage(rolled))[0]!.customId, "dice:roll:8d6");
    assert.match(reply(await rig.command("fun roll", { dice: "FireBall " })).content, /^🎲 Ada rolled \*\*fireball\*\* \(8d6\) and got/);
    const list = await rig.command("fun rolls");
    assert.deepEqual(reply(list), { content: COPY.savedList(1), ephemeral: true, components: (lastMessage(list) as { components: unknown }).components });
    const [select] = components(lastMessage(list));
    assert.equal(select!.type, "select");
    assert.deepEqual([select!.customId, select!.placeholder, select!.options], ["dice:saved", COPY.pickSaved, [{ label: "fireball", value: "fireball", description: "8d6 · Fire damage" }]]);
    const picked = await rig.click("dice:saved", { values: ["fireball"], user: bo });
    assert.match(reply(picked).content, /^🎲 Bo rolled \*\*fireball\*\* \(8d6\) and got/);
    assert.equal(reply(picked).ephemeral, undefined);
    assert.deepEqual(reply(await rig.click("dice:saved", { values: ["fireball"], user: bo })), { content: COPY.wait, ephemeral: true });
    const history = await readLog(kvOf(rig), IDS.guildA), page = await read<List<RollRow>>(rig, "rolls");
    assert.equal(history.length, 3);
    for (const [entry, message] of [[history[2]!, text], [history[0]!, reply(picked).content]] as const) {
      assert.ok("x" in entry);
      assert.deepEqual([entry.s, entry.x, entry.t], ["fireball", "8d6", totalOf(message)]);
      assert.equal(page.rows.find(row => row.id === String(entry.i))!.what, `Rolled **fireball** (8d6) and got **${totalOf(message)}**.`);
    }
    // No sleep: a new person hasn't pressed a do-again button yet.
    assert.equal(await saved(rig, []), "Saved. There are no saved rolls now.");
    assert.deepEqual(reply(await rig.click("dice:saved", { values: ["fireball"], user: cy })), { content: COPY.savedGone(LIST), ephemeral: true });
    assert.deepEqual(reply(await rig.click("dice:saved", { values: ["not a name"] })), { content: COPY.savedGone(LIST), ephemeral: true });
    assert.deepEqual(reply(await rig.command("fun roll", { dice: "2x6" })), { content: COPY.cantRoll("2x6"), ephemeral: true });
    await saved(rig, [{ name: "fireball", dice: "8d6" }]);
    assert.deepEqual(reply(await rig.command("fun roll", { dice: "nope" })), { content: COPY.cantRollSaved("nope", LIST), ephemeral: true });
  } finally { rig.close(); }
});

test("saving normalises names and notation, cleans notes, keeps unchanged authors and timestamps, and deletes an empty list", options, async () => {
  const rig = await diceRig(undefined, undefined, pool);
  try {
    const note = `  Fire\u0000\u202e\u200b damage   ${"x".repeat(110)}`;
    const rows = [{ name: "  FireBall ", dice: "8D6", note }, { name: "attack", dice: "2d6 + 3" }, { name: "lucky", dice: "ADV" }, { name: "__init__", dice: "d6" }];
    assert.equal(await saved(rig, rows), "Saved 4 rolls.");
    const first = await readSaved(kvOf(rig), IDS.guildA);
    assert.deepEqual(first.map(({ name, dice }) => ({ name, dice })), [{ name: "fireball", dice: "8d6" }, { name: "attack", dice: "2d6+3" }, { name: "lucky", dice: "adv" }, { name: "__init__", dice: "d6" }]);
    assert.equal(first[0]!.note, `Fire damage ${"x".repeat(87)}…`);
    assert.equal(first[0]!.note!.length, 100);
    assert.ok(first.every(row => row.by === IDS.ada && row.at > 0));
    assert.ok(first.slice(1).every(row => !("note" in row)));
    // A different editor cannot take credit for an unchanged row, even when the list moves.
    const manager = await save(rig, [...rows].reverse(), "manager");
    words.push(done(rig, "save", manager));
    assert.deepEqual(await readSaved(kvOf(rig), IDS.guildA), [...first].reverse());
    assert.match(reply(await rig.command("fun roll", { dice: "__init__" })).content, /\*\*\\_\\_init\\_\\_\*\*/);
    assert.equal(await saved(rig, []), "Saved. There are no saved rolls now.");
    assert.equal(kvRows(rig).some(row => row.key === `dice:saved:${IDS.guildA}`), false);
    assert.deepEqual(reply(await rig.command("fun rolls")), { content: COPY.noSaved, ephemeral: true });
  } finally { rig.close(); }
});

test("every save and try refusal uses its full words and leaves the saved list unchanged", options, async () => {
  const rig = await diceRig(undefined, undefined, pool);
  try {
    const good = { name: "fireball", dice: "8d6" };
    await saved(rig, [good]);
    const before = kvRows(rig);
    const bad: Array<[unknown[], string]> = [
      ...["fire ball", "<@300000000000000001>", "", "a".repeat(25)].map((name): [unknown[], string] => [[good, { name, dice: "d6" }], PAGE.badName(2)]),
      ...["d20", "adv", "2d6"].map((name): [unknown[], string] => [[{ name, dice: "d6" }], PAGE.nameIsDice(name)]),
      [[good, good], PAGE.nameTwice("fireball")], [[{ ...good, name: "Fireball" }, good], PAGE.nameTwice("fireball")],
      [[{ ...good, dice: "2x6" }], PAGE.badDice("fireball")], [[{ ...good, dice: "" }], PAGE.badDice("fireball")],
      [[{ ...good, dice: "200d6" }], PAGE.bigDice("fireball")], [[{ ...good, dice: `d20${"+1".repeat(20)}` }], PAGE.longDice("fireball")],
      [Array.from({ length: 26 }, (_, i) => ({ name: `roll-${i}`, dice: "d6" })), PAGE.tooManySaved],
    ];
    for (const [dice_rolls, text] of bad) {
      refused(await save(rig, dice_rolls), text);
      assert.deepEqual(kvRows(rig), before, text);
    }
    // A name-shaped word that isn't saved, words that are neither, and too many dice.
    for (const [dice_roll, text] of [["2x6", PAGE.tryNotSaved("2x6")], ["fire ball", PAGE.tryBad], ["200d6", PAGE.tryBig]]) {
      refused(await method(rig, "try", { dice_roll }), text!);
      assert.deepEqual(kvRows(rig), before);
    }
    // Camel checks enums before calling the bot. The handler's own fallback is checked below, directly.
    const invalid = await rig.pageAs("owner", "data", "dice_rolls", { show: "nope" });
    assert.deepEqual([invalid.outcome.ok, invalid.outcome.reason, invalid.calls, invalid.sql], [false, "request", [], []]);
    assert.deepEqual(kvRows(rig), before);
  } finally { rig.close(); }
});

test("two saves from the same opened page: the first saves, the second is refused and drops nothing (security lens B, L4)", options, async () => {
  const rig = await diceRig(undefined, undefined, pool);
  try {
    await saved(rig, [{ name: "fireball", dice: "8d6" }]);
    // Two managers open the page: both read the same version, and the overview says it.
    const opened = (await read<Overview>(rig, "overview")).saved_version;
    assert.equal(opened, await savedVersionOf(rig));
    const first = await rig.pageAs("owner", "method", "dice_save", { dice_rolls: [{ name: "fireball", dice: "8d6" }, { name: "smite", dice: "2d8" }], version: opened });
    words.push(done(rig, "save", first));
    const after = kvRows(rig);
    const second = await rig.pageAs("manager", "method", "dice_save", { dice_rolls: [{ name: "fireball", dice: "6d6" }], version: opened });
    refused(second, PAGE.savedChanged);
    assert.deepEqual(kvRows(rig), after);
    assert.deepEqual((await readSaved(kvOf(rig), IDS.guildA)).map(row => row.name), ["fireball", "smite"]);
    // Reloaded, the same save goes through.
    const reloaded = (await read<Overview>(rig, "overview")).saved_version;
    assert.notEqual(reloaded, opened);
    words.push(done(rig, "save", await rig.pageAs("manager", "method", "dice_save", { dice_rolls: [{ name: "fireball", dice: "6d6" }], version: reloaded })));
    assert.deepEqual((await readSaved(kvOf(rig), IDS.guildA)).map(row => [row.name, row.dice]), [["fireball", "6d6"]]);
  } finally { rig.close(); }
});

test("arguments stopped by camel still have the handler's Reload refusal when called directly", async () => {
  const who: PageCaller = { guild: { id: IDS.guildA, name: "Guild A" }, user: { id: IDS.ada, name: "Ada" }, channel: null, preview: true,
    can: async () => true, refuse(text): never { throw new Error(text); } };
  const ctx = { kv: memoryKv() } as Ctx;
  for (const [handler, args] of [
    [dashboardUi.data!.rolls!, { show: "nope" }], [dashboardUi.methods!.save!, { dice_rolls: "bad" }],
    [dashboardUi.methods!.save!, { dice_rolls: [null] }], [dashboardUi.methods!.try!, { dice_roll: 42 }],
  ] as const) {
    await assert.rejects(async () => handler.run(args, who, ctx, {} as Core), error => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, PAGE.reload);
      words.push(error.message);
      return true;
    });
  }
});

test("Try says the kept dice and natural face, stays short, and keeps and posts nothing", options, async () => {
  const rig = await diceRig(undefined, undefined, pool);
  try {
    await saved(rig, [{ name: "fireball", dice: "8d6" }]);
    const before = kvRows(rig);
    const attempt = async (dice_roll: string) => {
      const run = await method(rig, "try", { dice_roll }), text = done(rig, "try", run);
      words.push(text);
      assert.deepEqual(run.actions, []);
      assert.deepEqual(kvRows(rig), before);
      return text;
    };
    const d20 = await attempt("d20"), match = /^You rolled a d20 and got (\d+)\.( Natural 20!| Ouch, a 1\.)?$/.exec(d20);
    assert.ok(match, d20);
    assert.equal(match[2] ?? "", Number(match[1]) === 20 ? COPY.natural20 : Number(match[1]) === 1 ? COPY.natural1 : "");
    const stats = await attempt("4d6kh3"), kept = /^You rolled 4d6kh3 and got (\d+) \((\d) \+ (\d) \+ (\d); the (\d) doesn't count\)\.$/.exec(stats);
    assert.ok(kept, stats);
    assert.equal(Number(kept[1]), Number(kept[2]) + Number(kept[3]) + Number(kept[4]));
    assert.ok(Number(kept[5]) <= Math.min(Number(kept[2]), Number(kept[3]), Number(kept[4])));
    assert.match(await attempt("adv"), /^You rolled a d20 with advantage and got \d+/);
    // A saved roll's name works as in /roll, named with its roll.
    assert.match(await attempt(" FireBall "), /^You rolled fireball \(8d6\) and got \d+ \((\d \+ ){7}\d\)\.$/);
    assert.match(await attempt("100d6"), /^You rolled 100d6 and got \d+\.$/);
    const long = `d20${"+1".repeat(98)} `;
    assert.equal(long.length, 200);
    assert.ok((await attempt(long)).length <= 200);
  } finally { rig.close(); }
});

test("Clear removes only this server's history and counters, keeps saved rolls, and the next roll starts at zero", options, async () => {
  const rig = await diceRig(undefined, undefined, pool);
  try {
    await saved(rig, [{ name: "fireball", dice: "8d6" }]);
    ok(await rig.command("fun roll"));
    ok(await rig.command("fun coinflip"));
    const text = done(rig, "clear", await method(rig, "clear"));
    words.push(text);
    assert.equal(text, PAGE.cleared);
    assert.deepEqual(await read(rig, "rolls"), NO_ROLLS); assert.deepEqual(await read(rig, "people"), NO_PLAYERS);
    assert.deepEqual(await read<Overview>(rig, "overview"), { ...NOTHING, saved_count: 1, saved: [{ name: "fireball", dice: "8d6" }],
      saved_rows: [{ id: "fireball", name: "fireball", dice: "8d6" }], saved_version: await savedVersionOf(rig) });
    assert.deepEqual(kvRows(rig).map(row => row.key), [`dice:saved:${IDS.guildA}`]);
    ok(await rig.command("fun roll"));
    assert.deepEqual((await readLog(kvOf(rig), IDS.guildA)).map(entry => entry.i), [0]);
  } finally { rig.close(); }
});

test("picks keep no history; a damaged stats value restarts history without breaking the reply", options, async () => {
  const rig = await diceRig(undefined, undefined, pool);
  try {
    ok(await rig.command("fun pick", { options: "a, b" }));
    ok(await rig.click("dice:pick:a,b", { user: bo }));
    assert.deepEqual(await read(rig, "rolls"), NO_ROLLS);
    // Enough old rolls to occupy a second chunk, which must not survive a broken sequence counter.
    const map = new Map<string, unknown>(), kv = memoryKv(map);
    for (let i = 0; i < 30; i++) await keepRoll(kv, IDS.guildA, "UTC", bo, { x: "d20", t: 10 }, Date.now() - 1000 + i);
    await kv.set(`dice:stats:${IDS.guildA}`, "oops");
    putKv(rig, map);
    const run = await rig.command("fun roll", { dice: "2d6+3" });
    assert.match(reply(run).content, /^🎲 Ada rolled 2d6\+3 and got/);
    assert.deepEqual(run.logs.filter(line => line.startsWith("warn:") || line.startsWith("error:")), []);
    const entries = await readLog(kvOf(rig), IDS.guildA);
    assert.deepEqual(entries.map(entry => [entry.i, entry.u]), [[0, IDS.ada]]);
    assert.equal((await readStats(kvOf(rig), IDS.guildA)).n, 1);
  } finally { rig.close(); }
});

test("the page's save and a direct write give twin rigs the same saved command and select", options, async () => {
  const page = await diceRig(undefined, undefined, pool), direct = await diceRig(undefined, undefined, pool);
  try {
    await saved(page, [{ name: "fireball", dice: "8d6", note: "Fire damage" }]);
    const rows = await readSaved(kvOf(page), IDS.guildA), map = new Map<string, unknown>();
    await writeSaved(memoryKv(map), IDS.guildA, rows);
    putKv(direct, map);
    const lists = [];
    for (const rig of [page, direct]) {
      lists.push(components(lastMessage(await rig.command("fun rolls"))));
      const command = reply(await rig.command("fun roll", { dice: "fireball" })).content;
      const select = reply(await rig.click("dice:saved", { values: ["fireball"], user: bo })).content;
      const entries = await readLog(kvOf(rig), IDS.guildA);
      assert.deepEqual(entries.map(entry => "x" in entry && [entry.s, entry.x, entry.t]), [["fireball", "8d6", totalOf(select)], ["fireball", "8d6", totalOf(command)]]);
      assert.ok([command, select].every(text => totalOf(text) >= 8 && totalOf(text) <= 48));
    }
    assert.deepEqual(lists[0], lists[1]);
  } finally { page.close(); direct.close(); }
});

test("a failed history write rolls back the whole log transaction, preserves the public reply and logs only the error name", options, async () => {
  const files = await diceFiles(), source = files["lib/dice/store.ts"]!;
  const statement = "await kv.set(`dice:stats:${guild}`, stats);";
  assert.ok(source.includes(statement));
  files["lib/dice/store.ts"] = source.replace(statement, 'throw new TypeError("private text that must never be logged");');
  const rig = await TemplateRig.start(files, pool);
  try {
    const map = new Map<string, unknown>();
    await writeSaved(memoryKv(map), IDS.guildA, [{ name: "fireball", dice: "8d6", by: IDS.ada, at: 1 }]);
    putKv(rig, map);
    const before = kvRows(rig), run = await rig.command("fun roll", { dice: "2d6+3" });
    assert.match(reply(run).content, /^🎲 Ada rolled 2d6\+3 and got/);
    assert.equal(reply(run).ephemeral, undefined);
    assert.deepEqual(kvRows(rig), before, "the chunk written before the failure was rolled back");
    assert.deepEqual(run.logs, ["warn: [dice] a roll wasn't kept for the page: TypeError"]);
    assert.deepEqual(await read(rig, "rolls"), NO_ROLLS);
  } finally { rig.close(); }
});

test("plain dice keep signs and brackets, list dropped faces without markdown and hide long rolls", () => {
  const rolled = (text: string, values: number[]) => {
    const parsed = parseNotation(text);
    assert.ok(!("error" in parsed));
    return roll(parsed.terms, () => values.shift() ?? 0);
  };
  const stats = rolled("4d6kh3", [1 / 6, 3 / 6, 4 / 6, 5 / 6]);
  assert.equal(diceText(stats), "~~2~~ + 4 + 5 + 6");
  assert.deepEqual(plainDice(stats), { kept: "4 + 5 + 6", dropped: [2] });
  assert.deepEqual(plainDice(rolled("-2d6+3-d4", [0, 0.5, 0.5])), { kept: "-(1 + 4) + 3 - 3", dropped: [] });
  assert.deepEqual(plainDice(rolled("d20-2d6kh1", [0.5, 0, 0.5])), { kept: "11 - 4", dropped: [1] });
  assert.deepEqual(plainDice(rolled("100d6", [])), { kept: "", dropped: [] });
  assert.deepEqual(plainDice(rolled(`d20${"+1".repeat(31)}`, [])), { kept: "", dropped: [] });
});

test("the memory ring shows the newest 200, keeps at most 225, prunes days and old months, and keeps the latest 20 per shard", async () => {
  const map = new Map<string, unknown>(), kv = memoryKv(map), guild = IDS.guildA, start = Date.UTC(2026, 10, 12, 12);
  for (let i = 0; i < 230; i++) await keepRoll(kv, guild, "UTC", bo, { x: "d20", t: 10 }, start + i);
  const chunks = await kv.list(`dice:log:${guild}:`);
  assert.ok(chunks.length <= 9);
  const lengths = chunks.map(row => (row.value as { rolls: unknown[] }).rolls.length);
  assert.ok(lengths.every(n => n <= 25));
  assert.ok(lengths.reduce((sum, n) => sum + n, 0) <= 225);
  assert.deepEqual((await readLog(kv, guild)).map(entry => entry.i), Array.from({ length: 200 }, (_, i) => 229 - i));
  assert.equal((await readStats(kv, guild)).n, 230);

  const days = memoryKv(), first = Date.UTC(2026, 9, 1, 12);
  for (let i = 0; i < 45; i++) await keepRoll(days, guild, "UTC", bo, { x: "d20", t: 20, f: 20 }, first + i * DAY);
  const stats = await readStats(days, guild);
  assert.deepEqual(Object.keys(stats.days).sort(), Array.from({ length: 40 }, (_, i) => new Date(first + (i + 5) * DAY).toISOString().slice(0, 10)));
  assert.deepEqual((await days.list(`dice:people:${guild}:`)).map(row => row.key), [`dice:people:${guild}:2026-11:${shardOf(bo.id)}`]);
  assert.deepEqual(await readPlayers(days, guild, "2026-10"), []);
  assert.equal((await readPlayers(days, guild, "2026-11"))[0]!.r, 14);
  // A coin in the new month clears the previous month's people without creating any players.
  await keepRoll(days, guild, "UTC", bo, { c: "h" }, Date.UTC(2026, 11, 1));
  assert.deepEqual(await days.list(`dice:people:${guild}:`), []);

  const crowd = memoryKv(), ids: string[] = [];
  for (let i = 0; ids.length < 21; i++) { const id = String(300000000000000000n + BigInt(i)); if (shardOf(id) === 0) ids.push(id); }
  for (const [i, id] of ids.entries()) await keepRoll(crowd, guild, "UTC", { id, name: `Player ${i}` }, { x: "d6", t: 3 }, start + i);
  assert.deepEqual((await readPlayers(crowd, guild, "2026-11")).map(player => player.id).sort(), ids.slice(1).sort());
  // A returning player counts from the retained record, and moves ahead of the oldest one.
  await keepRoll(crowd, guild, "UTC", { id: ids[1]!, name: "Back again" }, { x: "d20", t: 1, f: 1 }, start + 100);
  const retained = (await readPlayers(crowd, guild, "2026-11")).find(player => player.id === ids[1]);
  assert.deepEqual(retained, { id: ids[1], n: "Back again", r: 2, n20: 0, n1: 1, last: start + 100 });
});

test("readers tolerate malformed values, memory values are copied, and names, notes, avatars and long notation stay small", async () => {
  const map = new Map<string, unknown>(), kv = memoryKv(map), guild = IDS.guildA;
  const original = { rolls: [{ name: "fireball", dice: "8d6", by: IDS.ada, at: 1 }] };
  await kv.set(`dice:saved:${guild}`, original);
  original.rolls[0]!.name = "changed";
  const copy = await kv.get(`dice:saved:${guild}`) as typeof original;
  copy.rolls[0]!.name = "also-changed";
  assert.equal((await findSaved(kv, guild, "fireball"))!.dice, "8d6");
  const listed = (await kv.list(`dice:saved:${guild}`))[0]!.value as typeof original;
  listed.rolls.length = 0;
  assert.equal((await readSaved(kv, guild)).length, 1);
  for (const bad of [null, [], "oops", 3, { rolls: [null, "oops", { name: "bad name", dice: "d20" }, { name: "okay", dice: "2x6" }] }]) {
    await kv.set(`dice:saved:${guild}`, bad);
    await kv.set(`dice:stats:${guild}`, bad);
    await kv.set(`dice:log:${guild}:0`, bad);
    await kv.set(`dice:people:${guild}:2026-11:0`, bad);
    assert.deepEqual(await readSaved(kv, guild), []);
    assert.deepEqual(await readStats(kv, guild), { n: 0, month: "", days: {} });
    assert.deepEqual(await readLog(kv, guild), []);
    assert.deepEqual(await readPlayers(kv, guild, "2026-11"), []);
  }
  for (const n of [-1, 1.5, "2", null]) {
    await kv.set(`dice:stats:${guild}`, { n, month: "", days: {} });
    assert.deepEqual(await readStats(kv, guild), { n: 0, month: "", days: {} });
  }
  const dirty = " \u0000\u001f\u007f\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u200b\u200c\u200d\ufeffAda   Lovelace ";
  assert.equal(cleanName(dirty), "Ada Lovelace");
  assert.equal(cleanNote(dirty), "Ada Lovelace");
  assert.equal(cleanName("x".repeat(60)), `${"x".repeat(31)}…`);
  assert.equal(cleanNote("x".repeat(200)), `${"x".repeat(99)}…`);
  assert.equal(avatarFor("bad", "https://elsewhere.example/face.png"), "https://cdn.discordapp.com/embed/avatars/0.png");
  assert.equal(avatarFor(IDS.bo), `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(IDS.bo) >> 22n) % 6n)}.png`);
  assert.equal(avatarFor(IDS.bo, "https://cdn.discordapp.com/face.png"), "https://cdn.discordapp.com/face.png");
  assert.equal(avatarFor(IDS.bo, `https://cdn.discordapp.com/${"a".repeat(300)}`), avatarFor(IDS.bo));
  const notation = `d20${"+1".repeat(2000)}`, kept = memoryKv();
  await keepRoll(kept, guild, "UTC", { id: IDS.bo, name: dirty }, { x: notation, t: 2001 }, Date.UTC(2026, 10, 12));
  const [entry] = await readLog(kept, guild);
  assert.ok(entry && "x" in entry);
  assert.deepEqual([entry.n, entry.x], ["Ada Lovelace", fitText(notation, 60)]);
  assert.equal(entry.x.length, 60);
});

test("the last natural 20 is kept in the stats by keepRoll, left out when damaged, and said in plain words", async () => {
  const kv = memoryKv(), guild = IDS.guildA, at = Date.UTC(2026, 10, 12, 12);
  await keepRoll(kv, guild, "UTC", { id: IDS.bo, name: "Bo" }, { x: "d20", t: 20, f: 20 }, at);
  await keepRoll(kv, guild, "UTC", { id: IDS.cy, name: "Cy" }, { x: "d20", t: 7 }, at + 1_000);
  await keepRoll(kv, guild, "UTC", { id: IDS.cy, name: "Cy" }, { c: "h" }, at + 2_000);
  assert.deepEqual((await readStats(kv, guild)).l20, { n: "Bo", at });
  await kv.set(`dice:stats:${guild}`, { ...(await kv.get(`dice:stats:${guild}`) as object), l20: { n: 3 } });
  const damaged = await readStats(kv, guild);
  assert.deepEqual([damaged.l20, damaged.n], [undefined, 3]);
  assert.deepEqual([0, 59_999, 60_000, 7_200_000, 86_400_000, 3 * 86_400_000].map(PAGE.ago),
    ["just now", "just now", "1 minute ago", "2 hours ago", "1 day ago", "3 days ago"]);
  assert.equal(PAGE.lastTwenty("Bram", "2 hours ago"), "Bram rolled the last natural 20, 2 hours ago.");
});

test("one damaged day in the stats is left out alone: the other days, the sequence and the history stand", async () => {
  const kv = memoryKv(), guild = IDS.guildA, first = Date.UTC(2026, 10, 11, 12), second = first + DAY;
  for (let i = 0; i < 3; i++) await keepRoll(kv, guild, "UTC", { id: IDS.bo, name: "Bo" }, { x: "d20", t: 5 }, first + i);
  for (let i = 0; i < 2; i++) await keepRoll(kv, guild, "UTC", { id: IDS.cy, name: "Cy" }, { x: "d20", t: 6 }, second + i);
  const stored = await kv.get(`dice:stats:${guild}`) as { days: Record<string, unknown> };
  await kv.set(`dice:stats:${guild}`, { ...stored, days: { ...stored.days, "2026-11-11": { r: -1, n20: 0, n1: 0, c: 0 } } });
  const read = await readStats(kv, guild);
  assert.deepEqual([read.n, read.month, Object.keys(read.days)], [5, "2026-11", ["2026-11-12"]]);
  // The next roll keeps counting on: no restart, nothing cleared.
  await keepRoll(kv, guild, "UTC", { id: IDS.cy, name: "Cy" }, { x: "d20", t: 7 }, second + 10);
  assert.deepEqual((await readLog(kv, guild)).map(entry => entry.i), [5, 4, 3, 2, 1, 0]);
  const after = await readStats(kv, guild);
  assert.deepEqual([after.n, after.days["2026-11-12"]?.r, after.days["2026-11-11"]], [6, 3, undefined]);
  assert.equal((await readPlayers(kv, guild, "2026-11")).length, 2);
  // A days value that isn't an object at all is read as no days; an unusable sequence still starts the history again.
  await kv.set(`dice:stats:${guild}`, { n: 6, month: "2026-11", days: "oops" });
  assert.deepEqual(await readStats(kv, guild), { n: 6, month: "2026-11", days: {} });
  await kv.set(`dice:stats:${guild}`, { n: "six", month: "2026-11", days: {} });
  await keepRoll(kv, guild, "UTC", { id: IDS.bo, name: "Bo" }, { x: "d20", t: 8 }, second + 20);
  assert.deepEqual((await readLog(kv, guild)).map(entry => entry.i), [0]);
});

test("names and notes lose Discord markup and long ids, even ones that taking markup out would rebuild (security lens A, L1)", () => {
  const ROLE = "<@&123456789012345678>", WHEN = "<t:1700000000:R>", ID = "123456789012345678";
  for (const name of [ROLE, WHEN, ID, `<@${ID}>`, `<@!${ID}>`, `<#${ID}>`, "</ban:12>", "<<@x>t:1700000000:R>", `<<#>/ban:${ID}>`, "؜⁠"]) {
    assert.equal(cleanName(name), "", JSON.stringify(name));
  }
  assert.equal(cleanName(`Bram ${ROLE} the Bold`), "Bram the Bold");
  assert.equal(cleanName("Ada؜⁠ Lovelace"), "Ada Lovelace");
  // A long id glued to a word goes; short numbers stay.
  assert.deepEqual([cleanName(`${ID}_x`), cleanName("Player 1999"), cleanName("Room 101")], ["_x", "Player 1999", "Room 101"]);
  assert.equal(cleanNote(`Ask ${ROLE} first, ${WHEN}.`), "Ask first, .");
});

test("a nickname made of markup reaches the page as Member, in Recent rolls, the players and the last natural 20", options, async () => {
  const rig = await diceRig(undefined, undefined, pool);
  try {
    const map = new Map<string, unknown>(), kv = memoryKv(map), now = Date.now();
    await keepRoll(kv, IDS.guildA, "UTC", { id: IDS.bo, name: "<@&123456789012345678>" }, { x: "d20", t: 20, f: 20 }, now);
    ok(await rig.command("fun pick", { options: "a, b" }));
    putKv(rig, map);
    ok(await rig.command("fun roll", { dice: "2d6" }, { user: { id: IDS.cy, name: "<t:1700000000:R> 123456789012345678" } }));
    const rows = (await read<List<RollRow>>(rig, "rolls")).rows;
    assert.deepEqual(rows.map(row => row.name), ["Member", "Member"]);
    assert.deepEqual((await read<List<{ name: string }>>(rig, "people")).rows.map(row => row.name), ["Member", "Member"]);
    assert.equal((await read<Overview>(rig, "overview")).n20_line, "Member rolled the last natural 20, just now.");
  } finally { rig.close(); }
});

test("saved validation gives the first row's problem and preserves metadata only for an unchanged roll", () => {
  const old: SavedRoll[] = [{ name: "fireball", dice: "8d6", note: "Fire", by: IDS.ada, at: 1 }];
  assert.deepEqual(checkSaved([{ name: "FireBall", dice: "8D6", note: " Fire " }], old, IDS.bo, 2), { rolls: old });
  assert.deepEqual(checkSaved([{ name: "fireball", dice: "6d6", note: "Fire" }], old, IDS.bo, 2), { rolls: [{ ...old[0]!, dice: "6d6", by: IDS.bo, at: 2 }] });
  assert.deepEqual(checkSaved([{ name: "fireball", dice: "8d6", note: "Ice" }], old, IDS.bo, 3), { rolls: [{ ...old[0]!, note: "Ice", by: IDS.bo, at: 3 }] });
  for (const [rows, text] of [[Array(26).fill(null), PAGE.tooManySaved], [[null], PAGE.reload], [[{ name: "bad name", dice: "200d6" }], PAGE.badName(1)]] as const) {
    const result = checkSaved([...rows], old, IDS.bo, 2);
    assert.deepEqual(result, { refuse: text });
    words.push(text);
  }
});

test.after(() => {
  for (const text of words) {
    assert.ok(text.length > 0 && text.length <= 200, text);
    assert.doesNotMatch(text, /<@|<#|<t:|\d{15,}/);
    assert.match(text, /[.!]$/);
  }
});
