import { mayAccess, type PageAccess, type PageItemAccess, type PageTree, type PageViewer } from "@shared/pages";
import { ApiError } from "../types";
import type { PageMentions } from "../pages";
import type { ConfigChannel, ConfigRole, ServerEmoji, ServerMember } from "../types";

/**
 * Recorded pages, on bot_mochi beside its own (`?mockPages=replay-<module>`, or `replay` for every one): a template
 * module's dashboard page as it compiles, answered with what the module's real handlers answered on a seeded server.
 * tests/page-replay.ts records them into replay/<module>.json, with one command per module (templates/README.md,
 * "Pictures of a module's page"), and tests/page-replay.test.ts fails once one no longer fits its module. Nothing here
 * is written by hand, so the pictures show the module as it is.
 *
 * - Data: the answer recorded for that name and those args (keys in any order). Without one, page 1's answer of the
 *   same fetch without its search (a search, a page nobody recorded), else the handler's empty answer; each miss says
 *   so once in the console (`replay: no recording for …`), so a seed can add it. Between the two: the answer of that
 *   name whose args are a subset of the asked ones, the most specific (a live Message in a Form asks with the form's
 *   current values merged over its own args, which were recorded at the defaults).
 * - Times: every number between 1.5e12 and 2.5e12 in an answer is moved on by how long ago it was recorded (fixed when
 *   the mock first answers), so "5 minutes ago" stays 5 minutes ago; words in answers (`…_line`) stay as recorded.
 *   Args the page sends with such a time in them are moved back before they are looked up.
 * - Methods: the done words recorded for that method and args, else those of the recorded press of that method most
 *   like it, else "Done.". Nothing changes after a press: the page reads the same answers again.
 * - Viewers: the page is pruned by the recorded access, as every mock page is, and a member calling a manager's
 *   handler gets 403.
 */

export interface Recorded {
  /** The recording's name: its file's (`moderation`, or a variant's `moderation-empty`). `module` is the page's. */
  name: string;
  module: string;
  modules?: string[];
  recordedAt: number;
  tree: PageTree;
  access: { data: Record<string, PageAccess>; methods: Record<string, PageAccess> };
  /** The server's channels, roles, people and emojis, for the pickers. */
  server: ReplayServer;
  empty: Record<string, unknown>;
  answers: Array<{ name: string; args: Record<string, unknown>; value: unknown; mentions?: PageMentions }>;
  done: Array<{ method: string; args: Record<string, unknown>; done: string }>;
}

// Not eager: the recordings are megabytes of JSON, and every mock load (each test's, the dev server's) would parse them
// all. A file is read only when a page set needs it (loadReplays).
const FILES = import.meta.glob<Omit<Recorded, "name">>("./replay/*.json", { import: "default" });
const FILE_OF = new Map(Object.entries(FILES).map(([path, file]) => [path.slice("./replay/".length, -".json".length), file]));
/** Every recording's name, known without reading one: its file's (a module's, or `<module>-<variant>` for another recording of it). */
export const REPLAY_NAMES: readonly string[] = [...FILE_OF.keys()];

/** Whether `set` (a `?mockPages=` value) is recorded pages: `replay` (each module's own recording), or `replay-<name>` for one recorded. */
export const isReplaySet = (set: string | null | undefined): boolean =>
  set === "replay" ? REPLAY_NAMES.length > 0 : Boolean(set?.startsWith("replay-") && FILE_OF.has(set.slice("replay-".length)));
/**
 * The recordings `set` reads, by name: `replay-<name>`'s one, or each module's own for `replay`. A variant is named
 * `<module>-<variant>`, so a name that starts with another one's and a dash is left out (pages-replay.test.ts holds
 * every module's own recording to being among the rest).
 */
export function replayNamesOf(set: string | null | undefined): string[] {
  if (!isReplaySet(set)) return [];
  if (set !== "replay") return [set!.slice("replay-".length)];
  return REPLAY_NAMES.filter(name => !REPLAY_NAMES.some(other => name.startsWith(`${other}-`)));
}

