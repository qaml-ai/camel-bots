// Saved rolls, small history chunks and counters. Every key carries its server, including in older shared stores.
import type { Ctx } from "camel-bots";
import { fitText, localDate } from "../core/index.ts";
import { PAGE } from "./copy.ts";
import { parseNotation } from "./notation.ts";

export const SAVED_MAX = 25;
export const NOTATION_MAX = 40;
export const NOTE_MAX = 100;
export const LOG_SHOWN = 200;
export const CHUNK = 25, CHUNKS = 9;
export const DAYS_KEPT = 40;
export const SHARDS = 16, PER_SHARD = 20;
const DAY = 86_400_000;

export type SavedRoll = { name: string; dice: string; note?: string; by: string; at: number };
export type Day = { r: number; n20: number; n1: number; c: number };
/** `l20`: who rolled the last natural 20 and when (the page's natural 20s tile says it). */
export type Stats = { n: number; month: string; days: Record<string, Day>; l20?: { n: string; at: number } };
export type Player = { n: string; a?: string; r: number; n20: number; n1: number; last: number };
export type RollEntry = { x: string; t: number; s?: string; f?: 20 | 1 };
export type CoinEntry = { c: "h" | "t" };
export type Logged = { i: number; u: string; n: string; at: number } & (RollEntry | CoinEntry);
export type Roller = { id: string; name: string; avatar?: string };

export interface Kv {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string, limit?: number): Promise<Array<{ key: string; value: unknown }>>;
}

/** The same value boundaries as ctx.kv, for seeds and plain tests. */
export function memoryKv(map = new Map<string, unknown>()): Kv {
  const copy = (value: unknown): unknown => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  return {
    async get(key) { return copy(map.get(key)); },
    async set(key, value) { map.set(key, copy(value)); },
    async delete(key) { map.delete(key); },
    async list(prefix, limit = 1000) {
      return [...map.keys()].filter(key => key.startsWith(prefix)).sort().slice(0, limit).map(key => ({ key, value: copy(map.get(key)) }));
    },
  };
}

