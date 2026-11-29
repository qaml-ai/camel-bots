import type { Db } from "../db.ts";
import { transaction } from "../db.ts";
import type { Bots as BotsService } from "../api/bots.ts";
import type { Drafts } from "../api/drafts.ts";
import { ApiError, notFound } from "../api/http.ts";
import { BOT_BANNED_REFUSAL, botBanned, botBannedError } from "../app/bans.ts";
import type { Versions } from "../app/versions.ts";
import { PAGE_LIMITS as UI_LIMITS } from "../shared/bot-ui.ts";
import { PAGE_LIMITS } from "../shared/pages/tree.ts";
import { botTs, coreVersion, isPagePath, pagePath, PAGES_CORE, readCatalog, resolveModules, templateFiles, templateModule, TEMPLATES, UI_EXPORT_HOW, uiExportEdit, type CatalogEntry } from "./assemble.ts";
import { readChangelog, type Changelog, type ChangelogEntry } from "./changelog.ts";
import { liveForms, pastLimit, UPDATE_WAITS, type FitLimit } from "./fit.ts";
import { fileHash, readCopies, recordCopies, type TemplateCopy } from "./record.ts";
import { readReleased, releasedMatch, latestOf } from "./released.ts";
import { readReleasedUi } from "./released-ui.ts";

export type Released = ReturnType<typeof readReleased>;
export type UpdateState = "current" | "not_template_bot" | "no_source" | "ready" | "held" | "blocked" | "manual_data";
export interface UpdateFile {
  path: string;
  /**
   * `removed`: a file the templates dropped, which the bot has untouched. `deleted`: the owner deleted it, and an update
   * restores it. `page`: a module's dashboard page the bot never had, added as the latest release has it, and `export`:
   * bot.ts gaining the two lines that page needs, Ui in its type import and the ui export (uiExportEdit). Those two
   * come only on the owner's request.
   */
  action: "update" | "add" | "edited" | "deleted" | "removed" | "page" | "export";
  baseVersion: number;
  before?: string;
  /** Absent for a file the templates removed. */
  after?: string;
}
/** Why a module's page the bot never had is not added. */
export type PageSkipReason = "deleted" | "core" | "own_code" | "not_asked" | "settings" | "bot_ts" | "budget" | "page_cap" | "check" | "too_big";
export interface PageSkip {
  path: string;
  reason: PageSkipReason;
  /** Words camel-builder can tell the owner. */
  why: string;
  /** `bot_ts`: what to put in bot.ts by hand, with the owner's yes (UI_EXPORT_HOW). The next request adds the page. */
  add?: string;
}
/** The dashboard pages of the bot's modules that it never had: what an owner's request adds, and what it doesn't. */
export interface PagePlan {
  /** ui/<id>.tsx each, in compose order. */
  add: string[];
  /** bot.ts gets the `ui` export ("added"), has it already ("has"), or is left alone (null: no page is added). */
  botTs: "added" | "has" | null;
  /** The export goes into a bot.ts as generated, which becomes what a new bot with these modules has. */
  generated?: boolean;
  skipped: PageSkip[];
}
export interface UpdatePlan {
  state: UpdateState;
  pending: ChangelogEntry[];
  /** D: only the files whose contents would change, by path. */
  files: UpdateFile[];
  reasons: string[];
  fromTemplates: number;
  toTemplates: number;
  /**
   * Module pages the bot never had (planPages), worked out in every mode; their files are in `files` only on request.
   * Absent for a plan that can't move (no sources, not a template bot, blocked by an edit, or a data fix pending).
   */
  pages?: PagePlan;
}
export interface PlanInput {
  sources: Readonly<Record<string, string>> | null;
  latest: Readonly<Record<string, string>>;
  released: Released;
  changelog: Changelog;
  catalog: readonly CatalogEntry[];
  records?: readonly Pick<TemplateCopy, "path" | "hash" | "version">[];
  /**
   * The owner asked (mode "request"): the pages in `pages.add` and bot.ts's export go into `files`, and hold the plan for
   * that request. Otherwise they are only reported: an automatic update never adds a page.
   */
  pages?: boolean;
  /**
   * With `pages`: the module ids whose pages the owner said yes to (update_templates' `pages`). Any other is not added,
   * and [] is the fixes alone, every one of them as without pages. Absent: every page the plan has.
   */
  asked?: readonly string[];
  /** How many page data and methods each module has released (templates/released-ui.json), by module id. */
  handlers?: Readonly<Record<string, { data: number; methods: number }>>;
  /** The live manifest has settings fields (`config`), so with no page of its own the bot has a Settings page. */
  ownSettings?: boolean;
}

/**
 * A page with a record and no file: taken out after it was added (a rollback to before that takes its record too, as
 * an undo does: Bots.rollback), so it stays out until the owner names it again.
 */
export const PAGE_TAKEN_OUT = "It was taken out of this bot after it was added, so an update adds it again only if the owner asks for it back: update_templates with its module id in pages.";
/** A page the owner didn't say yes to: it waits, and the next request offers it again. */
export const PAGE_NOT_ASKED = "It isn't among the pages the owner said yes to, so it isn't added. template_updates offers it again.";
/** A module's code, for the pages rule: what must be the template's for its page to be added. */
const MODULE_CODE = /\.m?[tj]s$/;

/**
 * The pages of installed modules the bot never had, on `after` (its sources with this plan's moves). One is added at
 * the latest release where the bot has no file at its path and no record of one (a record and no file: the owner
 * deleted it), lib/core can hold pages (PAGES_CORE), and the code under the page is the template's: every file of the
 * module and of lib/core, whose compose.ts checks every page call. Then the pages go in compose order while: the bot
 * keeps a Settings page of its own (a bot with no page and settings fields has one, and any page would take its place);
 * bot.ts takes the export by uiExportEdit, or has it; the modules' handlers fit a bot's (an export not there yet hands
 * over every installed module's); and the bot stays within its ten pages. A page at the path already, the bot's own or
 * a copy, is the moving rules' (planUpdate).
 */
