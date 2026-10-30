/**
 * use_template (src/api/builder.ts): what template modules write into a bot's draft, from its files as read, and what the
 * tool answers. A bot still at the starter bot.ts (or with none) is made from the modules (assembleTemplate); any other
 * gets them added (addModules): new files only, never over one that differs (a conflict, left as it is), and bot.ts
 * rewritten only while it is as generated, else the lines to add. NOTES.md's `## Modules` section is made again for every
 * module the bot then has; the rest of NOTES.md stays. Pure: the caller reads and writes the draft.
 */
import { addModules, assembleTemplate, coreVersion, isOffered, mergeNotes, moduleFacts, modulesSection, readCatalog, resolveModules, takesCoreFile, TEMPLATES, type CatalogEntry } from "./assemble.ts";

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
  /** bot.ts: rewritten, or the lines to add by hand; `composes`, whether it composes modules at all. */
  botTs: { rewritten: boolean; imports: string[]; compose: string[]; composes: boolean };
}

const same = (a: string, b: string) => a.replace(/\r\n/g, "\n").trim() === b.replace(/\r\n/g, "\n").trim();
const COMPOSES = /\bcompose\s*\(\s*\[/;

/** Whether a bot's bot.ts is the starter a new bot gets (or it has none): then it is made from templates whole. */
export const isStarter = (files: Readonly<Record<string, string>>, starter: string) => !Object.hasOwn(files, "bot.ts") || same(files["bot.ts"]!, starter);

/** The template ids asked for, as written: trimmed, lowercase, once each. */
export const templateIds = (ids: readonly string[]) => [...new Set(ids.map(id => id.trim().toLowerCase()).filter(Boolean))];

/** What writing `ids` into a bot with these files takes. Throws, saying why, for an unknown or unoffered id or a bot past its limits. */
export async function planTemplate(files: Readonly<Record<string, string>>, ids: readonly string[], options: { starter: string; dir?: string; catalog?: CatalogEntry[] }): Promise<TemplatePlan> {
  const dir = options.dir ?? TEMPLATES;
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
    for (const [path, content] of Object.entries(made.files)) {
      if (path === "NOTES.md" || !takesCoreFile(files, path)) continue;
      if (path === "bot.ts" || !Object.hasOwn(files, path)) put(path, content);
      else if (files[path] !== content) conflicts.push(path);
    }
    // A starter that had a lib/core already keeps its version (1 before versions).
    const version = Object.hasOwn(files, "lib/core/index.ts") ? coreVersion(files["lib/core/version.ts"]) ?? 1 : undefined;
    put("NOTES.md", mergeNotes(files["NOTES.md"], await modulesSection(entries(made.modules), dir, version)));
    return { mode: "new", writes, conflicts, added: made.modules, already: [], modules: made.modules, botTs: { rewritten: true, imports: [], compose: [], composes: true } };
  }

  const present = catalog.filter(entry => entry.kind === "module" && Object.hasOwn(files, `lib/${entry.id}/index.ts`)).map(entry => entry.id);
  const adding = await addModules(files, wanted, { dir, catalog });
  if (adding.problems.length) throw new Error(adding.problems.join("; "));
  Object.assign(writes, adding.files);
  const modules = resolveModules([...present, ...adding.added], catalog).modules.map(entry => entry.id);
  if (adding.added.length) put("NOTES.md", mergeNotes(files["NOTES.md"], await modulesSection(entries(modules), dir, adding.core.bot ?? adding.core.templates)));
  return {
    mode: "add", writes, conflicts: adding.conflicts, added: adding.added,
    already: resolved.modules.map(entry => entry.id).filter(id => present.includes(id)), modules,
    botTs: { ...adding.botTs, composes: COMPOSES.test(files["bot.ts"] ?? "") },
  };
}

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
  const lines = `${plan.botTs.imports.join("\n")}${plan.botTs.imports.length ? "\n" : ""}// and in compose([...]), before the bot's own module: ${plan.botTs.compose.join(", ")}`;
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
    next: `Read lib/<module>/README.md before changing a module, and make what the person asked there (settings.ts defaults, its code), not in lib/core. Then check, preview the main paths${example ? ` (a grouped command by its name alone: command "${example.split(" ").at(-1)}")` : ""}, and save.`,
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
