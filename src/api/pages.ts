import type { BotManifest } from "../types.ts";
import type { Db } from "../db.ts";
import { getVersionBlobStore, loadVersionPages } from "../app/version-blobs.ts";
import { MAX_PAGE_PROBLEMS, MORE_PROBLEMS, PAGE_REFUSAL_BUDGET, checkPageUserPaths, compilePage, pageIdOf, type PageCompileResult, type PageContext } from "../shared/pages/compile.ts";
import { isServerField, type ConfigSchema } from "../shared/bot-config.ts";
import type { BotUi } from "../shared/bot-ui.ts";
import { PAGE_LIMITS, prunePage, type PageTree } from "../shared/pages/tree.ts";

/** Field types the server checks before a method runs (src/api/page-fields.ts): pickers, dates and durations. */
const CHECKED_FIELD_TYPES: ReadonlySet<string> = new Set(["channel", "role", "member", "date", "datetime", "duration", "color", "emoji", "time", "picture", "FieldList"]);
const pageAccess = (ui: BotUi | null | undefined) => ({
  data: Object.fromEntries(Object.entries(ui?.data ?? {}).map(([key, spec]) => [key, spec.access])),
  methods: Object.fromEntries(Object.entries(ui?.methods ?? {}).map(([key, spec]) => [key, spec.access])),
});

type PageAvailability = { member: boolean; manager: boolean };
const releasedAvailability = new WeakMap<Db, Map<string, Promise<PageAvailability>>>();

/** About and shared-server lists share both levels by bot and release. Keep at most 500 entries per database, oldest first. */
export async function releasedPageAvailability(db: Db, bot: string, version: number | null): Promise<PageAvailability> {
  if (version === null) return { member: false, manager: false };
  let cache = releasedAvailability.get(db);
  if (!cache) { cache = new Map(); releasedAvailability.set(db, cache); }
  const key = JSON.stringify([bot, version]);
  const cached = cache.get(key);
  if (cached) return cached;
  const pending = db.query<{ pages: PageTree[] | null; blob_key: string | null; inline: boolean; manifest: BotManifest }>(
    "select pages, blob_key, (script is not null) as inline, manifest from bot_versions where bot = $1 and version = $2", [bot, version],
  ).then(async ({ rows: [release] }) => {
    if (!release) return { member: false, manager: false };
    const pages = await loadVersionPages(getVersionBlobStore(db), release);
    return {
      member: hasPageAt(pages, release.manifest.ui, release.manifest.config, "member"),
      manager: hasPageAt(pages, release.manifest.ui, release.manifest.config, "guildAdmin"),
    };
  });
  cache.set(key, pending);
  if (cache.size > 500) cache.delete(cache.keys().next().value!);
  try { return await pending; }
  catch (error) {
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  }
}

/** Whether a released page survives for this viewer, or server settings supply the generated page. */
export function hasPageAt(pages: PageTree[] | null, ui: BotUi | null | undefined, config: ConfigSchema | null | undefined, level: "owner" | "guildAdmin" | "member"): boolean {
  const serverSettings = Object.values(config ?? {}).some(isServerField);
  return pages?.length
    ? pages.some(page => (!isGeneratedPage(page) || serverSettings) && prunePage(page, level, pageAccess(ui)) !== null)
    : level !== "member" && serverSettings;
}

/** Whether a custom page survives for a server admin or member, with the release's handler access. */
export function hasCustomPageForOthers(pages: PageTree[] | null, ui: BotUi | null | undefined): boolean {
  const access = pageAccess(ui);
  return pages?.some(page => !isGeneratedPage(page)
    && (prunePage(page, "guildAdmin", access) !== null || prunePage(page, "member", access) !== null)) ?? false;
}

/** The page a bot with no `ui/` files gets: its settings, for its servers' admins. */
const GENERATED_PAGE = 'import { Page, Settings } from "@camel/ui"; export default (<Page title="Settings" access="guildAdmin"><Settings /></Page>);';

type PagesProblem = { file: string; line: number; message: string; code: string; part: string; prop?: string };
/** Thrown to end the checks across pages once they have said all they will. */
class Full {}

export function customPagePaths(files: Record<string, string>): string[] {
  return Object.keys(files).filter(path => pageIdOf(path) !== null).sort();
}

export function exceedsCustomPageLimit(nextPaths: readonly string[], existingPaths: ReadonlySet<string>, maxPages: number) {
  const paths = [...new Set(nextPaths)];
  const added = paths.filter(path => !existingPaths.has(path));
  return { exceeded: added.length > 0 && paths.length > maxPages, added, current: paths.length - added.length };
}

