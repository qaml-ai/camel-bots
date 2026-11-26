/**
 * Templates (templates/README.md): code camel-builder copies into a bot and then makes its own. A bot gets lib/core/
 * (always) and lib/<id>/ for each module it uses (and the modules those need), put together by a short bot.ts
 * (`compose([...])`), and a NOTES.md section saying what each module is and where to change it. Once copied the code is
 * the bot's: nothing here changes a bot later. templates/lib/ is laid out as a bot's lib/ is, so a template's relative
 * imports are the same in both.
 *
 * A module may also ship one dashboard page (docs/design/pages.md): templates/lib/<id>/page.tsx, which a bot has as
 * ui/<id>.tsx (a bot's pages are flat files in ui/). `templateFiles` makes that move, and `templateModule` and
 * `templateSource` are the one rule every reader of template paths follows (released.json, the changelog, the copies
 * recorded for a bot, updates), so they cannot disagree. bot.ts exports `ui` only for a bot that has such a page: any
 * other bot's files are exactly as they were before pages.
 *
 * - `assembleTemplate(ids)`: a new bot's files from catalog entries (modules or combos).
 * - `addModules(files, ids)`: the files that add modules to a bot, never overwriting one that differs (each is a
 *   conflict), and the bot.ts lines to add (bot.ts itself is rewritten only when it is still as generated).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BUNDLE_LIMITS } from "../runtime/build.ts";
import { PAGE_LIMITS } from "../shared/pages/tree.ts";

/** What a templates/catalog/<id>.json holds: a module (lib/<id>/), or a combo of modules. */
export interface CatalogEntry {
  id: string;
  title: string;
  /** One line, for the builder's tool description. */
  summary: string;
  /** Modules it needs besides lib/core (copied and composed before it). */
  needs: string[];
  kind: "module" | "combo";
  /** A combo's modules. */
  modules?: string[];
  /** Where it goes in compose's list (lower first): a module that can STOP a message (moderation) comes early. */
  order?: number;
  /**
   * `false`: the builder is not told of it (not in use_template's description or list, and create_bot and use_template
   * refuse it), until it has been reviewed. Tests and assembleTemplate still use it.
   */
  offered?: boolean;
}

/** A module's settings and commands as its code declares them (its default export), for NOTES.md. */
export interface ModuleFacts {
  title: string;
  description?: string;
  settings: Array<{ key: string; label: string }>;
  commands: string[];
}

export interface Assembled {
  /** Bot files by path: bot.ts, NOTES.md, lib/core/…, lib/<id>/… */
  files: Record<string, string>;
  /** The modules composed, in bot.ts's order. */
  modules: string[];
  problems: string[];
}

export interface Added {
  /** Files to write: new ones, and bot.ts when it was still as generated. */
  files: Record<string, string>;
  /** Template files the bot has changed (or has from an older template): left as they are. */
  conflicts: string[];
  /** The modules added (needs included), in compose order. */
  added: string[];
  /**
   * bot.ts: rewritten (in `files`), or the lines the builder adds by hand. `ui`: an added module has a dashboard page,
   * so a bot.ts changed by hand also needs the `ui` export (UI_EXPORT); the field is left out when none has.
   */
  botTs: { rewritten: boolean; imports: string[]; compose: string[]; ui?: true };
  /** NOTES.md lines about the added modules, to append. */
  notes: string;
  /**
   * lib/core's version in the bot (null: before versions, 1) and in the templates. A bot's older core explains its
   * lib/core conflicts (the templates' core changed since); the same version means the builder changed those files.
   */
  core: { bot: number | null; templates: number };
  problems: string[];
}

/** templates/ in this checkout (and in the image: Dockerfile copies it). */
export const TEMPLATES = fileURLToPath(new URL("../../templates/", import.meta.url));

/** In-memory template bundle for diskless runtimes (Cloudflare Workers), hydrated once per isolate from R2. */
export interface BundledTemplates {
  catalog: CatalogEntry[];
  files: Record<string, Record<string, string>>;
  coreVersion: number;
  facts?: Record<string, ModuleFacts>;
}

