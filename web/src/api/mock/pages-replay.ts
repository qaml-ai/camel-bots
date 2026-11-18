import { mayAccess, type PageAccess, type PageItemAccess, type PageTree, type PageViewer } from "@shared/pages";
import { ApiError } from "../types";
import type { PageMentions } from "../pages";

/**
 * Recorded pages, on bot_mochi beside its own (`?mockPages=replay-<module>`, or `replay` for every one): a template
 * module's dashboard page as it compiles, answered with what the module's real handlers answered on a seeded server.
 * tests/page-replay.ts records them into replay/<module>.json, with one command per module (templates/README.md,
 * "Pictures of a module's page"), and tests/page-replay.test.ts fails once one no longer fits its module. Nothing here
 * is written by hand, so the pictures show the module as it is.
 *
 * - Data: the answer recorded for that name and those args (keys in any order). Without one, page 1's answer of the
 *   same fetch without its search (a search, a page nobody recorded), else the handler's empty answer; each miss says
 *   so once in the console (`replay: no recording for …`), so a seed can add it.
 * - Times: every number between 1.5e12 and 2.5e12 in an answer is moved on by how long ago it was recorded (fixed when
 *   the mock first answers), so "5 minutes ago" stays 5 minutes ago; words in answers (`…_line`) stay as recorded.
 *   Args the page sends with such a time in them are moved back before they are looked up.
 * - Methods: the done words recorded for that method and args, else those of the recorded press of that method most
 *   like it, else "Done.". Nothing changes after a press: the page reads the same answers again.
 * - Viewers: the page is pruned by the recorded access, as every mock page is, and a member calling a manager's
 *   handler gets 403.
 */

interface Recorded {
  module: string;
  modules?: string[];
  recordedAt: number;
  tree: PageTree;
  access: { data: Record<string, PageAccess>; methods: Record<string, PageAccess> };
  empty: Record<string, unknown>;
  answers: Array<{ name: string; args: Record<string, unknown>; value: unknown; mentions?: PageMentions }>;
  done: Array<{ method: string; args: Record<string, unknown>; done: string }>;
}

const FILES = import.meta.glob<Recorded>("./replay/*.json", { eager: true, import: "default" });
/** Every recording, by module id. */
export const REPLAYS: Readonly<Record<string, Recorded>> = Object.fromEntries(Object.values(FILES).map(replay => [replay.module, replay]));

/** Whether `set` (a `?mockPages=` value) is recorded pages: `replay`, or `replay-<module>` for a module recorded. */
export const isReplaySet = (set: string | null | undefined): boolean =>
  set === "replay" ? Object.keys(REPLAYS).length > 0 : Boolean(set?.startsWith("replay-") && Object.hasOwn(REPLAYS, set.slice("replay-".length)));
const replaysOf = (set: string | null | undefined): Recorded[] =>
  !isReplaySet(set) ? [] : set === "replay" ? Object.values(REPLAYS) : [REPLAYS[set!.slice("replay-".length)]!];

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
  let index = indexes.get(replay.module);
  if (!index) {
    index = { exact: new Map(), first: new Map() };
    for (const answer of replay.answers) {
      index.exact.set(keyOf(answer.name, answer.args), answer);
      // Page 1's answer without a search stands in for any page or search of the same fetch.
      if ((answer.args.page ?? 1) === 1 && answer.args.q === undefined) index.first.set(keyOf(answer.name, without(answer.args, "page")), answer);
    }
    indexes.set(replay.module, index);
  }
  return index;
}
/** How far the recording's times move: from when it was recorded to when the mock first answered from it. */
function shiftOf(replay: Recorded): number {
  let shift = shifts.get(replay.module);
  if (shift === undefined) {
    shift = Date.now() - replay.recordedAt;
    shifts.set(replay.module, shift);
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
  const near = index.first.get(keyOf(name, without(asked, "page", "q")));
  const key = keyOf(name, args);
  if (!warned.has(key)) {
    warned.add(key);
    console.warn(`replay: no recording for ${key} in ${replay.module}.json: ${near ? "page 1's answer without a search instead" : "its empty answer instead"}`);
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