export const isName = (text: string): boolean => /^[a-z0-9_-]{1,24}$/.test(text);
/** Control, bidi and zero-width characters. */
const HIDDEN = /[\u0000-\u001f\u007f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;
/** Discord markup (a member, role or channel mention, a timestamp, a command pill) and bare ids of 15 digits or more. */
const MARKUP = /<(?:@[!&]?|#|t:|\/)[^<>]*>/g, LONG_ID = /(?<!\d)\d{15,}(?!\d)/g;
/**
 * People's and staff's words as the page may show them: no hidden characters, no Discord markup and no long ids. The
 * markup goes again until nothing changes, since taking one out can join the text around it into another.
 */
function clean(text: string): string {
  let out = text.replace(HIDDEN, ""), before = "";
  while (out !== before) {
    before = out;
    out = out.replace(MARKUP, "").replace(LONG_ID, "");
  }
  return out.replace(/\s+/g, " ").trim();
}
export const cleanName = (name: string): string => fitText(clean(name), 32);
export const cleanNote = (text: string): string => fitText(clean(text), NOTE_MAX);
export const shardOf = (userId: string): number => userId.split("").reduce((sum, char) => sum + char.charCodeAt(0), 0) % SHARDS;
const discordAvatar = (stored: unknown): stored is string => typeof stored === "string" && stored.startsWith("https://cdn.discordapp.com/") && stored.length <= 300;

export function avatarFor(userId: string, stored?: string): string {
  if (discordAvatar(stored)) return stored;
  const n = /^\d{15,21}$/.test(userId) ? Number((BigInt(userId) >> 22n) % 6n) : 0;
  return `https://cdn.discordapp.com/embed/avatars/${n}.png`;
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const freshStats = (): Stats => ({ n: 0, month: "", days: {} });

/** Invalid JSON from an old value is empty. A failed storage call still fails the transaction. */
async function getValue(kv: Kv, key: string): Promise<unknown> {
  try { return await kv.get(key); } catch (error) { if (error instanceof SyntaxError) return null; throw error; }
}

async function listValues(kv: Kv, prefix: string, limit: number): Promise<Array<{ key: string; value: unknown }>> {
  try { return await kv.list(prefix, limit); } catch (error) { if (error instanceof SyntaxError) return []; throw error; }
}

export async function readSaved(kv: Kv, guild: string): Promise<SavedRoll[]> {
  const value = await getValue(kv, `dice:saved:${guild}`);
  if (!object(value) || !Array.isArray(value.rolls)) return [];
  const rolls: SavedRoll[] = [], names = new Set<string>();
  for (const row of value.rolls) {
    if (!object(row) || typeof row.name !== "string" || !isName(row.name) || names.has(row.name) || typeof row.dice !== "string"
      || typeof row.by !== "string" || !whole(row.at) || (row.note !== undefined && typeof row.note !== "string")) continue;
    const parsed = parseNotation(row.dice);
    if ("error" in parsed || parsed.notation.length > NOTATION_MAX) continue;
    const note = cleanNote(row.note ?? "");
    rolls.push({ name: row.name, dice: parsed.notation, ...(note ? { note } : {}), by: row.by, at: row.at });
    names.add(row.name);
    if (rolls.length === SAVED_MAX) break;
  }
  return rolls;
}

export async function findSaved(kv: Kv, guild: string, name: string): Promise<SavedRoll | undefined> {
  return (await readSaved(kv, guild)).find(row => row.name === name);
}

function statsOf(value: unknown): Stats | undefined {
  // Only an unusable sequence or month makes the whole value unusable (keepRoll then starts the history again).
  if (!object(value) || !whole(value.n) || typeof value.month !== "string" || (value.month !== "" && !/^\d{4}-\d{2}$/.test(value.month))) return;
  // A damaged day is only left out: the other days and the history stand.
  const days: Record<string, Day> = {};
  for (const [date, day] of Object.entries(object(value.days) ? value.days : {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !object(day) || !whole(day.r) || !whole(day.n20) || !whole(day.n1) || !whole(day.c) || day.n20 + day.n1 > day.r) continue;
    days[date] = { r: day.r, n20: day.n20, n1: day.n1, c: day.c };
  }
  // A damaged last natural 20 is only left out: the counts stand without it.
  const l20 = object(value.l20) && typeof value.l20.n === "string" && whole(value.l20.at) ? { n: cleanName(value.l20.n), at: value.l20.at } : undefined;
  return { n: value.n, month: value.month, days, ...(l20 ? { l20 } : {}) };
}

export async function readStats(kv: Kv, guild: string): Promise<Stats> {
  return statsOf(await getValue(kv, `dice:stats:${guild}`)) ?? freshStats();
}

function logOf(value: unknown): Logged[] {
  if (!object(value) || !Array.isArray(value.rolls)) return [];
  const rolls: Logged[] = [];
  for (const row of value.rolls) {
    if (!object(row) || !whole(row.i) || typeof row.u !== "string" || typeof row.n !== "string" || !whole(row.at)) continue;
    const base = { i: row.i, u: row.u, n: cleanName(row.n), at: row.at };
    if (row.c === "h" || row.c === "t") rolls.push({ ...base, c: row.c });
    else if (typeof row.x === "string" && finite(row.t) && (row.s === undefined || (typeof row.s === "string" && isName(row.s)))
      && (row.f === undefined || row.f === 20 || row.f === 1) && row.c === undefined) {
      rolls.push({ ...base, x: fitText(row.x, 60), t: row.t, ...(row.s ? { s: row.s } : {}), ...(row.f ? { f: row.f } : {}) });
    }
  }
  return rolls.slice(-CHUNK);
}

export async function readLog(kv: Kv, guild: string): Promise<Logged[]> {
  const rows = await listValues(kv, `dice:log:${guild}:`, CHUNKS);
  return rows.flatMap(row => logOf(row.value)).sort((a, b) => b.i - a.i).slice(0, LOG_SHOWN);
}

function playersOf(value: unknown): Record<string, Player> {
  if (!object(value)) return {};
  const players: Record<string, Player> = {};
  for (const [id, row] of Object.entries(value)) {
    if (!object(row) || typeof row.n !== "string" || !whole(row.r) || !whole(row.n20) || !whole(row.n1) || !whole(row.last)
      || row.n20 + row.n1 > row.r || (row.a !== undefined && typeof row.a !== "string")) continue;
    // Define the key as data even for an old, non-Discord id such as __proto__.
    Object.defineProperty(players, id, { value: { n: cleanName(row.n), ...(discordAvatar(row.a) ? { a: row.a } : {}), r: row.r, n20: row.n20, n1: row.n1, last: row.last }, enumerable: true, writable: true, configurable: true });
  }
  return players;
}

export async function readPlayers(kv: Kv, guild: string, month: string): Promise<Array<Player & { id: string }>> {
  const rows = await listValues(kv, `dice:people:${guild}:${month}:`, SHARDS);
  return rows.flatMap(row => Object.entries(playersOf(row.value)).map(([id, player]) => ({ id, ...player })));
}

/**
 * The saved list's version, as the page opened it: a short hash of every roll in order (FNV-1a over its JSON). Save
 * sends it back, and is refused when the list changed since, so a stale tab never drops rolls someone else just added.
 */
export function savedVersion(rolls: readonly SavedRoll[]): string {
  const text = JSON.stringify(rolls.map(roll => [roll.name, roll.dice, roll.note ?? "", roll.by, roll.at]));
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `${rolls.length}-${hash.toString(16)}`;
}

export async function writeSaved(kv: Kv, guild: string, rolls: SavedRoll[]): Promise<void> {
  if (rolls.length) await kv.set(`dice:saved:${guild}`, { rolls });
  else await kv.delete(`dice:saved:${guild}`);
}

export function checkSaved(rows: unknown[], existing: SavedRoll[], by: string, now: number): { rolls: SavedRoll[] } | { refuse: string } {
  if (rows.length > SAVED_MAX) return { refuse: PAGE.tooManySaved };
  const rolls: SavedRoll[] = [], names = new Set<string>();
  for (const [index, row] of rows.entries()) {
    if (!object(row)) return { refuse: PAGE.reload };
    const name = typeof row.name === "string" ? row.name.trim().toLowerCase() : "";
    if (!isName(name)) return { refuse: PAGE.badName(index + 1) };
    if (!("error" in parseNotation(name))) return { refuse: PAGE.nameIsDice(name) };
    if (names.has(name)) return { refuse: PAGE.nameTwice(name) };
    const parsed = parseNotation(typeof row.dice === "string" ? row.dice : "");
    if ("error" in parsed) return { refuse: parsed.error === "bad" ? PAGE.badDice(name) : PAGE.bigDice(name) };
    if (parsed.notation.length > NOTATION_MAX) return { refuse: PAGE.longDice(name) };
    const note = typeof row.note === "string" ? cleanNote(row.note) : "";
    const old = existing.find(roll => roll.name === name && roll.dice === parsed.notation && (roll.note ?? "") === note);
    rolls.push({ name, dice: parsed.notation, ...(note ? { note } : {}), by: old?.by ?? by, at: old?.at ?? now });
    names.add(name);
  }
  return { rolls };
}

export async function keepRoll(kv: Kv, guild: string, zone: string, roller: Roller, entry: RollEntry | CoinEntry, now: number): Promise<void> {
  const stored = await getValue(kv, `dice:stats:${guild}`), parsed = statsOf(stored);
  // An unusable sequence number can't be counted on: the old entries would share it, so the history starts again.
  if (stored !== undefined && !parsed) await clearHistory(kv, guild);
  const stats = parsed ?? freshStats(), date = localDate(now, zone), month = date.slice(0, 7);
  if (stats.month && stats.month !== month) {
    const prefix = `dice:people:${guild}:`;
    for (const row of await kv.list(prefix, 1000)) if (!row.key.startsWith(`${prefix}${month}:`)) await kv.delete(row.key);
  }
  const key = `dice:log:${guild}:${Math.floor(stats.n / CHUNK) % CHUNKS}`;
  const rolls = stats.n % CHUNK === 0 ? [] : logOf(await getValue(kv, key));
  const name = cleanName(roller.name);
  const kept: Logged = { i: stats.n, u: roller.id, n: name, at: now, ...("c" in entry ? { c: entry.c }
    : { x: fitText(entry.x, 60), t: entry.t, ...(entry.s ? { s: entry.s } : {}), ...(entry.f ? { f: entry.f } : {}) }) };
  rolls.push(kept);
  const day = stats.days[date] ?? { r: 0, n20: 0, n1: 0, c: 0 };
  if ("c" in entry) day.c++;
  else { day.r++; if (entry.f === 20) day.n20++; if (entry.f === 1) day.n1++; }
  stats.days[date] = day;
  const since = localDate(now - (DAYS_KEPT - 1) * DAY, zone);
  for (const date of Object.keys(stats.days)) if (date < since) delete stats.days[date];
  stats.n++;
  stats.month = month;
  if (!("c" in entry) && entry.f === 20) stats.l20 = { n: name, at: now };
  await kv.set(key, { rolls: rolls.slice(-CHUNK) });
  await kv.set(`dice:stats:${guild}`, stats);
  if (!("c" in entry)) {
    const key = `dice:people:${guild}:${month}:${shardOf(roller.id)}`;
    const people = playersOf(await getValue(kv, key)), old = Object.hasOwn(people, roller.id) ? people[roller.id] : undefined;
    const player: Player = { n: name, ...(discordAvatar(roller.avatar) ? { a: roller.avatar } : {}), r: (old?.r ?? 0) + 1,
      n20: (old?.n20 ?? 0) + (entry.f === 20 ? 1 : 0), n1: (old?.n1 ?? 0) + (entry.f === 1 ? 1 : 0), last: now };
    Object.defineProperty(people, roller.id, { value: player, enumerable: true, writable: true, configurable: true });
    const oldest = Object.keys(people).sort((a, b) => people[a]!.last - people[b]!.last);
    while (oldest.length > PER_SHARD) delete people[oldest.shift()!];
    await kv.set(key, people);
  }
}

export async function logRoll(ctx: Ctx, guild: string, zone: string, roller: Roller, entry: RollEntry | CoinEntry): Promise<void> {
  try { await ctx.sql.transaction(() => keepRoll(ctx.kv, guild, zone, roller, entry, Date.now())); }
  catch (error) {
    const name = error instanceof Error && /^[A-Za-z]*Error$/.test(error.name) ? error.name : "Error";
    console.warn(`[dice] a roll wasn't kept for the page: ${name}`);
  }
}

export async function clearHistory(kv: Kv, guild: string): Promise<void> {
  for (let slot = 0; slot < CHUNKS; slot++) await kv.delete(`dice:log:${guild}:${slot}`);
  await kv.delete(`dice:stats:${guild}`);
  for (const row of await kv.list(`dice:people:${guild}:`, 1000)) await kv.delete(row.key);
}
