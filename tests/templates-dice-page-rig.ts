// Dice page fixtures use the module's own writers, in memory and in the real runtime.
import assert from "node:assert/strict";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { LocalWorkerdExec } from "../src/runtime/index.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { IDS, TemplateRig, type PageAs, type PagePerson, type Run } from "./template-harness.ts";
import { localDate } from "../templates/lib/core/index.ts";
import { parseNotation, roll, keptD20 } from "../templates/lib/dice/notation.ts";
import { keepRoll, memoryKv, readSaved, savedVersion, writeSaved, type Day, type Kv, type Logged, type Player, type SavedRoll } from "../templates/lib/dice/store.ts";

export const DAY = 86_400_000;
export const DATA = ["overview", "rolls", "people"] as const;
export const METHODS = ["save", "try", "clear"] as const;
export const EMPTY = { week: 0, n20: 0, n1: 0, saved_count: 0, saved: [], saved_rows: [], saved_version: savedVersion([]), days: [] };
export const HELP = "Players roll a saved roll by typing its name, like /roll fireball, or by picking it from /rolls.";
/** The overview of a server that has had an event and has nothing yet. */
export const NOTHING = { ...EMPTY, help_line: HELP };
/** Each list with nothing in it. */
export const NO_ROLLS = { rows: [], total: 0 };
export const NO_PLAYERS = { rows: [], total: 0 };
export type Overview = { week: number; n20: number; n1: number; saved_count: number; saved_version: string; help_line?: string; history?: number; n20_line?: string;
  saved: Array<{ name: string; dice: string; note?: string }>; days: Array<{ id: string; day: string; other: number; n20: number; n1: number }> };
export type RollRow = { id: string; name: string; avatar: string; at: number; what: string; tag?: string; tone?: string };
export type PersonRow = { id: string; name: string; avatar: string; rolls: number; n20: number; n1: number; last: number };
export type List<T> = { rows: T[]; total: number };

export async function diceFiles(ids: string[] = ["dice"], storage: "server" | "bot" = "server"): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate(ids);
  files["bot.ts"] = botTs(modules, true, storage);
  return files;
}

export async function diceRig(ids: string[] = ["dice"], storage: "server" | "bot" = "server", pool: LocalWorkerdExec): Promise<TemplateRig> {
  return TemplateRig.start(await diceFiles(ids, storage), pool);
}