const loaded = new Map<string, Recorded>();
const loading = new Map<string, Promise<Recorded>>();
/** One recording, read from its file the first time it's asked for. */
export function loadRecording(name: string): Promise<Recorded> {
  let load = loading.get(name);
  if (!load) {
    const file = FILE_OF.get(name);
    if (!file) return Promise.reject(new Error(`replay: no recording named ${name}`));
    load = file().then(replay => {
      const one = { ...replay, name };
      loaded.set(name, one);
      return one;
    });
    loading.set(name, load);
  }
  return load;
}
/**
 * Reads the recordings `set` shows, once, for the functions below, which are synchronous and only look them up: every
 * mock API function that can reach one awaits this first (pages.ts mockPagesReady). Nothing to read for another set.
 */
export async function loadReplays(set: string | null | undefined): Promise<void> {
  await Promise.all(replayNamesOf(set).map(loadRecording));
}
function replaysOf(set: string | null | undefined): Recorded[] {
  const replays = replayNamesOf(set).map(name => {
    const replay = loaded.get(name);
    // A caller that didn't await loadReplays: say so, rather than answer as if the recording weren't there.
    if (!replay) throw new Error(`replay: ${name}.json isn't read yet (await loadReplays first)`);
    return replay;
  });
  return set === "replay" ? replays.filter(replay => replay.name === replay.module) : replays;
}

export interface ReplayServer {
  channels: ConfigChannel[]; roles: ConfigRole[]; members: ServerMember[]; emojis: ServerEmoji[];
}
/** The recorded server's lists for `set`'s pickers (channels, roles, people, emojis), or undefined when `set` isn't recorded pages. */
export function replayServer(set: string | null | undefined): ReplayServer | undefined {
  const replays = replaysOf(set);
  if (!replays.length) return undefined;
  const merged = <K extends keyof ReplayServer>(key: K): ReplayServer[K] => [...new Map((replays.flatMap(replay => replay.server[key] as Array<{ id: string }>)).map(one => [one.id, one])).values()] as ReplayServer[K];
  return structuredClone({ channels: merged("channels"), roles: merged("roles"), members: merged("members"), emojis: merged("emojis") });
}
/** The member search of a recorded server (`?q=`): an id finds that one person; else names and usernames that start with the words, then those that have them. */
export function searchReplayPeople(members: readonly ServerMember[], q: string): ServerMember[] {
  if (/^\d{17,20}$/.test(q.trim())) return members.filter(one => one.id === q.trim());
  const typed = q.trim().toLowerCase().replace(/^@/, "");
  if (!typed) return [];
  const starts = members.filter(one => one.name.toLowerCase().startsWith(typed) || one.username.startsWith(typed));
  const has = members.filter(one => !starts.includes(one) && (one.name.toLowerCase().includes(typed) || one.username.includes(typed)));
  return [...starts, ...has].slice(0, 25);
}

/** The recorded pages of `set`, for bot_mochi's list. */
export const replayTrees = (set: string | null | undefined): PageTree[] => replaysOf(set).map(replay => replay.tree);
/** `base` with the access of `set`'s handlers, for pruning; `base` itself when `set` isn't recorded pages. */
export function replayAccess<T extends PageItemAccess>(set: string | null | undefined, base: T): T | PageItemAccess {
  const replays = replaysOf(set);
  if (!replays.length) return base;
  return {
    data: Object.assign({}, base.data, ...replays.map(replay => replay.access.data)),
    methods: Object.assign({}, base.methods, ...replays.map(replay => replay.access.methods)),
  };
}

/** A value with its object keys sorted, at every depth: how args are compared (tests/page-replay.ts `sorted`). */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted((value as Record<string, unknown>)[key])]));
}
const keyOf = (name: string, args: Record<string, unknown>) => `${name} ${JSON.stringify(sorted(args))}`;
const without = (args: Record<string, unknown>, ...names: string[]) => Object.fromEntries(Object.entries(args).filter(([name]) => !names.includes(name)));

const isTime = (value: unknown): value is number => typeof value === "number" && value >= 1.5e12 && value <= 2.5e12;
/** Every time in a value moved by `by` ms (a copy). */
function moved<T>(value: T, by: number): T {
  if (isTime(value)) return (value + by) as T;
  if (Array.isArray(value)) return value.map(one => moved(one, by)) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, moved(one, by)])) as T;
}

