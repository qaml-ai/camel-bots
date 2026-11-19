/**
 * Whether a bot of template modules will load: its code within what v8-exec takes to load it (bundle.ts's
 * loadCharacters, against SANDBOX_LIMITS.codeCharacters), and its named modals ("forms" to the person) within
 * Limits.modals. Past either, the bot is refused by its check after the files are written ("Invalid or oversized code",
 * "manifest.modals: at most 25 modals"), so they are checked first where modules are written (draft.ts: use_template
 * and create_bot's templates) and where a template update moves them (update.ts), and the person is told in words.
 */
import { posix } from "node:path";
import { pathToFileURL } from "node:url";
import { Limits } from "../discord/api.ts";
import { BundleError, builds } from "../runtime/build.ts";
import { loadCharacters } from "../runtime/bundle.ts";
import { SANDBOX_LIMITS } from "../runtime/codemode.ts";
import { templateModule, TEMPLATES } from "./assemble.ts";

/** The two limits: v8-exec's code characters, and a manifest's named modals. */
export const FIT_LIMITS = Object.freeze({ characters: SANDBOX_LIMITS.codeCharacters, forms: Limits.modals });

/** A bot's code, as its check bundles it (src/api/bots.ts, codeOf): notes and pages are not code. */
const codeOf = (files: Readonly<Record<string, string>>) => Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md") && !path.startsWith("ui/")));

/** The characters v8-exec would get to load the bot these files make, from `entry`; null when they don't build (check says why). */
export async function loadSize(files: Readonly<Record<string, string>>, entry = "bot.ts"): Promise<number | null> {
  try { return loadCharacters(await builds.bundle(codeOf(files), entry)); }
  catch (error) { if (error instanceof BundleError) return null; throw error; }
}

/**
 * The named modals of a bot composed of these template modules, as lib/core's compose merges them (its own and each
 * module's), and each module's own; null when they don't compose. Read from the templates' code, which runs nothing at
 * load but defineModule (assemble.ts's moduleFacts), never from a bot's: its own module's modals aren't counted.
 */
export async function templateForms(ids: readonly string[], dir = TEMPLATES): Promise<{ total: number; byModule: Record<string, number> } | null> {
  type Composable = { manifest?: { modals?: object } };
  try {
    const core = await import(pathToFileURL(posix.join(dir, "lib", "core", "index.ts")).href) as { compose(modules: Composable[], options?: object): Composable };
    const modules = await Promise.all(ids.map(async id => (await import(pathToFileURL(posix.join(dir, "lib", id, "index.ts")).href)).default as Composable));
    const forms = (module: Composable) => Object.keys(module.manifest?.modals ?? {}).length;
    return { total: forms(core.compose(modules, { storage: "server" })), byModule: Object.fromEntries(ids.map((id, at) => [id, forms(modules[at]!)])) };
  } catch {
    return null;
  }
}

/** The ids with the most of `weight`, largest first, ties by id: the two to name. */
export function largest(weights: Readonly<Record<string, number>>, count = 2): string[] {
  return Object.entries(weights).filter(([, weight]) => weight > 0).sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, count).map(([id]) => id);
}

const either = (ids: readonly string[]) => ids.length > 1 ? `${ids.slice(0, -1).join(", ")} or ${ids.at(-1)}` : ids[0] ?? "a module";

/** What use_template says, for the person, when the modules would make the bot too big to load. `adding`: to a bot it is. */
export const tooBigWords = (ids: readonly string[], adding: boolean) => adding
  ? `These modules would make the bot too big, so nothing was added. Drop ${either(ids)}, the largest, or add fewer.`
  : `These modules are too big for one bot together, so nothing was written. Drop ${either(ids)}, the largest, or pick fewer.`;
/** When the bot is too big without the modules asked for: dropping them wouldn't help. */
export const TOO_BIG_ALREADY = "This bot is too big already, so nothing was added. Its own code needs to get smaller before more modules fit.";
/** What use_template says when the modules would give the bot more forms (named modals) than a bot may have. */
export const tooManyFormsWords = (ids: readonly string[], adding: boolean) => adding
  ? `These modules would give the bot too many forms, so nothing was added. Drop ${either(ids)}, which have the most, or add fewer.`
  : `These modules have too many forms for one bot together, so nothing was written. Drop ${either(ids)}, which have the most, or pick fewer.`;