let bundledTemplates: BundledTemplates | null = null;

/** Register a pre-packed template bundle for pure-Workers runtimes without local `templates/` disk files. */
export function registerBundledTemplates(bundle: BundledTemplates | null): void {
  bundledTemplates = bundle;
}

/** Whether a bundled template archive is currently loaded in isolate memory. */
export function hasBundledTemplates(): boolean {
  return bundledTemplates !== null;
}

function useBundled(dir: string): BundledTemplates | null {
  if (dir !== TEMPLATES || !bundledTemplates) return null;
  try {
    if (existsSync(posix.join(dir, "catalog"))) return null;
  } catch {
    // Diskless runtime where fs.existsSync may throw or return false.
  }
  return bundledTemplates;
}

export const BOT_FILE = /\.(m?[tj]s|json|md)$/;

/** A module's dashboard page under templates/lib/<id>/: the one .tsx a module may have, at its top level. */
export const PAGE_SOURCE = "page.tsx";
/** Where a bot has module `id`'s page. */
export const pagePath = (id: string) => `ui/${id}.tsx`;
// A page named as a module id is (templates/lib/core/compose.ts's ID). Any other file in ui/ is the bot's own page.
const PAGE_PATH = /^ui\/([a-z][a-z0-9-]{0,15})\.tsx$/;
const LIB_PATH = /^lib\/([^/]+)\/.+/;

/**
 * The module a bot's file would be a template of, by its path alone: lib/<id>/… or the page ui/<id>.tsx. Null for any
 * other path (bot.ts, NOTES.md). The caller still checks the id is a module's: ui/shop.tsx in a bot with no shop module
 * is the bot's own page.
 */
export function templateModule(path: string): string | null {
  return (PAGE_PATH.exec(path) ?? LIB_PATH.exec(path))?.[1] ?? null;
}

/** Whether a bot path is where a module's dashboard page goes (ui/<id>.tsx). */
export const isPagePath = (path: string) => PAGE_PATH.test(path);

/**
 * Whether a path can be a template file as a bot has it: what released.json, the changelog and a bot's recorded copies
 * name. lib/<id>/page.tsx is not one: that is where the page lives under templates/, and a bot has it as ui/<id>.tsx.
 */
export function isTemplatePath(path: string): boolean {
  const id = templateModule(path);
  return id !== null && path !== `lib/${id}/${PAGE_SOURCE}`;
}

/** A bot's template file under templates/: lib/<id>/page.tsx for the page ui/<id>.tsx, and the same path otherwise. */
export function templateSource(path: string): string {
  const page = PAGE_PATH.exec(path);
  return page ? `lib/${page[1]}/${PAGE_SOURCE}` : path;
}

/** Where a bot has a file of templates/lib/<id>/ (`within`: its path inside that folder), or null when bots do not get it. */
export function botPath(id: string, within: string): string | null {
  if (within === PAGE_SOURCE) return pagePath(id);
  return BOT_FILE.test(posix.basename(within)) ? `lib/${id}/${within}` : null;
}

/** templates/catalog/<id>.json, one entry a file (each template owns its own), sorted by id. */
export function readCatalog(dir = TEMPLATES): CatalogEntry[] {
  const bundled = useBundled(dir);
  if (bundled) return bundled.catalog.map(entry => ({ ...entry, needs: [...entry.needs], ...(entry.modules ? { modules: [...entry.modules] } : {}) }));
  const folder = posix.join(dir, "catalog");
  return readdirSync(folder).filter(name => name.endsWith(".json")).sort()
    .map(name => JSON.parse(readFileSync(posix.join(folder, name), "utf8")) as CatalogEntry);
}

/** Whether the builder is told of a catalog entry: all but the ones marked `"offered": false`. */
export const isOffered = (entry: CatalogEntry) => entry.offered !== false;

/** The catalog as the builder sees it (use_template's list, create_bot's check): readCatalog's without the unoffered. */
export const offeredCatalog = (dir = TEMPLATES): CatalogEntry[] => readCatalog(dir).filter(isOffered);