function planPages(input: PlanInput, after: Readonly<Record<string, string>>, installed: readonly string[], recorded: ReadonlySet<string>): { plan: PagePlan; botTs?: string } {
  const { latest, handlers = {}, ownSettings = false } = input;
  const plan: PagePlan = { add: [], botTs: null, skipped: [] };
  const skip = (path: string, reason: PageSkipReason, why: string, add?: string) => { plan.skipped.push({ path, reason, why, ...(add ? { add } : {}) }); };
  const core = coreVersion(after["lib/core/version.ts"]) ?? 1;
  let wanted: string[] = [];
  for (const id of installed) {
    const path = pagePath(id);
    if (!Object.hasOwn(latest, path) || Object.hasOwn(after, path)) continue;
    // Out by the owner's hand stays out, but for the owner's yes to it by name.
    if (recorded.has(path) && !input.asked?.includes(id)) { skip(path, "deleted", PAGE_TAKEN_OUT); continue; }
    if (core < PAGES_CORE) { skip(path, "core", `The bot's lib/core is version ${core}, older than pages need (version ${PAGES_CORE}).`); continue; }
    // lib/core's too: who may read and act through a page is checked there (compose.ts: uiFor, admit), not in the module.
    const code = (files: Readonly<Record<string, string>>) => Object.keys(files).filter(file => (file.startsWith(`lib/${id}/`) || file.startsWith("lib/core/")) && MODULE_CODE.test(file));
    const own = [...new Set([...code(latest), ...code(after)])].sort().find(file => after[file] !== latest[file]);
    if (own) { skip(path, "own_code", `${own} is this bot's own version, so the ${id} dashboard page isn't added: the page is made for the template's code.`); continue; }
    wanted.push(path);
  }
  // Only what the owner said yes to: no to a page is never no to the fixes, which go all the same.
  if (input.asked) {
    const yes = new Set(input.asked);
    for (const path of wanted) if (!yes.has(templateModule(path)!)) skip(path, "not_asked", PAGE_NOT_ASKED);
    wanted = wanted.filter(path => yes.has(templateModule(path)!));
  }
  if (!wanted.length) return { plan };
  const every = (reason: PageSkipReason, why: string, add?: string) => { for (const path of wanted) skip(path, reason, why, add); return { plan }; };
  const pages = Object.keys(after).filter(path => path.startsWith("ui/"));
  if (!pages.length && ownSettings) return every("settings", "The bot's Settings page on the web would go: a bot has it only while it has no page of its own.");
  const edit = uiExportEdit(after["bot.ts"]);
  if ("why" in edit) return every("bot_ts", edit.why, edit.byHand ? UI_EXPORT_HOW : undefined);
  if ("botTs" in edit) {
    const count = (op: "data" | "methods") => installed.reduce((sum, id) => sum + (handlers[id]?.[op] ?? 0), 0);
    const data = count("data"), methods = count("methods");
    if (data > UI_LIMITS.items || methods > UI_LIMITS.items) {
      return every("budget", `The bot's modules have ${data} page data and ${methods} page methods: a bot has ${UI_LIMITS.items} of each at most.`);
    }
  }
  const room = Math.max(0, PAGE_LIMITS.pages - pages.length);
  plan.add = wanted.slice(0, room);
  for (const path of wanted.slice(room)) skip(path, "page_cap", `The bot would have ${pages.length + wanted.length} pages: a bot has ${PAGE_LIMITS.pages} at most.`);
  if (!plan.add.length) return { plan };
  if ("has" in edit) return { plan: { ...plan, botTs: "has" } };
  const generated = (["server", "bot"] as const).some(storage => after["bot.ts"] === botTs(installed, false, storage));
  return { plan: { ...plan, botTs: "added", ...(generated ? { generated } : {}) }, botTs: edit.botTs };
}

const READY = "Every pending fix is a safety fix without data changes, and every changed file is untouched.";


