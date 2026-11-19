/**
 * Whether a bot of template modules will load: its code within what v8-exec takes to load it (bundle.ts's
 * loadCharacters, against SANDBOX_LIMITS.codeCharacters), and its named modals ("forms" to the person) within
 * Limits.modals. Past either, the bot is refused by its check after the files are written ("Invalid or oversized code",
 * "manifest.modals: at most 25 modals"), so they are checked first where modules are written (draft.ts: use_template
 * and create_bot's templates) and where a template update moves them (update.ts), and the person is told in words.
 */
import { posix } from "node:path";
import { pathToFileURL } from "node:url";
import type { Db } from "../db.ts";
import { Limits } from "../discord/api.ts";
import { BundleError, builds } from "../runtime/build.ts";
import { loadCharacters } from "../runtime/bundle.ts";
import { SANDBOX_LIMITS } from "../runtime/codemode.ts";
import { TEMPLATES } from "./assemble.ts";

/**
 * Room an event's run needs beyond the load (run.ts's sandboxCode writes the event, the config values, the secrets'
 * stand-ins and the command prefix into the same code as JSON literals, a `<` as six characters): a full form submit is
 * about 21K characters and a full page call about 33K (PAGE_LIMITS.argsBytes), so 48,000 holds either with room for
 * the rest. A full webhook (about 375K: its body as base64) doesn't fit in it; no template module has a webhook.
 * Measured by the fit review, 2026-11-18.
 */
export const EVENT_RESERVE = 48_000;

/** The two limits: v8-exec's code characters, less an event's room, and a manifest's named modals. */
export const FIT_LIMITS = Object.freeze({ characters: SANDBOX_LIMITS.codeCharacters - EVENT_RESERVE, forms: Limits.modals });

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
export async function templateForms(ids: readonly string[], dir = TEMPLATES): Promise<{ total: number; names: string[]; byModule: Record<string, number> } | null> {
  type Composable = { manifest?: { modals?: object } };
  try {
    const core = await import(pathToFileURL(posix.join(dir, "lib", "core", "index.ts")).href) as { compose(modules: Composable[], options?: object): Composable };
    const modules = await Promise.all(ids.map(async id => (await import(pathToFileURL(posix.join(dir, "lib", id, "index.ts")).href)).default as Composable));
    const forms = (module: Composable) => Object.keys(module.manifest?.modals ?? {});
    const names = forms(core.compose(modules, { storage: "server" }));
    return { total: names.length, names, byModule: Object.fromEntries(ids.map((id, at) => [id, forms(modules[at]!).length])) };
  } catch {
    return null;
  }
}

/**
 * The named modals of a bot's live version (its release), its own module's among them; none for a bot never released.
 * A template module's names are counted with these, so forms a bot has of its own count too (draft.ts, update.ts).
 */
export async function liveForms(db: Pick<Db, "query">, bot: string): Promise<string[]> {
  const { rows: [live] } = await db.query<{ modals: Record<string, unknown> | null }>(
    "select v.manifest->'modals' as modals from bot_releases r join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1", [bot]);
  return Object.keys(live?.modals ?? {});
}

/** The ids with the most of `weight`, largest first, ties by id: the two to name. */
export function largest(weights: Readonly<Record<string, number>>, count = 2): string[] {
  return Object.entries(weights).filter(([, weight]) => weight > 0).sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, count).map(([id]) => id);
}

const either = (ids: readonly string[]) => ids.length > 1 ? `${ids.slice(0, -1).join(", ")} or ${ids.at(-1)}` : ids[0] ?? "a module";
const most = (ids: readonly string[]) => ids.length > 1 ? "which have the most" : "which has the most";

/** What use_template says, for the person, when the modules would make the bot too big to load. `adding`: to a bot it is. */
export const tooBigWords = (ids: readonly string[], adding: boolean) => adding
  ? `These modules would make the bot too big, so nothing was added. Drop ${either(ids)}, the largest, or add fewer.`
  : `These modules are too big for one bot together, so nothing was written. Drop ${either(ids)}, the largest, or pick fewer.`;
/** When the bot is too big without the modules asked for: dropping them wouldn't help. */
export const TOO_BIG_ALREADY = "This bot is too big already, so nothing was added. Its own code needs to get smaller before more modules fit.";
/** What use_template says when the modules would give the bot more forms (named modals) than a bot may have. */
export const tooManyFormsWords = (ids: readonly string[], adding: boolean) => adding
  ? `These modules would give the bot too many forms, so nothing was added. Drop ${either(ids)}, ${most(ids)}, or add fewer.`
  : `These modules have too many forms for one bot together, so nothing was written. Drop ${either(ids)}, ${most(ids)}, or pick fewer.`;
/** When the bot's forms are past the limit whichever module is added: dropping them wouldn't help. */
export const FORMS_ALREADY = "This bot has too many forms already, so nothing was added. It needs fewer forms of its own before more modules fit.";

/** What a template update says when it would take the bot past a limit: it waits whole, its fixes still pending. */
export const UPDATE_WAITS: Readonly<Record<FitLimit, string>> = Object.freeze({
  size: "This update would make the bot too big to run, so it's waiting. Ask camel-builder to drop a module you don't use, then update.",
  forms: "This update would give the bot too many forms, so it's waiting. Ask camel-builder to drop a module you don't use, then update.",
});

/** The limit a bot is past: v8-exec's code size, or a manifest's named modals. */
export type FitLimit = "size" | "forms";

/**
 * The limit the bot these files make would be past, or null when it fits: its load size first, then its forms (the
 * names its template `modules` compose to, as they are in `dir`, with `live`, its live manifest's (liveForms), its own module's
 * among them). A template update checks the files it would release this way (update.ts), the moves of its fixes with or
 * without pages: a page isn't code, so it changes neither. Files that don't build are left to the check, which says why.
 */
export async function pastLimit(files: Readonly<Record<string, string>>, modules: readonly string[], live: readonly string[], dir = TEMPLATES): Promise<FitLimit | null> {
  const size = await loadSize(files);
  if (size !== null && size > FIT_LIMITS.characters) return "size";
  const forms = await templateForms(modules, dir);
  if (forms && new Set([...forms.names, ...live]).size > FIT_LIMITS.forms) return "forms";
  return null;
}