/** A template's files as a bot has them, by path: lib/<id>/…, and its page (page.tsx) as ui/<id>.tsx. */
export function templateFiles(id: string, dir = TEMPLATES): Record<string, string> {
  const bundled = useBundled(dir);
  if (bundled) return { ...(bundled.files[id] ?? {}) };
  const root = posix.join(dir, "lib", id);
  const files: Record<string, string> = {};
  const walk = (at: string) => {
    for (const name of readdirSync(posix.join(root, at)).sort()) {
      const path = at ? `${at}/${name}` : name;
      if (statSync(posix.join(root, path)).isDirectory()) { walk(path); continue; }
      const to = botPath(id, path);
      if (to) files[to] = readFileSync(posix.join(root, path), "utf8");
    }
  };
  if (existsSync(root)) walk("");
  return files;
}

/** The modules `ids` come to (combos opened, needs added), needs first, then by `order`; and what is wrong. */
export function resolveModules(ids: readonly string[], catalog: readonly CatalogEntry[]): { modules: CatalogEntry[]; problems: string[] } {
  const byId = new Map(catalog.map(entry => [entry.id, entry]));
  const problems: string[] = [];
  const wanted = new Map<string, CatalogEntry>();
  const visit = (id: string, path: string[]) => {
    const entry = byId.get(id);
    if (!entry) {
      problems.push(`No template "${id}"${path.length ? ` (needed by ${path.at(-1)})` : ""}: the catalog has ${catalog.map(e => e.id).join(", ")}`);
      return;
    }
    if (path.includes(id)) {
      problems.push(`Templates need each other in a loop: ${[...path, id].join(" → ")}`);
      return;
    }
    if (entry.kind === "combo") {
      for (const part of entry.modules ?? []) visit(part, [...path, id]);
      return;
    }
    if (wanted.has(id)) return;
    for (const need of entry.needs) visit(need, [...path, id]);
    wanted.set(id, entry);
  };
  for (const id of ids) visit(id, []);
  // By order, then id; a module never before what it needs.
  const sorted = [...wanted.values()].sort((a, b) => (a.order ?? 50) - (b.order ?? 50) || a.id.localeCompare(b.id));
  const placed: CatalogEntry[] = [];
  const placing = new Set<CatalogEntry>();
  const place = (entry: CatalogEntry) => {
    // A loop was a problem above: placing stops at it.
    if (placed.includes(entry) || placing.has(entry)) return;
    placing.add(entry);
    for (const need of entry.needs) { const found = wanted.get(need); if (found) place(found); }
    placed.push(entry);
  };
  sorted.forEach(place);
  return { modules: placed, problems };
}

/** lib/core's version in a version.ts's text (`export const CORE_VERSION = 3`), or null without one. */
export function coreVersion(versionTs: string | undefined): number | null {
  const found = /\bCORE_VERSION\s*=\s*(\d+)/.exec(versionTs ?? "");
  return found ? Number(found[1]) : null;
}

/** The templates' lib/core version. */
export function templatesCoreVersion(dir = TEMPLATES): number {
  const bundled = useBundled(dir);
  if (bundled) return bundled.coreVersion;
  return coreVersion(readFileSync(posix.join(dir, "lib", "core", "version.ts"), "utf8")) ?? 1;
}

/**
 * The first lib/core that can hold a module's dashboard page: Module.ui and compose's `ui` for bot.ts to export (4), and
 * what pages call on core (6: checkSetting, checkSettingIn, problems, and `needs` with no manifest flag). A module with
 * a page calls no core API newer than this (CORE_API_SINCE): the first that calls checkIdsIn raises it to 7.
 */
export const PAGES_CORE = 6;