export function ok(run: Run): Run {
  assert.equal(run.outcome.ok, true, `${run.outcome.reason ?? ""}: ${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
  return run;
}

export function reply(run: Run): { content: string; ephemeral?: boolean } {
  ok(run);
  const action = run.actions.find(action => action.type === "reply");
  assert.ok(action?.type === "reply", "no reply");
  return action.message as { content: string; ephemeral?: boolean };
}

export async function read<T>(rig: TemplateRig, name: string, args: Record<string, unknown> = {}, who: PagePerson = "owner", as: PageAs = {}): Promise<T> {
  const run = ok(await rig.pageAs(who, "data", `dice_${name}`, args, as));
  assert.deepEqual(run.calls, [], `${name} asks Discord nothing`);
  assert.deepEqual(run.actions, []);
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[`dice_${name}`]!.output!, run.outcome.result), null, `${name}: output`);
  assert.ok(JSON.stringify(run.outcome.result).length < 64_000, `${name}: answer size`);
  return run.outcome.result as T;
}

export function done(rig: TemplateRig, name: string, run: Run): string {
  ok(run);
  assert.deepEqual(run.actions, []);
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.methods[`dice_${name}`]!.output!, run.outcome.result), null);
  return (run.outcome.result as { done: string }).done;
}

/** The server's dice keys, none while it has no kv table yet (nothing was ever kept). */
export const kvRows = (rig: TemplateRig, guild: string = IDS.guildA) => rig.queryIn(guild, "select name from sqlite_schema where type = 'table' and name = 'kv'").length
  ? rig.queryIn<{ key: string; value: string }>(guild, "select key, value from kv where key like 'dice:%' order by key") : [];
export const kvOf = (rig: TemplateRig, guild: string = IDS.guildA): Kv => memoryKv(new Map(kvRows(rig, guild).map(row => [row.key, JSON.parse(row.value)])));
/** The saved list's version as the page reads it (the overview's `saved_version`), which Save sends back. */
export const savedVersionOf = async (rig: TemplateRig, guild: string = IDS.guildA): Promise<string> => savedVersion(await readSaved(kvOf(rig, guild), guild));

/** Write the memory seed's exact values into the selected server's database. */
export function putKv(rig: TemplateRig, map: Map<string, unknown>, guild: string = IDS.guildA): void {
  rig.execIn(guild, "create table if not exists kv (key text primary key not null, value text not null)");
  for (const [key, value] of map) rig.execIn(guild, "insert or replace into kv (key, value) values (?, ?)", key, JSON.stringify(value));
}

/** Mulberry32, kept inside the seed so every call starts from the same place. */
export function seededRandom(seed = 0xdecafbad): () => number {
  let state = seed;
  return () => {
    state += 0x6d2b79f5;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function savedRolls(now: number): SavedRoll[] {
  const rows = [
    ["fireball", "8d6", "Fire damage. Dex save for half."], ["sneak-attack", "3d6", "Extra damage once a turn."],
    ["longsword", "d8+3"], ["greatsword", "2d6+4"], ["healing-word", "d4+3", "A little help from across the room."],
    ["cure-wounds", "d8+3"], ["eldritch-blast", "d10"], ["magic-missile", "3d4+3", "Three darts."],
    ["initiative", "d20+2"], ["stealth", "d20+5", "Keep it quiet."], ["perception", "d20+3"], ["death-save", "d20"],
    ["stats", "4d6kh3", "Drop the lowest."], ["hit-die", "d10+2"], ["smite", "2d8", "Radiant damage."],
    ["crossbow", "d8+2"], ["dagger", "d4+3"], ["shortbow", "d6+3"], ["bless", "d4"], ["guidance", "d4"],
    ["inspiration", "d6"], ["wild-magic", "d100", "Roll on the Wild Magic Surge table first, then tell the table what happens before anything else."], ["chaos-bolt", "2d8+d6"], ["thunderwave", "2d8"],
    ["lucky", "adv", "Take the better d20."],
  ];
  return rows.map(([name, dice, note]) => ({ name: name!, dice: dice!, ...(note ? { note } : {}), by: IDS.ada, at: now - 30 * DAY }));
}

export interface SeedSummary {
  now: number;
  zone: string;
  saved: SavedRoll[];
  entries: Logged[];
  days: Record<string, Day>;
  players: Record<string, Record<string, Player>>;
}

/** More players for a busier server (the recorded page's), after the first dozen and in this order. */
const MORE_PLAYERS = ["Captain Elowen Thistlewood of the Western Reach", "Ash", "Corvin", "Lyra", "mossy", "Fenwick", "Isolde", "Tamsin",
  "Quill", "Basil", "Marigold", "Rook", "Ember", "Hollis", "Saoirse", "Kip", "Vesper", "Arlo", "Briar", "Calla", "Dorian", "Esme",
  "Gideon", "Hazel", "Indigo", "Jasper", "Kaia", "Lark"];

/**
 * A month of tabletop play. Summary counts are built from the rolls, independently of the store's readers. `size`: how
 * many players (12 unless asked, 40 at most) and entries (220 unless asked).
 */
export async function seedDice(kv: Kv, guild: string, now = Date.now(), zone = "UTC", size: { players?: number; entries?: number } = {}): Promise<SeedSummary> {
  const random = seededRandom(), saved = savedRolls(now), total = size.entries ?? 220;
  const names = ["Rowan", "Mira", "Theo the Bard", "kestrel", "Juniper", "Dax", "Sable", "Orin", "Pip", "Wren", "Bramble", "Nyx", ...MORE_PLAYERS]
    .slice(0, size.players ?? 12);
  const users = names.map((name, i) => ({ id: `300000000000000${100 + i}`, name,
    ...(i % 3 ? {} : { avatar: `https://cdn.discordapp.com/avatars/300000000000000${100 + i}/tabletop.png` }) }));
  const summary: SeedSummary = { now, zone, saved, entries: [], days: {}, players: {} };
  await writeSaved(kv, guild, saved);
  for (let i = 0; i < total; i++) {
    const at = now - Math.round((total - 1 - i) * 29 * DAY / (total - 1)), user = users[Math.floor(random() * users.length)]!;
    const date = localDate(at, zone), month = date.slice(0, 7);
    const day = summary.days[date] ??= { r: 0, n20: 0, n1: 0, c: 0 };
    let entry: Logged;
    const base = { i, u: user.id, n: user.name, at };
    if (i % 10 === 0) {
      entry = { ...base, c: random() < 0.5 ? "h" : "t" };
      day.c++;
    } else {
      const chosen = i % 3 === 0 ? saved[Math.floor(random() * saved.length)] : undefined;
      const parsed = parseNotation(chosen?.dice ?? (i % 7 === 0 ? "2d6+3" : "d20"));
      if ("error" in parsed) throw new Error("The seed has an invalid roll");
      const rolled = roll(parsed.terms, random), face = keptD20(rolled);
      entry = { ...base, x: parsed.notation, t: rolled.total, ...(chosen ? { s: chosen.name } : {}), ...(face === 20 || face === 1 ? { f: face } : {}) };
      day.r++;
      if (entry.f === 20) day.n20++;
      if (entry.f === 1) day.n1++;
      const players = summary.players[month] ??= {};
      const person = players[user.id] ??= { n: user.name, ...(user.avatar ? { a: user.avatar } : {}), r: 0, n20: 0, n1: 0, last: at };
      person.r++;
      if (entry.f === 20) person.n20++;
      if (entry.f === 1) person.n1++;
      person.last = at;
    }
    summary.entries.push(entry);
    await keepRoll(kv, guild, zone, user, entry, at);
  }
  return summary;
}

export async function seedRig(rig: TemplateRig, guild: string = IDS.guildA, now = Date.now(), size: { players?: number; entries?: number } = {}): Promise<SeedSummary> {
  // An ordinary event makes core's tables ready before read-only page calls. Picks keep no dice history.
  ok(await rig.command("fun pick", { options: "tea, coffee" }, { guild }));
  const map = new Map<string, unknown>();
  const summary = await seedDice(memoryKv(map), guild, now, "UTC", size);
  putKv(rig, map, guild);
  return summary;
}