/** Compile against the loaded backend declaration, identically for checks, previews and releases. */
export function compilePages(files: Record<string, string>, manifest: BotManifest, options?: { maxPages?: number; existingPages?: ReadonlySet<string> }) {
  const pages: PageTree[] = [];
  const compiled: Array<{ path: string; result: Extract<PageCompileResult, { ok: true }> }> = [];
  const problems: PagesProblem[] = [];
  const warnings: string[] = [];
  const entries = Object.entries(files).filter(([path]) => path.startsWith("ui/")).sort(([a], [b]) => a.localeCompare(b));
  const max = options?.maxPages ?? PAGE_LIMITS.pages;
  const checked = exceedsCustomPageLimit(entries.map(([path]) => path), options?.existingPages ?? new Set(), max);
  if (checked.exceeded) {
    problems.push({ file: checked.added.at(-1)!, line: 1, code: "pages_limit", part: "Page", message: `A bot can have at most ${max} pages; combine or remove pages.` });
    return { pages, problems, warnings };
  }
  if (!entries.length) entries.push(["ui/index.tsx", GENERATED_PAGE]);
  for (const [path, source] of entries) {
    // P2 has already validated these closed JSON schemas. The compiler accepts an open schema record.
    const result = compilePage(path, source, {
      config: Object.keys(manifest.config ?? {}),
      configTypes: Object.fromEntries(Object.entries(manifest.config ?? {}).map(([key, field]) => [key, field.type])),
      data: (manifest.ui?.data ?? {}) as unknown as PageContext["data"],
      methods: (manifest.ui?.methods ?? {}) as unknown as PageContext["methods"],
    });
    warnings.push(...result.warnings.map(warning => `${warning.path}:${warning.line}: ${warning.message}`));
    if (result.ok) { pages.push(result.tree); compiled.push({ path, result }); }
    else problems.push(...result.problems.map(({ path, line, message, code, part, prop }) => ({ file: path, line, message, code, part, ...(prop ? { prop } : {}) })));
  }
  // The checks across pages are bounded as one page's are: each refusal counts toward PAGE_REFUSAL_BUDGET, and past it
  // or past MAX_PAGE_PROBLEMS of their own they stop with the line that says there are more.
  let refusals = 0;
  let added = 0;
  const refuse = (problem: PagesProblem) => {
    if (++refusals > PAGE_REFUSAL_BUDGET || added >= MAX_PAGE_PROBLEMS) {
      problems.push({ file: problem.file, line: problem.line, code: "more_problems", part: "Page", message: MORE_PROBLEMS });
      throw new Full();
    }
    added++;
    problems.push(problem);
  };
  try {
    checkAcross(compiled, refuse);
  } catch (error) {
    if (!(error instanceof Full)) throw error;
  }
  return { pages: sortPages(pages), problems, warnings };
}