/** Plan from the live sources. No reads, writes, or changes to the input. */
export function planUpdate(input: PlanInput): UpdatePlan {
  const { sources, latest, released, changelog, catalog } = input;
  const toTemplates = Math.max(...Object.keys(released.versions).map(Number));
  const result: UpdatePlan = { state: "current", pending: [], files: [], reasons: [], fromTemplates: changelog.baseline, toTemplates };
  if (!sources) return { ...result, state: "no_source", reasons: ["The live version's sources were not recorded."] };
  if (!Object.hasOwn(sources, "lib/core/index.ts")) return { ...result, state: "not_template_bot", reasons: ["The live version has no lib/core/index.ts."] };
  // A dependency absent from the bot is not added here: that would require changing bot.ts too.
  const modules = new Set(["core", ...catalog.filter(entry => entry.kind === "module" && Object.hasOwn(sources, `lib/${entry.id}/index.ts`)).map(entry => entry.id)]);
  const belongs = (path: string) => path.startsWith("lib/") && modules.has(path.split("/")[1]);
  // The page of a module the bot has (ui/<id>.tsx): planned by rules of its own, below, and by none of `belongs`'s.
  const isPage = (path: string) => isPagePath(path) && modules.has(templateModule(path)!);
  const records = new Map((input.records ?? []).map(record => [record.path, record]));
  const paths = Object.keys(latest).filter(belongs).sort();
  const unknownBase = paths.some(path => Object.hasOwn(sources, path) && !records.has(path)
    && !releasedMatch(released, path, sources[path]).versions.length);
  const bases = new Map<string, number>();
  for (const path of paths) {
    if (!Object.hasOwn(sources, path)) {
      // Absence can match a release before a file was added, even when every existing copy matches the target.
      // A recorded copy instead proves that the owner deleted it.
      const absent = Object.keys(released.versions).map(Number).filter(version => !Object.hasOwn(released.versions[version], path));
      if (!records.has(path) && absent.length) bases.set(path, Math.max(...absent));
      continue;
    }
    const matches = releasedMatch(released, path, sources[path]).versions;
    bases.set(path, matches.length ? Math.max(...matches) : records.get(path)?.version ?? changelog.baseline);
  }
  // Identical files (or absent additions) can match several releases. Use the oldest of their greatest matches.
  result.fromTemplates = bases.size ? Math.min(...bases.values()) : changelog.baseline;
  // A file a release had and the newest one no longer does: the templates removed it, and it goes from the bot too. A
  // file the owner added under a module (never released) is theirs and stays.
  const onceReleased = new Set(Object.values(released.versions).flatMap(files => Object.keys(files)));
  const removed = Object.keys(sources).filter(path => belongs(path) && !Object.hasOwn(latest, path) && onceReleased.has(path));
  for (const path of [...new Set([...paths, ...removed])].sort()) {
    const before = sources[path], after = latest[path];
    if (before === after) continue;
    const record = records.get(path);
    const baseVersion = bases.get(path) ?? record?.version ?? result.fromTemplates;
    if (after === undefined) {
      // An untouched copy goes; one the owner edited blocks the move, as any other edit does.
      const untouched = (record && fileHash(before) === record.hash) || releasedMatch(released, path, before).versions.length > 0;
      result.files.push({ path, action: untouched ? "removed" : "edited", baseVersion, ...(before !== undefined ? { before } : {}) });
      continue;
    }
    let action: UpdateFile["action"];
    if (before === undefined) {
      const existed = Object.hasOwn(released.versions[baseVersion] ?? {}, path);
      action = record || existed || unknownBase ? "deleted" : "add";
    } else {
      const untouched = (record && fileHash(before) === record.hash) || releasedMatch(released, path, before).versions.length > 0;
      action = untouched ? "update" : "edited";
    }
    // An owner's edit to a file no fix has changed since the bot's base is theirs alone: it is not part of this move.
    if ((action === "edited" || action === "deleted") && released.versions[baseVersion]?.[path] === fileHash(after)) continue;
    result.files.push({ path, action, baseVersion, ...(before !== undefined ? { before } : {}), after });
  }
  // A module's dashboard page (ui/<id>.tsx) is the owner's to change, more than any other template file, and it is
  // looser than code: a page only calls its module's page handlers by name, and those names are add-only
  // (templates/README.md). So a page never blocks and is never restored: the copy the bot got, untouched, moves with
  // the rest; one the owner edited, wrote themselves or deleted is left exactly as it is. A page the bot never had is
  // planPages' (below), added only on the owner's request.
  // (Pages sort after every lib/ path, so `files` stays in path order.)
  for (const path of [...new Set([...Object.keys(latest), ...onceReleased])].filter(isPage).sort()) {
    const before = sources[path], after = latest[path];
    if (before === undefined || before === after) continue;
    const record = records.get(path);
    const matches = releasedMatch(released, path, before).versions;
    const copied = record !== undefined && fileHash(before) === record.hash;
    if (!matches.length && !copied) continue;
    const baseVersion = matches.length ? Math.max(...matches) : record!.version;
    result.files.push({ path, action: after === undefined ? "removed" : "update", baseVersion, before, ...(after !== undefined ? { after } : {}) });
  }
  const byPath = new Map(result.files.map(file => [file.path, file]));
  result.pending = changelog.entries.filter(entry => entry.files.some(path => {
    // A fix to a page is pending only for a bot whose copy of the page moves, or goes when the release removes it (so
    // that entry's kind decides, as for any other change).
    if (isPage(path)) return byPath.has(path) && byPath.get(path)!.baseVersion < entry.version;
    if (!belongs(path) || !Object.hasOwn(latest, path)) return false;
    const file = byPath.get(path);
    return file?.action === "add" || (bases.get(path) ?? file?.baseVersion ?? result.fromTemplates) < entry.version;
  }));
  const edited = result.files.filter(file => file.action === "edited" || file.action === "deleted");
  if (edited.length) return { ...result, state: "blocked", reasons: [`These template files were edited or deleted: ${edited.map(file => file.path).join(", ")}. Nothing can be updated until they are merged by hand.`] };
  if (result.pending.some(fix => fix.data)) return { ...result, state: "manual_data", reasons: ["A pending fix changes stored data. This update path cannot apply it; it needs a manual update."] };
  // The pages, on the bot as this move leaves it. They ride the same move (one release, one decision, one undo), and
  // only on the owner's request: they change bot.ts, and what the bot answers on the web.
  const after = moved(sources, result.files);
  const installed = resolveModules([...modules].filter(id => id !== "core"), catalog).modules.map(entry => entry.id).filter(id => modules.has(id));
  const pages = planPages(input, after, installed, new Set(records.keys()));
  result.pages = pages.plan;
  const pageWork = input.pages === true && pages.plan.add.length > 0;
  if (pageWork) {
    for (const path of pages.plan.add) result.files.push({ path, action: "page", baseVersion: toTemplates, after: latest[path]! });
    if (pages.botTs !== undefined) result.files.push({ path: "bot.ts", action: "export", baseVersion: toTemplates, before: sources["bot.ts"]!, after: pages.botTs });
    result.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
  if (!result.pending.length && !result.files.some(file => file.action === "add" || file.action === "removed" || file.action === "page")) return result;
  if (result.pending.some(fix => fix.kind === "normal")) return { ...result, state: "held", reasons: ["A normal fix is pending. The whole update, including its safety fixes, needs the owner's request."] };
  if (pageWork) {
    return { ...result, state: "held", reasons: [pages.botTs !== undefined
      ? "A module's dashboard page can be added. It changes bot.ts, so it needs the owner's request."
      : "A module's dashboard page can be added. It needs the owner's request."] };
  }
  return { ...result, state: "ready", reasons: [READY] };
}

/** The bot's files once a plan's moves are made: each file's `after`, or gone when it has none. */
export function moved(sources: Readonly<Record<string, string>>, files: readonly Pick<UpdateFile, "path" | "after">[]): Record<string, string> {
  const result = { ...sources };
  for (const file of files) {
    if (file.after === undefined) delete result[file.path];
    else result[file.path] = file.after;
  }
  return result;
}

export const autoUpdatesFromEnv = (env: Record<string, string | undefined>): boolean => env.TEMPLATE_AUTO_UPDATES === "on";
export const autoUpdatesBatchFromEnv = (env: Record<string, string | undefined>): number => {
  const limit = Number(env.TEMPLATE_AUTO_UPDATES_BATCH);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : 20;
};
export type UpdateMode = "auto" | "request";
// Older rows used only draftRestoreError/draftLeftAlone. They are stale too.
const DECIDED = `status <> 'skipped' and (status <> 'applied' or (
  coalesce(detail->>'draftStale', 'false') <> 'true' and not (detail ? 'draftRestoreError')
  and coalesce(detail->>'draftLeftAlone', 'false') <> 'true'))`;
export interface UpdateRow {
  id: string;
  bot: string;
  owner: string;
  mode: UpdateMode;
  status: "applied" | "failed" | "blocked" | "held" | "skipped" | "undone";
  from_version: number | null;
  to_version: number | null;
  from_templates: number;
  to_templates: number;
  fixes: number[];
  files: string[];
  reason: string;
  detail: Record<string, unknown>;
  created_at: Date;
  undone_at: Date | null;
  notified_at: Date | null;
  notice: string | null;
}
interface LiveBot {
  bot: string;
  name: string;
  owner: string;
  version: number | null;
  source_hash: string | null;
  saved_hash: string | null;
  saved_seq: string | null;
  saved_snapshot: string | null;
  repo_id?: string | null;
  commit_sha?: string | null;
  /** The live manifest's settings fields. */
  config: unknown;
}
export interface BotUpdatePlan extends UpdatePlan {
  bot: { id: string; name: string };
  owner: string;
  liveVersion: number | null;
  draftInProgress: boolean;
  alreadyTried: boolean;
  draftStale: boolean;
  draftWaitRecorded: boolean;
  reasonCode: string;
  reason: string;
  /** The limit its moves would take the bot past (fit.ts): then the update waits whole, its fixes still pending. */
  tooBig?: FitLimit;
}
interface LoadedPlan { plan: BotUpdatePlan; live: LiveBot; sources: Record<string, string> | null; error?: unknown }
export interface ApplyResult {
  plan: BotUpdatePlan; status: UpdateRow["status"] | "nothing"; reasonCode: string; reason: string; row?: UpdateRow;
  manifestChanges?: Awaited<ReturnType<BotsService["sourceManifestChanges"]>>;
  /** The pages the check refused, so the update went without them (and without bot.ts's export): its first problem. */
  pagesDropped?: { pages: string[]; problem: string };
}
/** A page the bot never had, or bot.ts's export for it: what an update leaves out when the check refuses the pages. */
const isPageWork = (file: UpdateFile) => file.action === "page" || file.action === "export";

/**
 * A plan as an automatic update may apply it: no page and no bot.ts export, and held for a normal fix alone, never for a
 * page (planUpdate's states without them). load() never plans a page in that mode; this is the guard if one ever did,
 * so a bot's safety fixes are never held behind a page.
 */
function withoutPageWork(plan: BotUpdatePlan, left?: { reason: PageSkipReason; why: string }): BotUpdatePlan {
  const files = plan.files.filter(file => !isPageWork(file));
  // `left`: why the pages it had are left out (each skipped so), and the words when nothing else is left to move.
  const skipped = [...plan.pages?.skipped ?? [], ...left ? plan.pages?.add.map(path => ({ path, ...left })) ?? [] : []];
  const pages = plan.pages ? { pages: { add: [], botTs: null, skipped } } : {};
  if (plan.state !== "held" || plan.pending.some(fix => fix.kind === "normal")) return { ...plan, files, ...pages };
  const moves = plan.pending.length > 0 || files.some(file => file.action === "add" || file.action === "removed");
  const reason = moves ? READY : left?.why ?? "The live template files are current.";
  return { ...plan, files, ...pages, state: moves ? "ready" : "current", reasons: [reason], reasonCode: moves ? "ready" : "current", reason };
}

/** Why a request's pages are left out when, with them, the update wouldn't fit but its fixes alone do. */
export const PAGES_TOO_BIG: Readonly<Record<FitLimit, string>> = Object.freeze({
  size: "With its dashboard page the update would make the bot too big to run, so the fixes go without the page.",
  forms: "With its dashboard page the update would give the bot too many forms, so the fixes go without the page.",
});

/** Manifest changes with the page handlers (`ui`) as their names: their schemas are long (moderation's, about 9 KB). */
export function shortManifestChanges<T extends { added: Record<string, unknown> } | null>(changes: T): T {
  const ui = changes?.added.ui as { data?: Record<string, unknown>; methods?: Record<string, unknown> } | undefined;
  if (!changes || !ui || typeof ui !== "object") return changes;
  return { ...changes, added: { ...changes.added, ui: { data: Object.keys(ui.data ?? {}), methods: Object.keys(ui.methods ?? {}) } } };
}

/** A refused check's first problem, as camel-builder can tell it: where, and its first line. */
function firstProblem(error: ApiError): string {
  const problem = error.problems?.[0];
  if (!problem) return error.message;
  const at = problem.file ? `${problem.file}${problem.line ? `:${problem.line}` : ""}: ` : "";
  return `${at}${problem.message.split("\n")[0]}`;
}

/** templates/released-ui.json's handlers, or none for a templates folder without the file (a test's). */
function releasedUiOrNone(dir: string): ReturnType<typeof readReleasedUi> {
  try { return readReleasedUi(dir); }
  catch (error) { if ((error as { code?: string }).code === "ENOENT") return {}; throw error; }
}
export interface TemplateUpdatesOptions {
  db: Db;
  bots: Pick<BotsService, "releaseSources" | "rollback" | "restoreReleased" | "sourceManifestChanges">;
  drafts: Pick<Drafts, "version" | "savedMatchesVersion" | "unsaved"> & Partial<Pick<Drafts, "headCommit">>;
  versions: Pick<Versions, "releasedMetadata">;
  enabled?: () => boolean;
  dir?: string;
  changelog?: Changelog;
  released?: Released;
  env?: Record<string, string | undefined>;
}

/** Called by the lease holder. No timer is installed here. */
/** Why an automatic template update skipped a shared bot (template_updates.reason). */
export const SHARED_SKIP = "This bot is shared: its manager agent writes its code, so template fixes aren't applied to it automatically. Ask camel-builder to update its templates while its manager agent is idle.";

export class TemplateUpdates {
  private readonly options: TemplateUpdatesOptions;
  private readonly latest: Record<string, string>;
  private readonly catalog: CatalogEntry[];
  private readonly changelog: Changelog;
  private readonly released: Released;
  private readonly handlers: Record<string, { data: number; methods: number }>;
  constructor(options: TemplateUpdatesOptions) {
    this.options = options;
    const dir = options.dir ?? TEMPLATES;
    this.catalog = readCatalog(dir);
    this.latest = Object.assign(templateFiles("core", dir), ...this.catalog.filter(entry => entry.kind === "module").map(entry => templateFiles(entry.id, dir)));
    this.changelog = options.changelog ?? readChangelog(dir);
    this.released = options.released ?? readReleased(dir);
    this.handlers = Object.fromEntries(Object.entries(releasedUiOrNone(dir)).map(([id, ui]) => [id, { data: Object.keys(ui.data ?? {}).length, methods: Object.keys(ui.methods ?? {}).length }]));
    const target = latestOf(this.released);
    if (Object.keys(this.latest).length !== Object.keys(target).length || Object.entries(this.latest).some(([path, content]) => fileHash(content) !== target[path])) {
      throw new Error("The current templates tree does not match the latest released hashes.");
    }
    if ((this.changelog.entries.at(-1)?.version ?? this.changelog.baseline) !== Math.max(...Object.keys(this.released.versions).map(Number))) {
      throw new Error("The template changelog and released hashes have different latest versions.");
    }
  }

  get enabled() { return this.options.enabled?.() ?? autoUpdatesFromEnv(this.options.env ?? process.env); }
  get templatesVersion() { return Math.max(...Object.keys(this.released.versions).map(Number)); }

  private async live(bot: string): Promise<LiveBot> {
    const { rows: [row] } = await this.options.db.query<LiveBot>(`
      select b.bot, coalesce(d.name, b.bot) as name, b.owner, r.version, v.source_hash,
        b.saved_hash, b.saved_seq, b.saved_snapshot, b.repo_id, v.commit_sha, v.manifest -> 'config' as config
      from app_bots b left join discord_bots d using (bot) left join bot_releases r using (bot)
      left join bot_versions v on v.bot = r.bot and v.version = r.version where b.bot = $1`, [bot]);
    if (!row) throw notFound(`No bot ${bot}`);
    return row;
  }

  private async draftInProgress(live: LiveBot, mode: UpdateMode, options: { skipUnsaved?: boolean } = {}): Promise<boolean> {
    if (!live.source_hash || live.saved_hash !== live.source_hash) return true;
    const { rows: [open] } = await this.options.db.query(`
      select exists(select 1 from builder_agents where open_bot = $1 and updated_at > now() - interval '30 minutes') as builder,
        exists(select 1 from manager_briefs where bot = $1 and state in ('pending','sent')) as manager`, [live.bot]);
    if (open.manager || (mode === "auto" && open.builder)) return true;
    return options.skipUnsaved ? false : this.options.drafts.unsaved(live.bot);
  }

  private async load(bot: string, mode: UpdateMode, asked?: readonly string[]): Promise<LoadedPlan> {
    const live = await this.live(bot);
    const records = await readCopies(this.options.db, bot);
    const { rows: [decisions] } = await this.options.db.query(`select
      coalesce(bool_or(${DECIDED}), false) as tried,
      coalesce(bool_or(status = 'applied' and not (${DECIDED})), false) as stale,
      coalesce(bool_or(status = 'skipped' and mode = 'auto' and detail->>'reasonCode' = 'draft_in_progress'), false) as waiting
      from template_updates where bot = $1 and to_templates = $2`, [bot, Math.max(...Object.keys(this.released.versions).map(Number))]);
    const alreadyTried = decisions.tried as boolean;
    const draftWaitRecorded = decisions.waiting as boolean;
    const draftStale = decisions.stale as boolean;
    let sources: Record<string, string> | null = null;
    let failure: { error: unknown; message: string } | undefined;
    let draftInProgress = false;
    try {
      sources = live.version === null ? null : await this.options.drafts.version(bot, live.version);
      if (sources) {
        draftInProgress = await this.draftInProgress(live, mode);
        // sourceHash excludes notes and scratch files. Their saved edits still belong to the owner.
        if (!draftInProgress) draftInProgress = !await this.options.drafts.savedMatchesVersion(bot, live.version!);
      }
    } catch (error) { failure = { error, message: error instanceof Error ? error.message : String(error) }; }
    // Pages only on the owner's request: the sweep, plan() and the dry run report them and never add one.
    const ownSettings = !!live.config && typeof live.config === "object" && Object.keys(live.config).length > 0;
    const planned = planUpdate({ sources: failure ? null : sources, latest: this.latest, catalog: this.catalog, changelog: this.changelog, released: this.released, records,
      pages: mode === "request", ...(mode === "request" && asked ? { asked } : {}), handlers: this.handlers, ownSettings });
    const reasonCode = failure ? "unreadable" : planned.state;
    const reason = failure?.message ?? planned.reasons[0] ?? "The live template files are current.";
    return { live, sources, ...(failure ? { error: failure.error } : {}), plan: { ...planned, bot: { id: bot, name: live.name }, owner: live.owner, liveVersion: live.version, draftInProgress, alreadyTried, draftStale, draftWaitRecorded, reasonCode, reason } };
  }

  async plan(bot: string, mode: UpdateMode = "auto"): Promise<BotUpdatePlan> { return (await this.load(bot, mode)).plan; }

  /**
   * The limit the bot would be past with this plan's moves (fit.ts's pastLimit), or null when it fits: its load size,
   * then its forms (its template modules as the templates have them, with its live manifest's own names). Takes the moves
   * it's given, a plan's with its pages or without them: a page isn't code, so it moves neither limit. An update that
   * won't fit isn't applied in part: it waits whole, held, its safety fixes pending and told (owner-notices.ts).
   */
  async fit(plan: BotUpdatePlan, sources: Readonly<Record<string, string>>, files: readonly UpdateFile[] = plan.files): Promise<FitLimit | null> {
    const modules = this.catalog.filter(entry => entry.kind === "module" && Object.hasOwn(sources, `lib/${entry.id}/index.ts`)).map(entry => entry.id);
    return pastLimit(moved(sources, files), modules, await liveForms(this.options.db, plan.bot.id), this.options.dir ?? TEMPLATES);
  }

  /**
   * The plan as it fits. Whole when its moves fit. When they don't with its pages but do as its fixes alone (the plan with
   * `pages: []`), the plan without its pages, each left out as too_big in words: a page never holds a fix. `limit` only
   * when the fixes alone don't fit: then the update waits whole, held (#847), its safety fixes pending and told.
   */
  private async fitted(plan: BotUpdatePlan, sources: Readonly<Record<string, string>>): Promise<{ plan: BotUpdatePlan; limit: FitLimit | null; pagesLimit?: FitLimit }> {
    const limit = await this.fit(plan, sources);
    if (!limit || !plan.files.some(isPageWork)) return { plan, limit };
    const alone = await this.fit(plan, sources, plan.files.filter(file => !isPageWork(file)));
    if (alone) return { plan, limit: alone };
    return { plan: withoutPageWork(plan, { reason: "too_big", why: PAGES_TOO_BIG[limit] }), limit: null, pagesLimit: limit };
  }

  async preview(bot: string) {
    const loaded = await this.load(bot, "request");
    let { plan } = loaded;
    const movable = ["ready", "held"].includes(plan.state) && !plan.draftInProgress && loaded.sources !== null && !("error" in loaded);
    const fitted = movable ? await this.fitted(plan, loaded.sources!) : { plan, limit: null };
    plan = fitted.plan;
    const limit = fitted.limit;
    if (limit) plan = { ...plan, tooBig: limit, reasonCode: "too_big", reason: UPDATE_WAITS[limit], reasons: [UPDATE_WAITS[limit], ...plan.reasons] };
    const files = moved(loaded.sources ?? {}, plan.files);
    const manifestChanges = ["ready", "held"].includes(plan.state) && plan.liveVersion !== null
      ? shortManifestChanges(await this.options.bots.sourceManifestChanges(bot, files, plan.liveVersion)) : null;
    let remaining = 16_000;
    return { ...plan, manifestChanges, files: plan.files.map(({ before, after, ...file }) => {
      const preview = shortDiff(file.path, before ?? "", after ?? "", Math.min(2_000, remaining));
      remaining -= preview.length;
      return { ...file, manualMerge: file.action === "edited" || file.action === "deleted", preview };
    }) };
  }

  private async locked<T>(bot: string, work: () => Promise<T>): Promise<T> {
    return transaction(this.options.db, async sql => {
      // Do not lock app_bots: publish and draft saves use other pool connections.
      await sql.query("select pg_advisory_xact_lock(hashtext('template-update:' || current_schema()), hashtext($1))", [bot]);
      return work();
    });
  }

  private async record(plan: BotUpdatePlan, mode: UpdateMode, status: UpdateRow["status"], reasonCode: string, reason: string, detail: Record<string, unknown> = {}, toVersion: number | null = null, sql: Pick<Db, "query"> = this.options.db): Promise<ApplyResult> {
    const conflict = mode === "auto" && status === "skipped"
      ? `on conflict (bot, to_templates) where mode = 'auto' and status = 'skipped'
          do update set detail = excluded.detail, reason = excluded.reason`
      : "on conflict do nothing";
    const { rows: [row] } = await sql.query<UpdateRow>(`
      insert into template_updates (bot, owner, mode, status, from_version, to_version, from_templates, to_templates, fixes, files, reason, detail)
      select b.bot, b.owner, $2,$3,$4,$5,$6,$7,$8,$9,$10,$11
      from (select bot, owner from app_bots where bot = $1 for share) b ${conflict} returning *`,
      [plan.bot.id, mode, status, plan.liveVersion, toVersion, plan.fromTemplates, plan.toTemplates,
        plan.pending.map(fix => fix.version), plan.files.map(file => file.path), reason, JSON.stringify({ ...detail, reasonCode })]);
    return { plan, status, reasonCode, reason, ...(row ? { row } : {}) };
  }

  private log(type: string, bot: string, error: unknown) {
    console.error(JSON.stringify({ type, bot, error: error instanceof Error ? error.message : String(error) }));
  }

  private async stillClean(before: LiveBot, expectedVersion: number, mode: UpdateMode): Promise<boolean> {
    const now = await this.live(before.bot);
    if (now.version !== expectedVersion || now.saved_hash !== before.saved_hash || now.saved_seq !== before.saved_seq
      || now.saved_snapshot !== before.saved_snapshot) return false;
    const head = typeof this.options.drafts.headCommit === "function" ? await this.options.drafts.headCommit(before.bot) : null;
    if (head !== null && head !== before.saved_snapshot && head !== now.commit_sha) return false;
    const skipUnsaved = head !== null && (head === before.saved_snapshot || head === now.commit_sha);
    return !await this.draftInProgress({ ...now, source_hash: before.source_hash }, mode, { skipUnsaved });
  }

  private async failed(plan: BotUpdatePlan, mode: UpdateMode, error: unknown): Promise<ApplyResult> {
    const invalid = error instanceof ApiError && error.status === 422 && ["draft_invalid", "manifest_invalid", "agents_refused"].includes(error.code);
    const status = invalid ? "failed" : "skipped";
    const reasonCode = invalid ? "check_failed" : "error";
    const reason = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ type: "template_update_failed", bot: plan.bot.id, kind: status, error: reason }));
    if (mode === "request") return { plan, status, reasonCode, reason };
    return this.record(plan, mode, status, reasonCode, reason, { problems: error instanceof ApiError ? error.problems ?? null : null });
  }

  /**
   * `pages`: on request, the module ids whose pages the owner said yes to. Only those are added: absent or [], the fixes
   * go alone, as update_templates sends it, so no caller adds a page nobody named.
   */
  async apply(bot: string, options: { mode: UpdateMode; user?: string; pages?: readonly string[] }): Promise<ApplyResult> {
    return this.locked(bot, async (): Promise<ApplyResult> => {
      const loaded = await this.load(bot, options.mode, options.pages ?? []);
      const { live, sources } = loaded;
      let { plan } = loaded;
      if (options.mode === "request" && options.user !== live.owner) throw notFound(`No bot ${bot}`);
      // load() never plans one in this mode: a page changes bot.ts and what the bot answers on the web.
      // Were one planned, it is dropped and the fixes go: an automatic update never adds a page, and never waits for one.
      if (options.mode === "auto" && plan.files.some(isPageWork)) {
        this.log("template_update_auto_page_dropped", bot, plan.files.filter(isPageWork).map(file => file.path).join(", "));
        plan = withoutPageWork(plan);
      }
      const nothing = (reasonCode: string, reason: string): ApplyResult => ({ plan, status: "nothing", reasonCode, reason });
      if (options.mode === "auto" && !this.enabled) return nothing("auto_off", "Automatic template updates are off.");
      // A banned bot is never released (src/app/bans.ts): the sweep passes it by, and a person asking is told why.
      if (await botBanned(this.options.db, bot)) {
        if (options.mode === "request") throw botBannedError();
        return nothing("banned", BOT_BANNED_REFUSAL);
      }
      if (options.mode === "auto" && plan.alreadyTried) return nothing("already_tried", "This templates version already has a decision. It will not be tried automatically again.");
      if ("error" in loaded) return this.failed(plan, options.mode, loaded.error);
      if (["current", "not_template_bot", "no_source"].includes(plan.state)) return nothing(plan.reasonCode, plan.reason);
      if (plan.state === "blocked") return this.record(plan, options.mode, "blocked", "edited", plan.reason, { edited: plan.files.filter(file => file.action === "edited" || file.action === "deleted").map(file => file.path) });
      // A blocked plan can also contain a data fix: it is refused again once the edits are resolved.
      if (plan.state === "manual_data") return this.record(plan, options.mode, "held", "manual_data", plan.reason);
      if (plan.state === "held" && options.mode === "auto") return this.record(plan, options.mode, "held", "normal_fix", plan.reason);
      // A shared bot's draft is its manager agent's alone to write (src/api/bot-managers.ts), and an automatic update has
      // nobody to send it a brief for (nor to pay for one): recorded as skipped, tried again by the sweep, applied once
      // it is unshared. Its owner can still ask for it (update_templates), which waits while its manager works.
      if (options.mode === "auto" && (await this.options.db.query("select 1 from bot_shares where bot = $1", [bot])).rowCount) {
        return this.record(plan, options.mode, "skipped", "shared_bot", SHARED_SKIP);
      }
      const waiting = () => this.record(plan, options.mode, "skipped", "draft_in_progress", options.mode === "auto"
        ? "The draft is in progress. Publish or discard it, and close it in the builder, before updating templates."
        : "The draft is in progress. Publish or discard it and wait for its worker before updating templates.");
      if (plan.draftInProgress) return waiting();
      // An update that would take the bot past what loads waits whole, held: never in part, and never "failed", whose
      // notice says a safety fix didn't pass its checks. It's checked after the automatic hold for a normal fix above, so
      // an automatic update of normal fixes alone stays held for those, as before, and tells nobody (owner-notices.ts).
      // A page never holds the fixes: past a limit with its pages, it is sized again as its fixes alone, and when those
      // fit they go without the pages (fitted), and nothing is held.
      const fitted = await this.fitted(plan, sources!);
      if (fitted.limit) return this.record(plan, options.mode, "held", "too_big", UPDATE_WAITS[fitted.limit], { limit: fitted.limit });
      const pagesTooBig = fitted.pagesLimit ? { pages: plan.pages?.add ?? [], limit: fitted.pagesLimit } : undefined;
      plan = fitted.plan;
      if (!plan.files.length) return nothing("pages_too_big", plan.reason);
      const write = (planned: readonly UpdateFile[]) => moved(sources!, planned);
      const removed = plan.files.filter(file => file.after === undefined).map(file => file.path);
      const release = (files: Record<string, string>) => this.options.bots.releaseSources(bot, files, {
        ...(options.mode === "request" ? { user: options.user } : {}), ...(removed.length ? { removed } : {}), expectedVersion: live.version!,
        unchangedManifest: options.mode === "auto", skipFastForward: true,
        beforePublish: async () => {
          if ((await this.options.versions.releasedMetadata(bot))?.version !== live.version) throw new ApiError(409, "changed_meanwhile", "The live version changed meanwhile; nothing was published.");
          if (!await this.stillClean(live, live.version!, options.mode)) throw new ApiError(409, "draft_in_progress", "The draft changed during the check. Publish or discard it first.");
        },
      });
      const refused = (error: unknown, tried: BotUpdatePlan): Promise<ApplyResult> => {
        const code = (error as { code?: string } | null)?.code;
        if (code === "draft_in_progress") return waiting();
        if (code === "manifest_changed") return this.record(tried, options.mode, "held", "manifest_changed", (error as Error).message);
        if (code === "changed_meanwhile") {
          return this.record(tried, options.mode, "skipped", "changed_meanwhile", "The live version changed meanwhile; the template update was stopped.");
        }
        return this.failed(tried, options.mode, error);
      };
      let applying = plan;
      let files = write(plan.files);
      let pagesDropped: ApplyResult["pagesDropped"];
      let released: Awaited<ReturnType<BotsService["releaseSources"]>> & { publishWarning?: string };
      try {
        released = await release(files);
      } catch (error) {
        // The release's own checks (the bundle, the pages, the types, the storage) refused it before anything was pinned.
        // A page must never cost the bot its fixes: they go again alone, in this lock, and the page waits.
        const pageWork = plan.files.filter(isPageWork);
        if (!pageWork.length || !(error instanceof ApiError && error.status === 422 && error.code === "draft_invalid")) return refused(error, plan);
        const problem = firstProblem(error);
        const rest = plan.files.filter(file => !isPageWork(file));
        if (!rest.length) return this.failed(plan, options.mode, new ApiError(422, "draft_invalid", `The update with the page didn't pass the check: ${problem}`, error.problems));
        const pages = plan.pages!;
        pagesDropped = { pages: pages.add, problem };
        applying = { ...plan, files: rest, pages: { add: [], botTs: null, skipped: [...pages.skipped, ...pages.add.map(path => ({ path, reason: "check" as const, why: `The update didn't pass the check with the page, so the fixes went without it: ${problem}` }))] } };
        files = write(rest);
        try { released = await release(files); }
        catch (again) { return refused(again, applying); }
      }
      // Record the live result first. A stale draft permits a fresh decision if a later publish regresses the fix.
      const applied = await transaction(this.options.db, async sql => {
        const result = await this.record(applying, options.mode, "applied", "applied", "The live bot was updated to the current templates.",
          { ...(released.publishWarning ? { publishWarning: released.publishWarning } : {}), ...(pagesDropped ? { pagesDropped } : {}), ...(pagesTooBig ? { pagesTooBig } : {}) }, released.version, sql);
        await recordCopies(sql, bot, files, applying.files.map(file => file.path), applying.toTemplates);
        return result;
      });
      if (released.publishWarning) this.log("template_update_publish_sync_failed", bot, released.publishWarning);
      const stale = async (detail: Record<string, unknown>) => {
        if (!applied.row) return;
        Object.assign(applied.row.detail, detail, { draftStale: true });
        await this.options.db.query("update template_updates set detail = detail || $2::jsonb where id = $1", [applied.row.id, JSON.stringify(applied.row.detail)]);
      };
      try {
        const restored = await this.options.bots.restoreReleased(bot, released.version, () => this.stillClean(live, released.version, options.mode));
        if (!restored) {
          this.log("template_update_draft_left_alone", bot, "The draft changed meanwhile.");
          await stale({ draftLeftAlone: true });
        }
      } catch (error) {
        this.log("template_update_draft_restore_failed", bot, error);
        await stale({ draftRestoreError: (error as Error).message });
      }
      return { ...applied, manifestChanges: shortManifestChanges(released.manifestChanges), ...(pagesDropped ? { pagesDropped } : {}) };
    });
  }

  async lastUpdate(bot: string) {
    const plan = await this.plan(bot, "request");
    const { rows: [row] } = await this.options.db.query<UpdateRow>("select * from template_updates where bot = $1 and status = 'applied' order by id desc limit 1", [bot]);
    return row ? { date: row.created_at, from: row.from_version, to: row.to_version,
      canUndo: row.to_version === plan.liveVersion && !plan.draftInProgress && plan.state !== "no_source" } : null;
  }

  async undo(bot: string, user: string) {
    return this.locked(bot, async () => {
      const live = await this.live(bot);
      if (live.owner !== user) throw notFound(`No bot ${bot}`);
      const { rows: [row] } = await this.options.db.query<UpdateRow>("select * from template_updates where bot = $1 and status = 'applied' order by id desc limit 1", [bot]);
      if (!row) throw new ApiError(409, "no_template_update", "There is no applied template update to undo.");
      if (live.version !== row.to_version) throw new ApiError(409, "published_since", "You've published since; roll back from the versions list instead.");
      const clean = async () => {
        if ((await this.options.versions.releasedMetadata(bot))?.version !== row.to_version) throw new ApiError(409, "published_since", "You've published since; roll back from the versions list instead.");
        if (!await this.stillClean(live, live.version!, "request")) throw new ApiError(409, "draft_in_progress", "The draft is in progress. Publish or discard it first.");
      };
      const sources = await this.options.drafts.version(bot, row.from_version!);
      if (!sources) throw new ApiError(409, "no_source", "The previous version's sources could not be read.");
      const current = await this.options.drafts.version(bot, row.to_version!);
      if (!current) throw new ApiError(409, "no_source", "The live version's sources could not be read.");
      if (!await this.options.drafts.savedMatchesVersion(bot, row.to_version!)) {
        throw new ApiError(409, "draft_in_progress", "The draft is in progress. Publish or discard it first.");
      }
      await clean();
      const rolledBack = await this.options.bots.rollback(bot, row.from_version!, user, {
        expectedVersion: row.to_version!, beforePublish: clean, restoreIf: version => this.stillClean(live, version, "request"),
      });
      // Recognition follows the restored originals, so a later target can be a new decision.
      await transaction(this.options.db, async sql => {
        await sql.query("update template_updates set status = 'undone', undone_at = now() where id = $1", [row.id]);
        for (const path of row.files) {
          if (!Object.hasOwn(sources, path)) await sql.query("delete from bot_template_files where bot = $1 and path = $2", [bot, path]);
          else {
            const versions = releasedMatch(this.released, path, sources[path]).versions;
            await recordCopies(sql, bot, sources, [path], versions.length ? Math.max(...versions) : row.from_templates);
          }
        }
      });
      return { ...rolledBack, restoredVersion: row.from_version };
    });
  }

  /** Durable checks put unseen bots first and retry waiting bots after six hours, across lease moves and restarts. */
  async sweep({ limit = 20 }: { limit?: number } = {}): Promise<ApplyResult[]> {
    if (!this.enabled) return [];
    if (!Number.isInteger(limit) || limit < 1) throw new Error("limit must be a positive integer");
    const { rows } = await this.options.db.query<{ bot: string }>(`
      select b.bot from app_bots b join bot_releases r using (bot)
      left join template_update_checks c on c.bot = b.bot and c.to_templates = $1
      where b.banned_at is null
        and not exists (select 1 from template_updates u where u.bot = b.bot and u.to_templates = $1 and (${DECIDED}))
        and (c.bot is null or (c.state not in ('current', 'not_template_bot') and c.checked_at <= now() - interval '6 hours'))
      order by c.checked_at asc nulls first, b.bot limit $2`, [this.templatesVersion, limit]);
    const results: ApplyResult[] = [];
    for (const row of rows) {
      let state = "error";
      try {
        const result = await this.apply(row.bot, { mode: "auto" });
        results.push(result);
        // Keep watching a stale draft even while live is current: its next publish can regress the fix.
        state = (result.plan.draftStale || result.row?.detail.draftStale) && result.reasonCode === "current"
          ? "draft_stale" : result.reasonCode;
      } catch (error) { this.log("template_update_sweep_error", row.bot, error); }
      try {
        await this.options.db.query(`insert into template_update_checks (bot, to_templates, state, checked_at)
          values ($1, $2, $3, now()) on conflict (bot, to_templates)
          do update set state = excluded.state, checked_at = excluded.checked_at`, [row.bot, this.templatesVersion, state]);
      } catch (error) { this.log("template_update_sweep_error", row.bot, error); }
    }
    return results;
  }

  /** One page of released bots, with bounded read concurrency. No locks, decisions, snapshots, or draft writes. */
  async dryRun({ concurrency = 4, assumeEnabled = false, bot, limit = 50, after }: { concurrency?: number; assumeEnabled?: boolean; bot?: string; limit?: number; after?: string } = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("concurrency must be a positive integer");
    if (!Number.isInteger(limit) || limit < 1) throw new Error("limit must be a positive integer");
    limit = Math.min(limit, 200);
    const { rows: candidates } = await this.options.db.query<{ bot: string; name: string }>("select r.bot, coalesce(d.name, r.bot) as name from bot_releases r left join discord_bots d using (bot) where ($1::text is null or r.bot = $1) and ($2::text is null or r.bot > $2) order by r.bot limit $3", [bot ?? null, after ?? null, limit + 1]);
    const rows = candidates.slice(0, limit);
    // `pages`: what the owner's request would add of its modules' pages (an automatic update adds none), null when the
    // bot can't move.
    type Row = { bot: string; name: string; state: UpdateState; reasonCode: string; reason: string; pending: ChangelogEntry[]; files: Array<Omit<UpdateFile, "before" | "after">>; wouldDo: "apply" | "notice" | "nothing"; why: string; pages: PagePlan | null };
    const results = new Array<Row>(rows.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
      while (next < rows.length) {
        const index = next++, row = rows[index];
        try {
          const loaded = await this.load(row.bot, "auto");
          const { plan } = loaded;
          let wouldDo: Row["wouldDo"] = "nothing", reasonCode = plan.reasonCode, why = plan.reason;
          if (plan.state === "no_source") { /* Keep unreadable and its error even when automation is off. */ }
          else if (!assumeEnabled && !this.enabled) { reasonCode = "auto_off"; why = "Automatic template updates are off."; }
          else if (plan.alreadyTried) { reasonCode = "already_tried"; why = "This templates version already has a decision."; }
          else if (plan.state === "blocked") { wouldDo = plan.pending.some(fix => fix.kind === "safety") ? "notice" : "nothing"; reasonCode = "edited"; }
          else if (plan.state === "held" || plan.state === "manual_data") {
            // A data fix is never told to the owner: this path cannot apply it.
            wouldDo = plan.state === "held" && plan.pending.some(fix => fix.kind === "safety") ? "notice" : "nothing";
            reasonCode = plan.state === "held" ? "normal_fix" : "manual_data";
          }
          else if (plan.state === "ready" && plan.draftInProgress) {
            wouldDo = plan.draftWaitRecorded ? "nothing" : "notice";
            reasonCode = "draft_in_progress";
            why = plan.draftWaitRecorded ? "The draft is still in progress; its wait was already recorded." : "The draft is in progress. Publish or discard it first.";
          }
          else if (plan.state === "ready") {
            // As apply would: an update that won't fit waits held, told when it has a safety fix (one bundle a bot).
            const limit = loaded.sources && !("error" in loaded) ? await this.fit(plan, loaded.sources) : null;
            if (!limit) wouldDo = "apply";
            else { wouldDo = plan.pending.some(fix => fix.kind === "safety") ? "notice" : "nothing"; reasonCode = "too_big"; why = UPDATE_WAITS[limit]; }
          }
          const pages = plan.pages ? { ...plan.pages, skipped: plan.pages.skipped.map(({ add: _, ...skip }) => skip) } : null;
          results[index] = { bot: row.bot, name: row.name, state: plan.state, reasonCode, reason: plan.reason, pending: plan.pending, files: plan.files.map(({ before, after, ...file }) => file), wouldDo, why, pages };
        } catch (error) {
          results[index] = { bot: row.bot, name: row.name, state: "no_source", reasonCode: "unreadable", reason: (error as Error).message, pending: [], files: [], wouldDo: "nothing", why: "The live sources could not be read.", pages: null };
        }
      }
    }));
    return { bots: results, next: candidates.length > limit ? rows.at(-1)!.bot : null };
  }
}

/** A bad templates build turns this feature off without preventing the node from starting. */
export function templateUpdatesOrOff(options: TemplateUpdatesOptions): TemplateUpdates | undefined {
  try { return new TemplateUpdates(options); }
  catch (error) {
    console.error(JSON.stringify({ type: "template_updates_off", error: (error as Error).message }));
    return undefined;
  }
}

/** A small context hunk, bounded even for one enormous line. Edited files compare the owner's text to the target. */
function shortDiff(path: string, before: string, after: string, limit: number): string {
  if (limit <= 0) return "";
  const left = before.split("\n"), right = after.split("\n");
  let first = 0;
  while (first < left.length && first < right.length && left[first] === right[first]) first++;
  const start = Math.max(0, first - 2);
  const lines = [`--- owner/${path}`, `+++ templates/${path}`, `@@ line ${start + 1} @@`,
    ...left.slice(start, first).map(line => ` ${line}`), ...left.slice(first, first + 12).map(line => `-${line}`),
    ...right.slice(first, first + 12).map(line => `+${line}`)];
  const text = lines.join("\n");
  return (text.length > limit ? `${text.slice(0, Math.max(0, limit - 2))}\n…` : text).slice(0, limit);
}