interface Index { exact: Map<string, Recorded["answers"][number]>; first: Map<string, Recorded["answers"][number]> }
const indexes = new Map<string, Index>();
const shifts = new Map<string, number>();
const warned = new Set<string>();
function indexOf(replay: Recorded): Index {
  let index = indexes.get(replay.name);
  if (!index) {
    index = { exact: new Map(), first: new Map() };
    for (const answer of replay.answers) {
      index.exact.set(keyOf(answer.name, answer.args), answer);
      // Page 1's answer without a search stands in for any page or search of the same fetch.
      if ((answer.args.page ?? 1) === 1 && answer.args.q === undefined) index.first.set(keyOf(answer.name, without(answer.args, "page")), answer);
    }
    indexes.set(replay.name, index);
  }
  return index;
}
/** The recorded answer of `name` whose args are all among `asked` (equal values), the one with the most keys. */
function subsetOf(replay: Recorded, name: string, asked: Record<string, unknown>): Recorded["answers"][number] | undefined {
  const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
  let best: Recorded["answers"][number] | undefined;
  for (const answer of replay.answers) {
    if (answer.name !== name) continue;
    const keys = Object.keys(answer.args);
    if (!keys.every(key => Object.hasOwn(asked, key) && same(answer.args[key], asked[key]))) continue;
    if (!best || keys.length > Object.keys(best.args).length) best = answer;
  }
  return best;
}
/** How far the recording's times move: from when it was recorded to when the mock first answered from it. */
function shiftOf(replay: Recorded): number {
  let shift = shifts.get(replay.name);
  if (shift === undefined) {
    shift = Date.now() - replay.recordedAt;
    shifts.set(replay.name, shift);
  }
  return shift;
}
function allowed(viewer: PageViewer, access: PageAccess | undefined) {
  if (!mayAccess(viewer, access ?? "owner")) throw new ApiError(403, "forbidden", "You no longer have access");
}

/**
 * A recorded page's data: its answer as the server sends it (`value`, and the names of the ids in it, `mentions`), or
 * undefined when `name` isn't a handler of `set`'s pages (the other mocks answer it).
 */
export function replayData(set: string | null | undefined, name: string, args: Record<string, unknown>, viewer: PageViewer): { value: unknown; mentions?: PageMentions } | undefined {
  const replay = replaysOf(set).find(one => Object.hasOwn(one.access.data, name));
  if (!replay) return undefined;
  allowed(viewer, replay.access.data[name]);
  const shift = shiftOf(replay), asked = moved(args, -shift), index = indexOf(replay);
  const found = index.exact.get(keyOf(name, asked));
  if (found) return { value: moved(found.value, shift), ...(found.mentions ? { mentions: structuredClone(found.mentions) } : {}) };
  const near = index.first.get(keyOf(name, without(asked, "page", "q"))) ?? subsetOf(replay, name, asked);
  const key = keyOf(name, args);
  if (!warned.has(key)) {
    warned.add(key);
    console.warn(`replay: no recording for ${key} in ${replay.name}.json: ${near ? "page 1's answer, or the most specific recorded subset of its args, instead" : "its empty answer instead"}`);
  }
  if (near) return { value: moved(near.value, shift), ...(near.mentions ? { mentions: structuredClone(near.mentions) } : {}) };
  return { value: structuredClone(replay.empty[name] ?? null) };
}

/** A recorded page's method: the done words for it, or undefined when `method` isn't one of `set`'s pages'. */
export function replayCall(set: string | null | undefined, method: string, args: Record<string, unknown>, viewer: PageViewer): { done: string } | undefined {
  const replay = replaysOf(set).find(one => Object.hasOwn(one.access.methods, method));
  if (!replay) return undefined;
  allowed(viewer, replay.access.methods[method]);
  const asked = sorted(moved(args, -shiftOf(replay))) as Record<string, unknown>;
  const presses = replay.done.filter(press => press.method === method);
  const alike = (press: Recorded["done"][number]) => Object.entries(asked).filter(([name, value]) => JSON.stringify(sorted(press.args[name])) === JSON.stringify(value)).length;
  const exact = presses.find(press => keyOf(method, press.args) === keyOf(method, asked));
  const best = exact ?? presses.reduce<Recorded["done"][number] | undefined>((most, press) => (!most || alike(press) > alike(most) ? press : most), undefined);
  return { done: best?.done ?? "Done." };
}

/** For tests: times move again from the next answer, and every miss is said again. */
export function resetReplay() {
  shifts.clear();
  warned.clear();
}