/** What a template update says of a module it leaves out, because moving it would take the bot past a limit. */
export const heldWords = (id: string, limit: "size" | "forms") => limit === "size"
  ? `The ${id} update would make this bot too big, so it's left out. The rest of the update still goes.`
  : `The ${id} update would give this bot too many forms, so it's left out. The rest of the update still goes.`;
/** When even lib/core's update alone would take the bot past a limit. */
export const UPDATE_TOO_BIG = "This update would make the bot too big to run, so it wasn't applied. The bot stays as it is.";

/** A module a template update leaves out, and why, in words for the owner. */
export interface Held { module: string; limit: "size" | "forms"; why: string }

/** The modal names a template module declares in its latest version (templates/lib/<id>/), or none when it can't be read. */
async function moduleForms(id: string, dir: string): Promise<string[]> {
  try {
    const module = (await import(pathToFileURL(posix.join(dir, "lib", id, "index.ts")).href)).default as { manifest?: { modals?: object } };
    return Object.keys(module.manifest?.modals ?? {});
  } catch {
    return [];
  }
}

/**
 * Which modules a template update leaves out so the bot still loads. `moves` (planUpdate's files) are applied to the
 * bot's `sources`; while the result's code is past what v8-exec takes, the moved module whose moves add the most code is
 * left as the bot has it, then the next. Then forms: the bot's live modals (`liveForms`, its manifest's names, its own
 * module's too) and the names each moved module's latest version adds; while past Limits.modals, the module adding the
 * most is left out. lib/core is never left out: when the bot is still too big without any module's move, `whole` says
 * so and nothing should move. A bot whose files don't build is left to its check, which says why.
 */
export async function heldModules(sources: Readonly<Record<string, string>>, moves: ReadonlyArray<{ path: string; after?: string }>, liveForms: readonly string[], dir = TEMPLATES): Promise<{ held: Held[]; whole: boolean }> {
  const moduleOf = (path: string) => { const id = templateModule(path); return id && id !== "core" ? id : null; };
  const moved = [...new Set(moves.map(move => moduleOf(move.path)).filter((id): id is string => id !== null))];
  const after = (left: ReadonlySet<string>) => {
    const files = { ...sources };
    for (const move of moves) {
      if (left.has(moduleOf(move.path) ?? "")) continue;
      if (move.after === undefined) delete files[move.path];
      else files[move.path] = move.after;
    }
    return files;
  };
  const left = new Set<string>();
  const held: Held[] = [];
  const leave = (id: string, limit: Held["limit"]) => { left.add(id); held.push({ module: id, limit, why: heldWords(id, limit) }); };
  let size = await loadSize(after(left));
  if (size === null) return { held, whole: false };
  if (size > FIT_LIMITS.characters) {
    const code = (path: string) => !path.endsWith(".md") && !path.startsWith("ui/");
    const growth: Record<string, number> = Object.fromEntries(moved.map(id => [id, 0]));
    for (const move of moves) {
      const id = moduleOf(move.path);
      if (id && code(move.path)) growth[id]! += Buffer.byteLength(move.after ?? "") - Buffer.byteLength(sources[move.path] ?? "");
    }
    for (const id of largest(growth, moved.length)) {
      leave(id, "size");
      size = await loadSize(after(left)) ?? size;
      if (size <= FIT_LIMITS.characters) break;
    }
    if (size > FIT_LIMITS.characters) return { held, whole: true };
  }
  const live = new Set(liveForms);
  const adds = Object.fromEntries(await Promise.all(moved.filter(id => !left.has(id)).map(async id => [id, (await moduleForms(id, dir)).filter(name => !live.has(name))] as const)));
  const forms = () => new Set([...live, ...Object.entries(adds).filter(([id]) => !left.has(id)).flatMap(([, names]) => names)]).size;
  if (forms() > FIT_LIMITS.forms) {
    for (const id of largest(Object.fromEntries(Object.entries(adds).map(([id, names]) => [id, names.length])), moved.length)) {
      leave(id, "forms");
      if (forms() <= FIT_LIMITS.forms) break;
    }
  }
  return { held, whole: false };
}
