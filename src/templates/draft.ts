/**
 * use_template (src/api/builder.ts): what template modules write into a bot's draft, from its files as read, and what the
 * tool answers. A bot still at the starter bot.ts (or with none) is made from the modules (assembleTemplate); any other
 * gets them added (addModules): new files only, never over one that differs (a conflict, left as it is), and bot.ts
 * rewritten only while it is as generated, else the lines to add. NOTES.md's `## Modules` section is made again for every
 * module the bot then has; the rest of NOTES.md stays. Two plans are refused before anything is written: one that would
 * bundle past BUNDLE_LIMITS, and a module with a dashboard page for a bot whose lib/core is older than PAGES_CORE
 * (pagesProblem: the bot updates its template parts first). Otherwise pure: the caller reads and writes the draft.
 */
import { BundleError, BUNDLE_LIMITS, builds } from "../runtime/build.ts";
import { addModules, assembleTemplate, coreVersion, importLine, importName, isOffered, mergeNotes, moduleFacts, modulesSection, pagePath, pagesProblem, readCatalog, resolveModules, takesCoreFile, TEMPLATES, UI_EXPORT, type CatalogEntry } from "./assemble.ts";

export interface TemplatePlan {
  /** `new`: the bot was the starter, and is made from the modules; `add`: they are added to the bot it is. */
  mode: "new" | "add";
  /** Files to write, by path (bot.ts and NOTES.md among them when they change). */
  writes: Record<string, string>;
  /** Template files the bot has with other content: left as they are. */
  conflicts: string[];
  /** The modules added (the ones they need included), in compose order. */
  added: string[];
  /** Modules asked for that the bot has already. */
  already: string[];
  /** Every module the bot composes once this is done (and bot.ts's lines are added), in compose order. */
  modules: string[];
  /**
   * bot.ts: rewritten, or the lines to add by hand; `composes`, whether it composes modules at all; `ui`, an added
   * module has a dashboard page, so a bot.ts changed by hand needs the `ui` export too.
   */
  botTs: { rewritten: boolean; imports: string[]; compose: string[]; composes: boolean; ui?: true };
}

const withCommas = (bytes: number) => bytes.toLocaleString("en-US");
/** The probe's file name in a bot that adds modules to a bot.ts it didn't generate: it imports bot.ts and the new modules. */
const PROBE = "__template_size.ts";

/** What `check` bundles of a bot's files, in bytes; null when they don't build (check says why, not this). */
async function bundledBytes(files: Readonly<Record<string, string>>, entry: string): Promise<number | null> {
  // As check bundles them (src/api/bots.ts, codeOf): notes and pages are not code.
  const code = Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md") && !path.startsWith("ui/")));
  try { return Buffer.byteLength(await builds.bundle(code, entry)); }
  catch (error) { if (error instanceof BundleError) return null; throw error; }
}

/**
 * Throws, before anything is written, when the bot these files make would bundle past BUNDLE_LIMITS.scriptBytes
 * (`check` would fail after the write): the total, how much to lose, and what each added module weighs (bundled alone
 * with core, so about). `probe`: the lines to add to a bot.ts the builder changed, so its code and the new modules are
 * bundled together. About 30 ms for a bot of eight modules; the per-module weights are made only when it refuses.
 */
async function checkBundle(files: Readonly<Record<string, string>>, added: readonly string[], probe: { imports: string[]; names: string[] } | undefined, options: { dir: string; catalog: CatalogEntry[]; limit?: number }) {
  if (!added.length) return;
  // The script limit is a parameter so a test can prove the refusal with a smaller one: real modules cannot reach 4 MB
  // (the heaviest all-in-one is about 1.1 MB), and a check nobody can exercise is a check that will rot.
  const limit = options.limit ?? BUNDLE_LIMITS.scriptBytes;
  const entry = probe ? PROBE : "bot.ts";
  const total = await bundledBytes(probe ? { ...files, [PROBE]: `import * as own from "./bot.ts";\n${probe.imports.join("\n")}\nexport default [own, ${probe.names.join(", ")}];\n` } : files, entry);
  if (total === null || total <= limit) return;
  const alone = async (ids: string[]) => await bundledBytes((await assembleTemplate(ids, options)).files, "bot.ts") ?? 0;
  const core = await alone([]);
  const weights = (await Promise.all(added.map(async id => [id, Math.max(0, await alone([id]) - core)] as const))).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const rest = total - weights.reduce((sum, [, bytes]) => sum + bytes, 0);
  throw new Error([
    `With these modules the bot would bundle to ${withCommas(total)} bytes, over the ${withCommas(limit)} a bot's script may be: check would fail after the files are written. Nothing is written.`,
    `Drop modules that weigh at least ${withCommas(total - limit)} bytes between them.`,
    `They weigh about: ${weights.map(([id, bytes]) => `${id} (${Math.round(bytes / 1024)} KB)`).join(", ")}.`,
    ...rest > limit ? [`Without all of them the bot is still about ${withCommas(rest)} bytes: its own code needs to be shorter.`] : [],
  ].join(" "));
}