/**
 * The core version that first had each call a module can make on core (`core.<name>(…)`), for those core gained after
 * release 19's core (3). An add never writes over the lib/core a bot has, so a catalog module calls one only when every
 * core use_template adds it to has it: PAGES_CORE's for a module with a page, release 19's for one without
 * (tests/templates-pages-copy.test.ts scans their code). `core.storage` (5) and `core.eventGuild` (release 27) are
 * values, not calls: a core before them leaves them undefined, and a module reading them says what that means
 * (storage: "bot", as every bot on those cores is; eventGuild: roblox's reads.ts, character's store.ts).
 */
export const CORE_API_SINCE: Readonly<Record<string, number>> = { checkSetting: 6, checkSettingIn: 6, problems: 6, checkIdsIn: 7 };

/**
 * Why a bot can't be given these modules, each with a dashboard page, or null when it can. `bot` is its lib/core's
 * version (null: it has no lib/core yet, and gets the templates'). A lib/core older than PAGES_CORE is never written over
 * by an add, so the module and its page would not pass the bot's check beside it. The way through is the update owners
 * already approve, so these words are for camel-builder to act on.
 */
export function pagesProblem(bot: number | null, paged: readonly string[]): string | null {
  if (bot === null || bot >= PAGES_CORE || !paged.length) return null;
  const has = paged.length > 1 ? `${paged.join(", ")} each come with a dashboard page` : `${paged[0]} comes with a dashboard page`;
  return `This bot's ready-made parts are behind, so nothing is written. ${has}, and the bot's lib/core is version ${bot}, older than pages need (version ${PAGES_CORE}). Update the ready-made parts first: template_updates shows what would change, then update_templates with the owner's yes. Then call use_template again.`;
}