/** Check the Discord opening page, fields another page shows as names, and a method's Fields and args on every page. */
function checkAcross(compiled: ReadonlyArray<{ path: string; result: Extract<PageCompileResult, { ok: true }> }>, refuse: (problem: PagesProblem) => void): void {
  for (const { path } of compiled.filter(({ result }) => result.tree.activity).slice(1)) {
    refuse({ file: path, line: 1, code: "page_activity_twice", part: "Page", prop: "activity",
      message: `Only one page can open first in Discord. Remove \`activity\` from ${path}.` });
  }
  // Each page's sends against every other page's shown fields at once: a place is refused once, naming the first
  // page (in path order) that shows what it sends.
  for (const sending of compiled) {
    const shown = compiled.flatMap(showing => showing === sending ? [] : showing.result.shownUsers.map(user => ({ ...user, file: showing.path })));
    checkPageUserPaths(shown, sending.result, (sent, message) => {
      refuse({ file: sent.source.path, line: sent.source.line, code: "user_name_sent", part: "Page", message });
    });
  }
  // The server checks a method's picker, date and duration Fields (and any Field with multiple) against every page
  // that asks for them (src/api/page-fields.ts). Such a field must mean the same thing in Forms, Button windows and
  // row templates, including two asks on the same page. Plain text, number, boolean and select Fields are the
  // method's own business, as before kit 3.
  const checked = (field: { type: string; multiple: boolean; checked?: boolean }) => field.checked || field.multiple || CHECKED_FIELD_TYPES.has(field.type);
  // A later Switch can make earlier plain Fields checked too. Decide that before comparing any declarations.
  const hiddenNames = new Set(compiled.flatMap(({ result }) => result.methodFields.filter(field => field.hides).map(field => JSON.stringify([field.method, field.name]))));
  const checkedNames = new Set(compiled.flatMap(({ result }) => result.methodFields.filter(checked).map(field => JSON.stringify([field.method, field.name]))));
  const fields = new Map<string, (typeof compiled)[number]["result"]["methodFields"][number]>();
  for (const { result } of compiled) for (const field of result.methodFields) {
    const key = JSON.stringify([field.method, field.name]);
    const first = fields.get(key);
    if (!first) { fields.set(key, field); continue; }
    if (first.type === field.type && first.multiple === field.multiple) {
      if (checked(field) && !checked(first)) fields.set(key, field);
      continue;
    }
    if (!checkedNames.has(key)) continue;
    if (first.type === "reorder" || field.type === "reorder") {
      refuse({ file: field.source.path, line: field.source.line, code: "field_conflict", part: field.part ?? "Field", prop: "name",
        message: `bot.method("${field.method}") uses ids for its reorder list. Give the other control its own method. For example, write action={bot.method("saveFields")}.` });
      continue;
    }
    const declaration = (entry: typeof field) => entry.type === "FieldList" ? "a FieldList" : `type="${entry.type}"${entry.multiple ? " multiple" : " without multiple"}`;
    const [group, child] = first.name.split("[].");
    const exampleField = `<Field name="${child ?? first.name}" label="Choice" type="${first.type}"${first.multiple ? " multiple" : ""} />`;
    const example = first.type === "FieldList"
      ? `<FieldList name="${first.name}" label="Rows"><Field name="label" label="Label" type="text" /></FieldList>`
      : child ? `<FieldList name="${group}" label="Rows">${exampleField}</FieldList>` : exampleField;
    const problem = {
      file: field.source.path, line: field.source.line, code: "field_conflict", part: field.part ?? "Field",
      prop: first.type !== field.type ? "type" : "multiple",
      message: `The field "${field.name}" for bot.method("${field.method}") disagrees between ${first.source.path} and ${field.source.path}. ${first.source.path} uses ${declaration(first)} and ${field.source.path} uses ${declaration(field)}. Use the same type and multiple everywhere. For example, write ${example} in both places.`,
    };
    refuse(problem);
    if (checked(field) && !checked(first)) fields.set(key, field);
  }
  // An `args` name the server would check as one of the method's checked Fields: a row's channel id sent as an arg
  // would be refused once that channel is gone. Name them apart.
  for (const { result } of compiled) for (const arg of result.methodArgs) {
    const field = fields.get(JSON.stringify([arg.method, arg.name]));
    if (hiddenNames.has(JSON.stringify([arg.method, arg.name]))) {
      refuse({ file: arg.source.path, line: arg.source.line, code: "show_if_arg", part: arg.part, prop: arg.part === "Table" || arg.part === "List" ? "reorderArgs" : "args",
        message: `A Field that can hide cannot share "${arg.name}" with another arg of bot.method("${arg.method}"). Rename the arg or the Field. For example, write args={{ rowId: row.id }}.` });
      continue;
    }
    if (!field || arg.overwritten || !checkedNames.has(JSON.stringify([arg.method, arg.name]))) continue;
    refuse({
      file: arg.source.path, line: arg.source.line, code: "field_arg_clash", part: arg.part, prop: "args",
      message: `bot.method("${arg.method}") gets "${arg.name}" from args here and from a ${field.type} Field in ${field.source.path}. The server checks that Field's value, so give the arg its own name. For example, write args={{ current_${arg.name}: row.${arg.name} }}.`,
    });
  }
  // Missing lists and ids are refused by the server, including calls from old tabs. Every authored caller must send them.
  const callers = compiled.flatMap(({ result }) => result.methodCallers);
  const requirements = new Map<string, { reorder: boolean; lists: Set<string> }>();
  for (const caller of callers) {
    const required = requirements.get(caller.method) ?? { reorder: false, lists: new Set<string>() };
    required.reorder ||= caller.reorder;
    for (const name of caller.lists) required.lists.add(name);
    requirements.set(caller.method, required);
  }
  for (const caller of callers) {
    const required = requirements.get(caller.method)!;
    if (required.reorder && !caller.reorder || required.lists.size && (caller.part !== "Form" || [...required.lists].some(name => !caller.lists.includes(name)))) {
      refuse({ file: caller.source.path, line: caller.source.line, code: "method_callers", part: caller.part, prop: "action",
        message: `bot.method("${caller.method}") ${required.reorder ? "is a reorder method" : `requires every Form to hold the same FieldLists (${[...required.lists].join(", ")})`}. Give this caller its own method. For example, write action={bot.method("saveOther")}.` });
    }
  }
}

/** Order first (index defaults to 0), then path. Copy the list so stored versions stay untouched. */
export function sortPages(pages: readonly PageTree[]): PageTree[] {
  const rank = (page: PageTree) => page.order ?? (page.id === "index" ? 0 : Number.POSITIVE_INFINITY);
  return [...pages].sort((a, b) => rank(a) === rank(b) ? `ui/${a.id}.tsx`.localeCompare(`ui/${b.id}.tsx`) : rank(a) < rank(b) ? -1 : 1);
}

/** Generated Settings sources already stored in releases, before and after access="guildAdmin". */
export const GENERATED_PAGE_HASHES: readonly string[] = ["ea66914f68905f22", "be10f038197b9ee9"];
let generatedHash: string | undefined;
/** Whether a page is the generated Settings page, not one the bot's code has: a stored release's too, by its source. */
export function isGeneratedPage(tree: Pick<PageTree, "id" | "sourceHash">): boolean {
  generatedHash ??= compilePages({}, {} as BotManifest).pages[0]?.sourceHash;
  return tree.id === "index" && (tree.sourceHash === generatedHash || GENERATED_PAGE_HASHES.includes(tree.sourceHash));
}