const same = (a: string, b: string) => a.replace(/\r\n/g, "\n").trim() === b.replace(/\r\n/g, "\n").trim();
const COMPOSES = /\bcompose\s*\(\s*\[/;

/** Whether a bot's bot.ts is the starter a new bot gets (or it has none): then it is made from templates whole. */
export const isStarter = (files: Readonly<Record<string, string>>, starter: string) => !Object.hasOwn(files, "bot.ts") || same(files["bot.ts"]!, starter) || same(files["bot.ts"]!, starter.replace('  storage: "server",\n', ""));

/** The template ids asked for, as written: trimmed, lowercase, once each. */
export const templateIds = (ids: readonly string[]) => [...new Set(ids.map(id => id.trim().toLowerCase()).filter(Boolean))];

/** What writing `ids` into a bot with these files takes. Throws, saying why, for an unknown or unoffered id or a bot past its limits. */
export async function planTemplate(files: Readonly<Record<string, string>>, ids: readonly string[], options: { starter: string; dir?: string; catalog?: CatalogEntry[]; limit?: number }): Promise<TemplatePlan> {
  const dir = options.dir ?? TEMPLATES;
  const limit = options.limit;
  const catalog = options.catalog ?? readCatalog(dir);
  const wanted = templateIds(ids);
  // An entry marked "offered": false is not in the catalog as far as the asker can tell.
  const offered = catalog.filter(isOffered).map(entry => entry.id);
  if (!wanted.length) throw new Error(`templates: one or more of ${offered.join(", ")}`);
  const unknown = wanted.filter(id => !offered.includes(id));
  if (unknown.length) throw new Error(unknown.map(id => `No template "${id}": the catalog has ${offered.join(", ")}`).join("; "));
  const resolved = resolveModules(wanted, catalog);
  if (resolved.problems.length) throw new Error(resolved.problems.join("; "));
  const byId = new Map(catalog.map(entry => [entry.id, entry]));
  const entries = (list: readonly string[]) => list.map(id => byId.get(id)!).filter(Boolean);
  const writes: Record<string, string> = {};
  const conflicts: string[] = [];
  const put = (path: string, content: string) => { if (files[path] !== content) writes[path] = content; };

  if (isStarter(files, options.starter)) {
    const made = await assembleTemplate(wanted, { dir, catalog });
    if (made.problems.length) throw new Error(made.problems.join("; "));
    // A starter that had a lib/core already keeps it, and its version (1 before versions).
    const version = Object.hasOwn(files, "lib/core/index.ts") ? coreVersion(files["lib/core/version.ts"]) ?? 1 : undefined;
    const paged = made.modules.filter(id => Object.hasOwn(made.files, pagePath(id)));
    const behind = pagesProblem(version ?? null, paged);
    if (behind) throw new Error(behind);
    for (const [path, content] of Object.entries(made.files)) {
      if (path === "NOTES.md" || !takesCoreFile(files, path)) continue;
      if (path === "bot.ts" || !Object.hasOwn(files, path)) put(path, content);
      else if (files[path] !== content) conflicts.push(path);
    }
    put("NOTES.md", mergeNotes(files["NOTES.md"], await modulesSection(entries(made.modules), dir, version)));
    await checkBundle({ ...files, ...writes }, made.modules, undefined, { dir, catalog, ...(limit !== undefined ? { limit } : {}) });
    const ui = paged.length > 0;
    return { mode: "new", writes, conflicts, added: made.modules, already: [], modules: made.modules, botTs: { rewritten: true, imports: made.modules.map(importLine), compose: made.modules.map(importName), composes: true, ...(ui ? { ui: true as const } : {}) } };
  }

  const present = catalog.filter(entry => entry.kind === "module" && Object.hasOwn(files, `lib/${entry.id}/index.ts`)).map(entry => entry.id);
  const adding = await addModules(files, wanted, { dir, catalog });
  if (adding.problems.length) throw new Error(adding.problems.join("; "));
  Object.assign(writes, adding.files);
  const modules = resolveModules([...present, ...adding.added], catalog).modules.map(entry => entry.id);
  if (adding.added.length) put("NOTES.md", mergeNotes(files["NOTES.md"], await modulesSection(entries(modules), dir, adding.core.bot ?? adding.core.templates)));
  await checkBundle({ ...files, ...writes }, adding.added, adding.botTs.rewritten ? undefined : { imports: adding.botTs.imports, names: adding.botTs.compose }, { dir, catalog, ...(limit !== undefined ? { limit } : {}) });
  return {
    mode: "add", writes, conflicts: adding.conflicts, added: adding.added,
    already: resolved.modules.map(entry => entry.id).filter(id => present.includes(id)), modules,
    botTs: { ...adding.botTs, composes: COMPOSES.test(files["bot.ts"] ?? "") },
  };
}

/** `next`'s last sentence when use_template wrote a module's dashboard page. */
export const DASHBOARD_NEXT = "The bot has a dashboard too: look at it with preview_ui and ask the person what to change on it.";

/** use_template's answer: what was added (each module's commands and settings), what to do by hand, and next steps. */
export async function templateAnswer(plan: TemplatePlan, outcome: { written: string[]; changed: string[] }, dir = TEMPLATES) {
  const added = [];
  for (const id of plan.added) {
    const facts = await moduleFacts(id, dir);
    added.push({ id, ...(facts ? { title: facts.title, commands: facts.commands, settings: facts.settings.map(setting => `${setting.key}: ${setting.label}`) } : {}) });
  }
  const changed = outcome.changed;
  const conflicts = [...plan.conflicts, ...changed.filter(path => !plan.conflicts.includes(path))];
  const missed = (path: string) => changed.includes(path);
  // The added modules' dashboard pages that were written (docs/design/pages.md): ui/<id>.tsx each.
  const pages = plan.added.map(pagePath).filter(path => plan.writes[path] !== undefined && !missed(path));
  // A module's dashboard page calls its handlers through bot.ts's `ui` export: a bot.ts changed by hand needs that line.
  const ui = plan.botTs.ui ? `\n// and for the modules' dashboard pages, Ui in the camel-bots type import and this export (a bot.ts with a \`ui\` of its own spreads bot.ui.data and bot.ui.methods into it):\n${UI_EXPORT}` : "";
  const lines = `${plan.botTs.imports.join("\n")}${plan.botTs.imports.length ? "\n" : ""}// and in compose([...]), before the bot's own module: ${plan.botTs.compose.join(", ")}${ui}`;
  const botTs = plan.botTs.rewritten && !missed("bot.ts")
    ? `bot.ts composes ${plan.modules.join(", ")}`
    : !plan.added.length ? "bot.ts is as it was"
      : plan.botTs.composes || plan.botTs.rewritten ? { add: lines }
        : {
          add: lines,
          how: "bot.ts doesn't compose modules yet: make its own manifest and handlers a module (defineModule({ id: \"custom\", ... }), read_guide templates), and export compose([...modules, custom])'s manifest, handlers and tools, as lib/core/README.md shows. Until then the new files are unused.",
        };
  const example = added.flatMap(module => module.commands ?? []).find(command => command.includes(" "));
  return {
    modules: plan.modules,
    ...(added.length ? { added } : {}),
    ...(plan.already.length ? { already: plan.already } : {}),
    written: outcome.written.length,
    botTs,
    ...(conflicts.length ? { conflicts: { files: conflicts, why: "The bot's copy differs from the template's (or changed while this wrote): left as it is. If check fails in them, bring the bot's copy in line by hand." } } : {}),
    ...(plan.writes["NOTES.md"] !== undefined && !missed("NOTES.md") ? { notes: "NOTES.md's ## Modules section lists every module" } : {}),
    ...(pages.length ? { pages: { files: pages, what: "Each is its module's dashboard page, opened on the web. Look at one with preview_ui. Change what a page shows in the page; the data and actions it calls are the module's (its `ui`, in lib/<module>/)." } } : {}),
    next: `Read lib/<module>/README.md before changing a module, and make what the person asked there (settings.ts defaults, its code), not in lib/core. Then check, preview the main paths${example ? ` (a grouped command by its name alone: command "${example.split(" ").at(-1)}")` : ""}, and save.${pages.length ? ` ${DASHBOARD_NEXT}` : ""}`,
  };
}

/** use_template's description: what it does, when to use it, and the catalog (one line each), read when the tools are made. */
export function templateToolDescription(catalog: readonly CatalogEntry[] = readCatalog()): string {
  return [
    "Start a bot from templates, or add one to it: tested modules copied into its draft (lib/core/, lib/<id>/ each, composed in bot.ts), then the bot's own code to change.",
    "A new bot whose request matches templates starts from them (create_bot's `templates` does both), then is changed to fit what was asked; one matching none (a dice roller, an API lookup) is written without.",
    "Adding a feature a template covers to an existing bot adds its module. Never overwrites a file the bot changed. Templates:",
    ...catalog.filter(isOffered).map(entry => `- ${entry.id}: ${entry.summary}`),
  ].join("\n");
}