/** A module id as a name in bot.ts: "ai-helpdesk" → aiHelpdesk. */
export function importName(id: string): string {
  return id.replace(/-([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());
}

export const importLine = (id: string) => `import ${importName(id)} from "./lib/${id}/index.ts";`;

/** bot.ts's line that gives a bot its modules' page handlers (the data and methods their dashboard pages call). */
export const UI_EXPORT = "export const ui = bot.ui satisfies Ui;";
/** bot.ts's tools line, which every generated bot.ts has: UI_EXPORT goes after it. */
const TOOLS_EXPORT = "export const tools = bot.tools satisfies Tools;";
/** What camel-builder adds to a bot.ts by hand for a module's page (use_template's answer, draft.ts, says the same). */
export const UI_EXPORT_WHAT = "Ui in the camel-bots type import and this export (a bot.ts with a `ui` of its own spreads bot.ui.data and bot.ui.methods into it)";
export const UI_EXPORT_HOW = `${UI_EXPORT_WHAT}: ${UI_EXPORT}`;
const CAMEL_BOTS_TYPES = /^import type \{\s*([A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*)\s*\} from "camel-bots";$/;
/**
 * The longest bot.ts uiExportEdit reads. A generated one with every catalog module is under 2 KiB, so 16 KiB is more
 * than 4 times that (tests/templates-update-pages.test.ts holds it there): a longer one is the owner's own, and nothing
 * is matched in it, so no bot.ts can make the plan (the sweep's, the dry run's, template_updates') slow.
 */
export const BOT_TS_MAX = 16 * 1024;

/**
 * A line that hands over every page handler: UI_EXPORT as camel-builder may type it by hand too, without `satisfies
 * Ui`, with a comment after it, or ending in CRLF's \r. So doing what a skip's `add` says is never met with that skip.
 */
const EXPORTS_BOT_UI = /^export const ui = bot\.ui(?: satisfies Ui)?;(?:[ \t]*\/\/.*)?$/;
/** The export typed another way (`: Ui =`, `as Ui`, no `;`): one `export const ui ... = bot.ui` line, read in one pass. */
const EXPORTS_BOT_UI_OTHERWISE = /^export const ui\b[^=\n]*=\s*bot\.ui\b/;
/** Its words: the one line to make of it, never a second export beside it (a skip's `add` would ask for that). */
export const UI_EXPORT_OTHERWISE = `bot.ts's ui export isn't the usual line: make that line exactly ${UI_EXPORT} (with Ui in the camel-bots type import), and the next update adds the page.`;

/**
 * bot.ts with its comments blanked out, strings kept and every line where it was: what uiExportEdit looks for its
 * anchors in, so a commented-out export, tools line or compose counts for nothing. One pass, linear: an unclosed
 * comment or string runs to the end once. (A regular expression literal is read as code; bot.ts has none to speak of.)
 */
function withoutComments(text: string): string {
  const out: string[] = [];
  const blank = (from: number, to: number) => { out.push(text.slice(from, to).replace(/[^\n]/g, " ")); };
  let at = 0, kept = 0;
  while (at < text.length) {
    const c = text[at], next = text[at + 1];
    if (c === "/" && (next === "/" || next === "*")) {
      out.push(text.slice(kept, at));
      const close = next === "/" ? text.indexOf("\n", at) : text.indexOf("*/", at + 2);
      const end = close < 0 ? text.length : next === "/" ? close : close + 2;
      blank(at, end);
      at = kept = end;
    } else if (c === "\"" || c === "'" || c === "`") {
      at++;
      while (at < text.length && text[at] !== c && (c === "`" || text[at] !== "\n")) at += text[at] === "\\" ? 2 : 1;
      at++;
    } else at++;
  }
  out.push(text.slice(kept));
  return out.join("");
}

/** Whether a line exports something named `ui`, or everything (`export {`, `export *`): line by line, in linear time. */
function exportsUi(line: string): boolean {
  if (/^[ \t]*export[ \t]*([{*]|$)/.test(line)) return true;
  // Each statement on the line: an `export` with `ui` after it, as `/\bexport\b[^\n;]*\bui\b/` matched (that pattern
  // scans the rest of the line again from every `export`, so a line of them took quadratic time).
  return line.split(";").some(statement => {
    const at = statement.search(/\bexport\b/);
    return at >= 0 && /\bui\b/.test(statement.slice(at + "export".length));
  });
}

/**
 * What gives the page handlers of a bot.ts's composed modules to their pages, for a template update that adds a
 * module's page (update.ts): nothing (`has`: bot.ts exports them already), bot.ts with the export added, or why not.
 * It is one anchored edit, all or nothing: the one `import type { ... } from "camel-bots"` line gains `Ui`, and
 * UI_EXPORT goes after the one tools line. Nothing else changes, compose's line (and the storage it sets) least of all:
 * bot.ts is never made again, since the owner's bot.ts is theirs. A generated bot.ts becomes exactly what a new bot with
 * those modules and that storage has (botTs(ids, true, storage)). CRLF line ends match no anchor. Every test is a line's,
 * or one linear scan, of bot.ts without its comments (an anchor in a comment is none), and a bot.ts over BOT_TS_MAX is
 * read as one the owner changed before any of them runs.
 */
export function uiExportEdit(text: string | undefined): { has: true } | { botTs: string } | { why: string; byHand: boolean } {
  // `byHand`: whether adding UI_EXPORT_HOW to bot.ts makes the next plan add the page. Not for a bot with no bot.ts, nor
  // one past BOT_TS_MAX, which no line added brings back under it.
  if (text === undefined) return { why: "The bot has no bot.ts.", byHand: false };
  if (text.length > BOT_TS_MAX) return { why: "bot.ts doesn't compose its modules the usual way.", byHand: false };
  const lines = text.split("\n");
  const code = withoutComments(text);
  const codeLines = code.split("\n");
  if (codeLines.some(line => EXPORTS_BOT_UI.test(line.trimEnd())) || (/^export const ui\b/m.test(code) && /\.\.\.bot\.ui\.data\b/.test(code) && /\.\.\.bot\.ui\.methods\b/.test(code))) return { has: true };
  if (codeLines.some(line => EXPORTS_BOT_UI_OTHERWISE.test(line))) return { why: UI_EXPORT_OTHERWISE, byHand: false };
  if (codeLines.some(exportsUi)) return { why: "bot.ts has a ui export of its own.", byHand: true };
  // A `ui` of the bot's own would be declared twice by the export.
  if (/\bUi\b|\bbot\.ui\b|\b(?:const|let|var|function|class)\s+ui\b/.test(code)) return { why: "bot.ts already names ui, Ui or bot.ui.", byHand: true };
  // Lines, not text.replace: the same words in a comment, or `$` in a name, must not move the edit. An anchor is a whole
  // line of code with no comment on it, and compose is called once, by the `const bot` line.
  const plain = (at: number) => codeLines[at] === lines[at];
  const imports = lines.flatMap((line, at) => { const found = plain(at) && CAMEL_BOTS_TYPES.exec(line); return found ? [{ at, names: found[1]! }] : []; });
  const composes = codeLines.filter(line => line.startsWith("const bot = compose("));
  const calls = code.match(/\bcompose\s*\(/g)?.length ?? 0;
  const tools = lines.flatMap((line, at) => (line === TOOLS_EXPORT && plain(at) ? [at] : []));
  if (imports.length !== 1 || composes.length !== 1 || calls !== 1 || tools.length !== 1) return { why: "bot.ts doesn't compose its modules the usual way.", byHand: true };
  const edited = [...lines];
  edited[imports[0]!.at] = `import type { ${imports[0]!.names}, Ui } from "camel-bots";`;
  edited.splice(tools[0]! + 1, 0, UI_EXPORT);
  return { botTs: edited.join("\n") };
}

/**
 * bot.ts for these modules, in this order. `ui`: one of them has a dashboard page, so bot.ts exports the page handlers
 * too. Without it bot.ts is what it has always been: a bot with no page gets no `ui` export (even an empty one would
 * change its manifest).
 */
export function botTs(ids: readonly string[], ui = false, storage: "server" | "bot" = "server"): string {
  return [
    "// This bot is put together from modules in lib/ (NOTES.md lists them; lib/core/README.md says how they work).",
    "// The bot's own features go in a module of their own, last in the list (lib/core/README.md, \"This bot's own code\").",
    `import type { Bot, Manifest, Tools${ui ? ", Ui" : ""} } from "camel-bots";`,
    'import { compose } from "./lib/core/index.ts";',
    ...ids.map(importLine),
    "",
    `const bot = compose([${ids.map(importName).join(", ")}]${storage === "server" ? ', { storage: "server" }' : ""});`,
    "",
    "export const manifest = bot.manifest satisfies Manifest;",
    "export default bot.handlers satisfies Bot;",
    TOOLS_EXPORT,
    ...(ui ? [UI_EXPORT] : []),
    "",
  ].join("\n");
}

/** Whether these bot files hold the page of one of these modules. */
const hasPage = (files: Readonly<Record<string, string>>, ids: readonly string[]) => ids.some(id => Object.hasOwn(files, pagePath(id)));

/** A template's lib/<id>/index.ts in `dir`, as node loads it: template code runs nothing at load but defineModule. */
export const templateIndex = (id: string, dir = TEMPLATES): Promise<Record<string, unknown> & { default?: unknown }> => import(pathToFileURL(posix.join(dir, "lib", id, "index.ts")).href);

/** A module's own facts, from its default export (template code runs nothing at load but defineModule). */
export async function moduleFacts(id: string, dir = TEMPLATES): Promise<ModuleFacts | null> {
  const bundled = useBundled(dir);
  if (bundled) return bundled.facts?.[id] ?? null;
  try {
    const module = (await templateIndex(id, dir)).default as {
      title: string; description?: string; settings?: Record<string, { label: string }>; manifest?: { commands?: Array<{ name: string; group?: string }> };
    };
    return {
      title: module.title, ...(module.description ? { description: module.description } : {}),
      settings: Object.entries(module.settings ?? {}).map(([key, setting]) => ({ key, label: setting.label })),
      commands: (module.manifest?.commands ?? []).map(command => (command.group ? `${command.group} ${command.name}` : command.name)),
    };
  } catch {
    return null;
  }
}

/** NOTES.md's lines for these modules. */
export async function notesFor(modules: readonly CatalogEntry[], dir = TEMPLATES): Promise<string> {
  const lines: string[] = [];
  for (const entry of modules) {
    const facts = await moduleFacts(entry.id, dir);
    lines.push(`- **${facts?.title ?? entry.title}** (\`lib/${entry.id}/\`): ${facts?.description ?? entry.summary}`);
    if (facts?.commands.length) lines.push(`  Commands: ${facts.commands.map(command => `\`${command}\``).join(", ")}.`);
    if (facts?.settings.length) lines.push(`  Settings (/settings): ${facts.settings.map(setting => setting.label).join(", ")}.`);
    lines.push(`  What to change where: \`lib/${entry.id}/README.md\`.`);
  }
  return lines.join("\n");
}

const notesHead = (version: number) => [
  "## Modules",
  "",
  "This bot is put together from modules (`lib/`), listed in `bot.ts`'s `compose([...])`; messages go through them in that",
  "order. Each module's README.md says what it does and where to change it; `lib/core/README.md` says how modules work",
  "(settings, posting, timers, the queue, the bus). Staff change settings with `/settings`; `/help` lists the commands.",
  "The bot's own features go in a module of their own, last in the list.",
  `lib/core is version ${version} (\`lib/core/version.ts\`): modules added later expect at least that.`,
  "",
].join("\n");

/**
 * NOTES.md's `## Modules` section for these modules (what each is, where to change it), ending with a newline.
 * `coreVersion`: the bot's lib/core's (the templates' by default, as in a new bot).
 */
export async function modulesSection(modules: readonly CatalogEntry[], dir = TEMPLATES, coreVersion = templatesCoreVersion(dir)): Promise<string> {
  return `${notesHead(coreVersion)}${await notesFor(modules, dir)}\n`;
}

/**
 * The templates' lib/core files a bot lacks may be written into it, but never version.ts into a bot that has a
 * lib/core already: its other files may be older ones (conflicts left alone), and version.ts would claim they aren't.
 */
export const takesCoreFile = (existing: Readonly<Record<string, string>>, path: string) => path !== "lib/core/version.ts" || !Object.hasOwn(existing, "lib/core/index.ts");

/**
 * NOTES.md with `section` (modulesSection's) in place of its `## Modules` section, the rest kept as it is; added at the
 * end when it has none, and a new NOTES.md when there is none.
 */
export function mergeNotes(notes: string | undefined, section: string): string {
  const own = section.trimEnd();
  if (!notes?.trim()) return `# Notes\n\n${own}\n`;
  const start = /^## Modules[ \t]*$/m.exec(notes);
  if (!start) return `${notes.trimEnd()}\n\n${own}\n`;
  const after = start.index + start[0].length;
  const next = /^## /m.exec(notes.slice(after));
  return next ? `${notes.slice(0, start.index)}${own}\n\n${notes.slice(after + next.index)}` : `${notes.slice(0, start.index)}${own}\n`;
}

/** A new bot's files from catalog entries: lib/core, its modules, bot.ts and NOTES.md. */
export async function assembleTemplate(ids: readonly string[], options: { dir?: string; catalog?: CatalogEntry[] } = {}): Promise<Assembled> {
  const dir = options.dir ?? TEMPLATES;
  const catalog = options.catalog ?? readCatalog(dir);
  const { modules, problems } = resolveModules(ids, catalog);
  const files: Record<string, string> = { ...templateFiles("core", dir) };
  if (!files["lib/core/index.ts"]) problems.push("templates/lib/core/index.ts is missing");
  for (const entry of modules) {
    const own = templateFiles(entry.id, dir);
    if (!own[`lib/${entry.id}/index.ts`]) problems.push(`templates/lib/${entry.id}/index.ts is missing`);
    Object.assign(files, own);
  }
  const order = modules.map(entry => entry.id);
  files["bot.ts"] = botTs(order, hasPage(files, order));
  files["NOTES.md"] = `# Notes\n\n${await modulesSection(modules, dir)}`;
  problems.push(...sizeProblems(files));
  return { files, modules: order, problems };
}

/** The files that add modules to a bot made from templates, and what the builder still has to do by hand. */
export async function addModules(existing: Readonly<Record<string, string>>, ids: readonly string[], options: { dir?: string; catalog?: CatalogEntry[] } = {}): Promise<Added> {
  const dir = options.dir ?? TEMPLATES;
  const catalog = options.catalog ?? readCatalog(dir);
  const has = (id: string) => Object.hasOwn(existing, `lib/${id}/index.ts`);
  const present = catalog.filter(entry => entry.kind === "module" && has(entry.id));
  const { modules, problems } = resolveModules(ids, catalog);
  const added = modules.filter(entry => !has(entry.id));
  const files: Record<string, string> = {};
  const conflicts: string[] = [];
  const offer = (template: Record<string, string>) => {
    for (const [path, content] of Object.entries(template)) {
      if (!Object.hasOwn(existing, path)) files[path] = content;
      else if (existing[path] !== content) conflicts.push(path);
    }
  };
  offer(Object.fromEntries(Object.entries(templateFiles("core", dir)).filter(([path]) => takesCoreFile(existing, path))));
  for (const entry of added) offer(templateFiles(entry.id, dir));
  // bot.ts as generated for the modules it has is safe to generate again with the new ones; one the builder changed
  // gets the lines to add instead.
  const before = resolveModules(present.map(entry => entry.id), catalog).modules.map(entry => entry.id);
  const after = resolveModules([...before, ...added.map(entry => entry.id)], catalog).modules.map(entry => entry.id);
  // A generated bot.ts exports `ui` once a module with a page is in it, and keeps the export from then on.
  const storage = [false, true].some(ui => existing["bot.ts"] === botTs(before, ui, "bot")) ? "bot" : "server";
  const exported = existing["bot.ts"] === botTs(before, true, storage);
  const rewritten = exported || existing["bot.ts"] === botTs(before, false, storage);
  const paged = added.filter(entry => Object.hasOwn(templateFiles(entry.id, dir), pagePath(entry.id))).map(entry => entry.id);
  const pages = paged.length > 0;
  if (rewritten && added.length) files["bot.ts"] = botTs(after, exported || pages, storage);
  const core = { bot: Object.hasOwn(existing, "lib/core/index.ts") ? coreVersion(existing["lib/core/version.ts"]) ?? 1 : null, templates: templatesCoreVersion(dir) };
  // A lib/core older than PAGES_CORE can't hold a module's page, and an add never writes over it: the bot updates first.
  const behind = pagesProblem(core.bot, paged);
  if (behind) problems.push(behind);
  problems.push(...sizeProblems({ ...existing, ...files }));
  return {
    files, conflicts, added: added.map(entry => entry.id), problems, core,
    botTs: { rewritten: rewritten && added.length > 0, imports: added.map(entry => importLine(entry.id)), compose: added.map(entry => importName(entry.id)), ...(pages ? { ui: true as const } : {}) },
    notes: await notesFor(added, dir),
  };
}

/** What a bot's files break of camel-bots' limits (src/runtime/build.ts, BUNDLE_LIMITS; pages, PAGE_LIMITS.pages). */
export function sizeProblems(files: Record<string, string>): string[] {
  const problems: string[] = [];
  const paths = Object.keys(files);
  if (paths.length > BUNDLE_LIMITS.files) problems.push(`${paths.length} files: a bot has ${BUNDLE_LIMITS.files} at most`);
  // Every file in ui/ is a page to the page compiler (src/api/pages.ts), a module's or the bot's own.
  const pages = paths.filter(path => path.startsWith("ui/")).sort();
  if (pages.length > PAGE_LIMITS.pages) problems.push(`${pages.length} pages (${pages.join(", ")}): a bot has ${PAGE_LIMITS.pages} at most`);
  let total = 0;
  for (const path of paths) {
    total += Buffer.byteLength(files[path]!);
  }
  if (total > BUNDLE_LIMITS.totalBytes) problems.push(`The files add up to ${total} bytes: a bot's are ${BUNDLE_LIMITS.totalBytes} at most`);
  return problems;
}
