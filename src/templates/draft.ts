/**
 * use_template (src/api/builder.ts): what template modules write into a bot's draft, from its files as read, and what the
 * tool answers. A bot still at the starter bot.ts (or with none) is made from the modules (assembleTemplate); any other
 * gets them added (addModules): new files only, never over one that differs (a conflict, left as it is), and bot.ts
 * rewritten only while it is as generated, else the lines to add. NOTES.md's `## Modules` section is made again for every
 * module the bot then has; the rest of NOTES.md stays. Plans are refused before anything is written: files past
 * BUNDLE_LIMITS (assemble.ts's sizeProblems), a bot that would not load (fit.ts: its code past what v8-exec takes, or
 * too many named modals), and a module with a dashboard page for a bot whose lib/core is older than PAGES_CORE
 * (pagesProblem: the bot updates its template parts first). Otherwise pure: the caller reads and writes the draft.
 */
import { FIT_LIMITS, FORMS_ALREADY, largest, loadSize, templateForms, TOO_BIG_ALREADY, tooBigWords, tooManyFormsWords } from "./fit.ts";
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

/** The probe's file name in a bot that adds modules to a bot.ts it didn't generate: it imports bot.ts and the new modules. */
const PROBE = "__template_size.ts";

/**
 * Throws, before anything is written, when the bot these files make would not load (src/templates/fit.ts): its code
 * past what v8-exec takes, or more named modals than a bot may have. Its words are for the person, and name the added
 * modules that add the most: each module's size is its bundle alone with core, so about. `probe`: the lines to add to a
 * bot.ts the builder changed, so its code and the new modules are bundled together. About 30 ms for a bot of eight
 * modules; the per-module sizes are made only when it refuses. Forms are the template modules' composed names with
 * `live`, the names of the bot's live version (fit.ts's liveForms), so its own module's count; each added module's
 * share is what it adds to them.
 */
async function checkFits(files: Readonly<Record<string, string>>, modules: readonly string[], added: readonly string[], probe: { imports: string[]; names: string[] } | undefined, options: { dir: string; catalog: CatalogEntry[]; limit?: number; live?: readonly string[] }) {
  if (!added.length) return;
  const adding = modules.length > added.length || probe !== undefined;
  // The limit is a parameter so a test can prove a refusal just past a bot's own size, with the same code path.
  const limit = options.limit ?? FIT_LIMITS.characters;
  const entry = probe ? PROBE : "bot.ts";
  const total = await loadSize(probe ? { ...files, [PROBE]: `import * as own from "./bot.ts";\n${probe.imports.join("\n")}\nexport default [own, ${probe.names.join(", ")}];\n` } : files, entry);
  if (total !== null && total > limit) {
    const alone = async (ids: string[]) => await loadSize((await assembleTemplate(ids, options)).files) ?? 0;
    const core = await alone([]);
    const sizes = Object.fromEntries(await Promise.all(added.map(async id => [id, Math.max(0, await alone([id]) - core)] as const)));
    const rest = total - Object.values(sizes).reduce((sum, size) => sum + size, 0);
    throw new Error(adding && rest > limit ? TOO_BIG_ALREADY : tooBigWords(largest(sizes), adding));
  }
  const live = options.live ?? [];
  const count = async (ids: readonly string[]) => { const forms = await templateForms(ids, options.dir); return forms && new Set([...forms.names, ...live]).size; };
  const forms = await count(modules);
  if (forms === null || forms <= FIT_LIMITS.forms) return;
  const present = modules.filter(id => !added.includes(id));
  const without = await count(present) ?? 0;
  const shares = Object.fromEntries(await Promise.all(added.map(async id => [id, (await count([...present, id]) ?? without) - without] as const)));
  const named = largest(shares);
  throw new Error(adding && !named.length ? FORMS_ALREADY : tooManyFormsWords(named, adding));
}

const same = (a: string, b: string) => a.replace(/\r\n/g, "\n").trim() === b.replace(/\r\n/g, "\n").trim();
const COMPOSES = /\bcompose\s*\(\s*\[/;

/** Whether a bot's bot.ts is the starter a new bot gets (or it has none): then it is made from templates whole. */
export const isStarter = (files: Readonly<Record<string, string>>, starter: string) => !Object.hasOwn(files, "bot.ts") || same(files["bot.ts"]!, starter) || same(files["bot.ts"]!, starter.replace('  storage: "server",\n', ""));

/** The template ids asked for, as written: trimmed, lowercase, once each. */
export const templateIds = (ids: readonly string[]) => [...new Set(ids.map(id => id.trim().toLowerCase()).filter(Boolean))];

/** What writing `ids` into a bot with these files takes. Throws, saying why, for an unknown or unoffered id or a bot past its limits. */
export async function planTemplate(files: Readonly<Record<string, string>>, ids: readonly string[], options: { starter: string; dir?: string; catalog?: CatalogEntry[]; limit?: number; liveForms?: readonly string[] }): Promise<TemplatePlan> {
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
    await checkFits({ ...files, ...writes }, made.modules, made.modules, undefined, { dir, catalog, ...(limit !== undefined ? { limit } : {}) });
    const ui = paged.length > 0;
    return { mode: "new", writes, conflicts, added: made.modules, already: [], modules: made.modules, botTs: { rewritten: true, imports: made.modules.map(importLine), compose: made.modules.map(importName), composes: true, ...(ui ? { ui: true as const } : {}) } };
  }

  const present = catalog.filter(entry => entry.kind === "module" && Object.hasOwn(files, `lib/${entry.id}/index.ts`)).map(entry => entry.id);
  const adding = await addModules(files, wanted, { dir, catalog });
  if (adding.problems.length) throw new Error(adding.problems.join("; "));
  Object.assign(writes, adding.files);
  const modules = resolveModules([...present, ...adding.added], catalog).modules.map(entry => entry.id);
  if (adding.added.length) put("NOTES.md", mergeNotes(files["NOTES.md"], await modulesSection(entries(modules), dir, adding.core.bot ?? adding.core.templates)));
  await checkFits({ ...files, ...writes }, modules, adding.added, adding.botTs.rewritten ? undefined : { imports: adding.botTs.imports, names: adding.botTs.compose }, { dir, catalog, ...(limit !== undefined ? { limit } : {}), ...(options.liveForms ? { live: options.liveForms } : {}) });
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
