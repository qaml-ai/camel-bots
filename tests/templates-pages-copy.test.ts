// Module pages, outside the sandbox: where a module's page.tsx goes in a bot (ui/<id>.tsx) and every reader of template
// paths agreeing on it (assemble, use_template's plan, a bot's recorded copies, released.json, the changelog, updates);
// that a bot with no module page is made exactly as before pages; that a bot whose lib/core is from before pages is
// told to update first; the page budget; and the add-only record of released page handlers (names, shapes, and who may
// run each). Files and esbuild only: tests/templates-pages.test.ts runs the handlers themselves.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { currentRelease, releasedUiProblems, writeReleasedUi, writeReleases } from "../scripts/templates-released.ts";
import { TEMPLATE } from "../src/api/bots.ts";
import type { Db } from "../src/db.ts";
import { builds } from "../src/runtime/build.ts";
import { jsonValueProblem, type JsonSchema } from "../src/shared/bot-ui.ts";
import {
  addModules, assembleTemplate, botPath, botTs, CORE_API_SINCE, coreVersion, importLine, isPagePath, isTemplatePath, PAGE_SOURCE, PAGES_CORE, pagePath, pagesProblem, readCatalog, resolveModules,
  sizeProblems, templateFiles, templateModule, TEMPLATES, templatesCoreVersion, templateSource, UI_EXPORT, type CatalogEntry,
} from "../src/templates/assemble.ts";
import { readChangelog } from "../src/templates/changelog.ts";
import { DASHBOARD_NEXT, planTemplate, templateAnswer } from "../src/templates/draft.ts";
import { fileHash, recordCopies } from "../src/templates/record.ts";
import { latestOf, readReleased, releasedMatch } from "../src/templates/released.ts";
import { currentUi, readReleasedUi, uiProblems, type ReleasedHandler, type ReleasedUi } from "../src/templates/released-ui.ts";
import { planUpdate, TemplateUpdates, type TemplateUpdatesOptions } from "../src/templates/update.ts";
import { ALL_IN_ONE, PAGE_BUDGET, pageBudgetProblems } from "./template-harness.ts";
import { onRelease19, PAGEDEMO, PAGEDEMO_PAGE, pagedTemplates, PLAIN, release19Core } from "./templates-pages-rig.ts";

/** A templates/ folder with the test module that has a page (pagedemo) and one that has none (plain), gone when the test ends. */
function fixture(t: TestContext): { dir: string; catalog: CatalogEntry[] } {
  const templates = pagedTemplates();
  t.after(templates.close);
  return { dir: templates.dir, catalog: templates.catalog };
}

/**
 * The fixture with a second test module without a page, `quiet` (plain under another id), for a bot of two modules
 * without one. Test modules, not catalog ones: a catalog module may get a page in any release.
 */
function withQuiet(from: { dir: string; catalog: CatalogEntry[] }): { dir: string; catalog: CatalogEntry[] } {
  mkdirSync(join(from.dir, "lib", "quiet"), { recursive: true });
  writeFileSync(join(from.dir, "lib", "quiet", "index.ts"), PLAIN.replace(/plain/g, "quiet").replace(/Plain/g, "Quiet"));
  return { dir: from.dir, catalog: [...from.catalog, { id: "quiet", title: "Quiet", summary: "Says hello too.", needs: [], kind: "module", order: 20, offered: false }] };
}

/** The last templates release before module pages. */
const BEFORE_PAGES = 19;

/** bot.ts for a module without a page (the test-only plain), to the byte: as before pages, with server storage (#774). */
const PLAIN_BOT = `// This bot is put together from modules in lib/ (NOTES.md lists them; lib/core/README.md says how they work).
// The bot's own features go in a module of their own, last in the list (lib/core/README.md, "This bot's own code").
import type { Bot, Manifest, Tools } from "camel-bots";
import { compose } from "./lib/core/index.ts";
import plain from "./lib/plain/index.ts";

const bot = compose([plain], { storage: "server" });

export const manifest = bot.manifest satisfies Manifest;
export default bot.handlers satisfies Bot;
export const tools = bot.tools satisfies Tools;
`;

test("a module's page.tsx is the bot's ui/<id>.tsx, and every path rule agrees", t => {
  const { dir } = fixture(t);
  const files = templateFiles("pagedemo", dir);
  assert.deepEqual(Object.keys(files).sort(), ["lib/pagedemo/README.md", "lib/pagedemo/index.ts", "ui/pagedemo.tsx"], "no other .tsx is a bot's");
  assert.equal(files["ui/pagedemo.tsx"], PAGEDEMO_PAGE);

  assert.equal(botPath("pagedemo", PAGE_SOURCE), "ui/pagedemo.tsx");
  assert.equal(botPath("pagedemo", "index.ts"), "lib/pagedemo/index.ts");
  assert.equal(botPath("pagedemo", "nested/data.json"), "lib/pagedemo/nested/data.json");
  for (const within of ["other.tsx", "parts/page.tsx", "skip.txt", "page.jsx"]) assert.equal(botPath("pagedemo", within), null, within);

  const rule: Array<[path: string, module: string | null, page: boolean, template: boolean, source: string]> = [
    ["ui/pagedemo.tsx", "pagedemo", true, true, "lib/pagedemo/page.tsx"],
    ["ui/a-b.tsx", "a-b", true, true, "lib/a-b/page.tsx"],
    ["lib/pagedemo/index.ts", "pagedemo", false, true, "lib/pagedemo/index.ts"],
    ["lib/core/panel.ts", "core", false, true, "lib/core/panel.ts"],
    // Where a page lives under templates/ is not a path a bot has: nothing may record or release it.
    ["lib/pagedemo/page.tsx", "pagedemo", false, false, "lib/pagedemo/page.tsx"],
    // By its path alone, a page named as a module could be is one: each caller checks the id is a module's.
    ["ui/index.tsx", "index", true, true, "lib/index/page.tsx"],
    ["bot.ts", null, false, false, "bot.ts"],
    ["NOTES.md", null, false, false, "NOTES.md"],
    ["ui/Shop.tsx", null, false, false, "ui/Shop.tsx"],
    ["ui/parts/x.tsx", null, false, false, "ui/parts/x.tsx"],
    ["ui/pagedemo.ts", null, false, false, "ui/pagedemo.ts"],
    // A module id is 16 characters at most.
    ["ui/abcdefghijklmnopq.tsx", null, false, false, "ui/abcdefghijklmnopq.tsx"],
    ["lib/core", null, false, false, "lib/core"],
  ];
  for (const [path, module, page, template, source] of rule) {
    assert.deepEqual([templateModule(path), isPagePath(path), isTemplatePath(path), templateSource(path)], [module, page, template, source], path);
  }

  // Every file a bot gets leads back to its module and to the file under templates/ it was copied from.
  const roundTrip = (from: string, ids: string[]) => {
    for (const id of ids) {
      for (const path of Object.keys(templateFiles(id, from))) {
        assert.equal(templateModule(path), id, path);
        assert.ok(isTemplatePath(path), path);
        assert.ok(existsSync(join(from, templateSource(path))), path);
      }
    }
  };
  roundTrip(dir, ["core", "pagedemo", "plain"]);
  roundTrip(TEMPLATES, ["core", ...readCatalog().filter(entry => entry.kind === "module").map(entry => entry.id)]);
});

test("a new bot with a module page gets the page and a bot.ts that exports ui", async t => {
  const from = fixture(t);
  const made = await assembleTemplate(["pagedemo"], from);
  assert.deepEqual(made.problems, []);
  assert.deepEqual(made.modules, ["pagedemo"]);
  assert.equal(made.files["ui/pagedemo.tsx"], PAGEDEMO_PAGE);
  assert.equal(made.files["lib/pagedemo/page.tsx"], undefined);
  assert.deepEqual(Object.keys(made.files).filter(path => path.endsWith(".tsx")), ["ui/pagedemo.tsx"]);
  assert.equal(made.files["bot.ts"], botTs(["pagedemo"], true));
  assert.match(made.files["bot.ts"]!, /^import type \{ Bot, Manifest, Tools, Ui \} from "camel-bots";$/m);
  assert.ok(made.files["bot.ts"]!.endsWith(`export const tools = bot.tools satisfies Tools;\n${UI_EXPORT}\n`));

  const both = await assembleTemplate(["pagedemo", "plain"], from);
  assert.deepEqual(both.modules, ["plain", "pagedemo"]);
  assert.equal(both.files["bot.ts"], botTs(["plain", "pagedemo"], true));

  // The module beside it in the same folder has no page: its bot has no ui export and no page.
  const plain = await assembleTemplate(["plain"], from);
  assert.equal(plain.files["bot.ts"], botTs(["plain"]));
  assert.doesNotMatch(plain.files["bot.ts"]!, /\bui\b|\bUi\b/);
  assert.deepEqual(Object.keys(plain.files).filter(path => path.startsWith("ui/")), []);
});

test("a bot with no module page is made as before pages: the same bot.ts, no ui export, no page", async t => {
  const from = withQuiet(fixture(t));
  assert.equal(botTs(["plain"]), PLAIN_BOT);
  assert.equal(botTs(["plain"], false), PLAIN_BOT);
  assert.equal((await assembleTemplate(["plain"], from)).files["bot.ts"], PLAIN_BOT);

  const before = readReleased().versions[BEFORE_PAGES]!;
  const since = new Set(readChangelog().entries.filter(entry => entry.version > BEFORE_PAGES).flatMap(entry => entry.files));
  // Test modules without a page, alone and together, beside the real lib/core (a catalog module may get a page in any
  // release; tests/templates.test.ts builds every real module's bot).
  for (const ids of [["plain"], ["quiet"], ["plain", "quiet"]]) {
    const made = await assembleTemplate(ids, from);
    const at = ids.join(", ");
    assert.deepEqual(made.problems, [], at);
    assert.deepEqual(made.modules, ids, at);
    assert.equal(made.files["bot.ts"], botTs(made.modules), at);
    assert.doesNotMatch(made.files["bot.ts"]!, /\bui\b|\bUi\b/, at);
    assert.deepEqual(Object.keys(made.files).filter(path => !path.startsWith("lib/core/")).sort(), ["NOTES.md", "bot.ts", ...ids.map(id => `lib/${id}/index.ts`)], at);
    for (const [path, content] of Object.entries(made.files)) {
      if (path === "bot.ts" || path === "NOTES.md") continue;
      assert.ok(path.startsWith("lib/"), `${at}: ${path} is no file a bot had before pages`);
      assert.equal(content, readFileSync(join(from.dir, path), "utf8"), `${at}: ${path}`);
      // lib/core's files, which every bot has, are the ones release 19 had, to the byte, but for what a later release
      // says it changed.
      if (path.startsWith("lib/core/") && !since.has(path)) assert.equal(fileHash(content), before[path], `${path} is not as release ${BEFORE_PAGES} had it, and no later release names it`);
    }
  }
});

test("adding a module with a page writes the page and the ui export, and never over the bot's own files", async t => {
  const from = fixture(t);
  const plain = (await assembleTemplate(["plain"], from)).files;
  const added = await addModules(plain, ["pagedemo"], from);
  assert.deepEqual([added.problems, added.conflicts, added.added], [[], [], ["pagedemo"]]);
  assert.deepEqual(Object.keys(added.files).sort(), ["bot.ts", "lib/pagedemo/README.md", "lib/pagedemo/index.ts", "ui/pagedemo.tsx"]);
  assert.equal(added.files["ui/pagedemo.tsx"], PAGEDEMO_PAGE);
  assert.equal(added.files["bot.ts"], botTs(["plain", "pagedemo"], true));
  assert.deepEqual(added.botTs, { rewritten: true, imports: [importLine("pagedemo")], compose: ["pagedemo"], ui: true });

  // A bot.ts changed by hand is left alone: the answer says the ui export is needed too.
  const edited = await addModules({ ...plain, "bot.ts": `${plain["bot.ts"]}// mine\n` }, ["pagedemo"], from);
  assert.equal(edited.files["bot.ts"], undefined);
  assert.equal(edited.files["ui/pagedemo.tsx"], PAGEDEMO_PAGE);
  assert.deepEqual(edited.botTs, { rewritten: false, imports: [importLine("pagedemo")], compose: ["pagedemo"], ui: true });

  // A bot that exports ui already keeps the export when a module without a page is added.
  const paged = (await assembleTemplate(["pagedemo"], from)).files;
  const more = await addModules(paged, ["plain"], from);
  assert.deepEqual(Object.keys(more.files).sort(), ["bot.ts", "lib/plain/index.ts"]);
  assert.equal(more.files["bot.ts"], botTs(["plain", "pagedemo"], true));
  assert.deepEqual(more.botTs, { rewritten: true, imports: [importLine("plain")], compose: ["plain"] });

  // A page of the bot's own under the module's name is a conflict, left as it is, like any other file that differs.
  const own = await addModules({ ...plain, "ui/pagedemo.tsx": "// the bot's own page\n" }, ["pagedemo"], from);
  assert.deepEqual(own.conflicts, ["ui/pagedemo.tsx"]);
  assert.equal(own.files["ui/pagedemo.tsx"], undefined);
  assert.equal(own.botTs.ui, true);
  assert.equal(own.files["bot.ts"], botTs(["plain", "pagedemo"], true));

  // Two modules without a page: nothing about ui anywhere.
  const quiet = withQuiet(from);
  const two = await addModules(plain, ["quiet"], quiet);
  assert.deepEqual([two.problems, two.conflicts, two.added], [[], [], ["quiet"]]);
  assert.equal("ui" in two.botTs, false);
  assert.equal(two.files["bot.ts"], botTs(resolveModules(["plain", "quiet"], quiet.catalog).modules.map(entry => entry.id)));
  assert.deepEqual(Object.keys(two.files).sort(), ["bot.ts", "lib/quiet/index.ts"]);
});

test("a module's page counts toward a bot's ten pages", async t => {
  const from = fixture(t);
  const own = Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`ui/own${n}.tsx`, "export default null;\n"]));
  assert.deepEqual(sizeProblems(own), []);
  const problem = `11 pages (${[...Object.keys(own), "ui/pagedemo.tsx"].join(", ")}): a bot has 10 at most`;
  assert.deepEqual(sizeProblems({ ...own, "ui/pagedemo.tsx": PAGEDEMO_PAGE }), [problem]);

  const full = { ...(await assembleTemplate(["plain"], from)).files, ...own };
  assert.deepEqual((await addModules(full, ["pagedemo"], from)).problems, [problem]);
  const catalog = from.catalog.map(({ offered: _, ...entry }): CatalogEntry => entry);
  await assert.rejects(planTemplate(full, ["pagedemo"], { starter: TEMPLATE, dir: from.dir, catalog }), /11 pages .*a bot has 10 at most/, "nothing is written for a bot that would have eleven");
});

test("use_template writes the page, names it, and gives the ui line for a bot.ts changed by hand", async t => {
  const from = fixture(t);
  // The test modules are in no catalog the builder is offered: here they are, so the plan takes them.
  const options = { starter: TEMPLATE, dir: from.dir, catalog: from.catalog.map(({ offered: _, ...entry }): CatalogEntry => entry) };
  const made = await planTemplate({ "bot.ts": TEMPLATE }, ["pagedemo"], options);
  assert.equal(made.mode, "new");
  assert.equal(made.writes["ui/pagedemo.tsx"], PAGEDEMO_PAGE);
  assert.equal(made.writes["bot.ts"], botTs(["pagedemo"], true));
  assert.equal(made.botTs.ui, true);
  const answer = await templateAnswer(made, { written: Object.keys(made.writes), changed: [] }, from.dir);
  assert.deepEqual(answer.pages?.files, ["ui/pagedemo.tsx"]);
  assert.equal(answer.botTs, "bot.ts composes pagedemo");
  assert.ok(answer.next.endsWith(` and save. ${DASHBOARD_NEXT}`), answer.next);

  // A page that changed under the write was not written: it is a conflict, and not named as a page the bot now has.
  const raced = await templateAnswer(made, { written: Object.keys(made.writes).filter(path => path !== "ui/pagedemo.tsx"), changed: ["ui/pagedemo.tsx"] }, from.dir);
  assert.equal("pages" in raced, false);
  assert.ok(!raced.next.includes(DASHBOARD_NEXT), "no dashboard to look at when its page wasn't written");
  assert.deepEqual(raced.conflicts?.files, ["ui/pagedemo.tsx"]);

  // A module without a page: the plan and the answer say nothing of pages or ui.
  const plain = await planTemplate({ "bot.ts": TEMPLATE }, ["plain"], options);
  assert.equal(plain.writes["bot.ts"], botTs(["plain"]));
  assert.equal("ui" in plain.botTs, false);
  const plainAnswer = await templateAnswer(plain, { written: Object.keys(plain.writes), changed: [] }, from.dir);
  assert.equal("pages" in plainAnswer, false);
  assert.doesNotMatch(JSON.stringify(plainAnswer), /satisfies Ui|dashboard/);

  // The same bot with a bot.ts changed by hand: bot.ts is not written, and the lines to add include the ui export.
  const mine = { ...plain.writes, "bot.ts": `${plain.writes["bot.ts"]}// mine\n` };
  const adding = await planTemplate(mine, ["pagedemo"], options);
  assert.equal(adding.mode, "add");
  assert.equal(adding.writes["bot.ts"], undefined);
  assert.equal(adding.writes["ui/pagedemo.tsx"], PAGEDEMO_PAGE);
  assert.deepEqual(adding.botTs, { rewritten: false, imports: [importLine("pagedemo")], compose: ["pagedemo"], ui: true, composes: true });
  const told = await templateAnswer(adding, { written: Object.keys(adding.writes), changed: [] }, from.dir);
  assert.ok(typeof told.botTs === "object" && told.botTs.add.includes(UI_EXPORT), JSON.stringify(told.botTs));
  assert.deepEqual(told.pages?.files, ["ui/pagedemo.tsx"]);
});

test("a bot from before pages is not given a module with a page: use_template says to update first, and writes nothing", async t => {
  const from = fixture(t);
  const options = { starter: TEMPLATE, dir: from.dir, catalog: from.catalog.map(({ offered: _, ...entry }): CatalogEntry => entry) };
  // The bot's lib/core is release 19's, every file of it, as templates/released.json records that release.
  const recorded = Object.entries(readReleased().versions[BEFORE_PAGES]!).filter(([path]) => path.startsWith("lib/core/"));
  assert.deepEqual(Object.entries(release19Core()).map(([path, content]) => [path, fileHash(content)]), recorded);
  const old = onRelease19((await assembleTemplate(["plain"], from)).files);
  assert.deepEqual(Object.keys(old).filter(path => path.startsWith("lib/core/")).sort(), recorded.map(([path]) => path));
  assert.equal(coreVersion(old["lib/core/version.ts"]), 3);
  assert.equal(templatesCoreVersion(from.dir), 7, "the current core: module pages, isolated storage, what pages call on core, and checkIdsIn");

  // planTemplate is all use_template runs before it writes (src/api/builder.ts, useTemplate): a throw here writes nothing.
  const behind = (modules: string, version = 3) => `This bot's ready-made parts are behind, so nothing is written. ${modules}, and the bot's lib/core is version ${version}, older than pages need (version 6). Update the ready-made parts first: template_updates shows what would change, then update_templates with the owner's yes. Then call use_template again.`;
  const BEHIND = behind("pagedemo comes with a dashboard page");
  assert.deepEqual((await addModules(old, ["pagedemo"], from)).problems, [BEHIND]);
  await assert.rejects(planTemplate(old, ["pagedemo"], options), { message: BEHIND });
  await assert.rejects(planTemplate(old, ["plain", "pagedemo"], options), { message: BEHIND });
  await assert.rejects(planTemplate({ ...old, "bot.ts": `${old["bot.ts"]}// mine\n` }, ["pagedemo"], options), { message: BEHIND }, "a bot.ts changed by hand is no way round");
  // The whole call is refused, so no module of it is half added; and a module with a page that comes as another's need counts.
  const bare = onRelease19((await assembleTemplate([], from)).files);
  await assert.rejects(planTemplate(bare, ["plain", "pagedemo"], options), { message: BEHIND });
  const needing = options.catalog.map(entry => entry.id === "plain" ? { ...entry, needs: ["pagedemo"] } : entry);
  await assert.rejects(planTemplate(bare, ["plain"], { ...options, catalog: needing }), { message: BEHIND });
  // A starter bot.ts beside an older lib/core keeps that core, so it is the same bot.
  await assert.rejects(planTemplate({ ...release19Core(), "bot.ts": TEMPLATE }, ["pagedemo"], options), { message: BEHIND });
  // A core from before versions (no version.ts) is version 1.
  const { "lib/core/version.ts": _version, ...unversioned } = old;
  await assert.rejects(planTemplate(unversioned, ["pagedemo"], options), { message: behind("pagedemo comes with a dashboard page", 1) });

  // It refuses in that case only. The same bot takes a module without a page as it always has, on the core it has.
  const plain = await planTemplate(bare, ["plain"], options);
  assert.deepEqual([plain.mode, plain.added, plain.conflicts.filter(path => !path.startsWith("lib/core/"))], ["add", ["plain"], []]);
  assert.equal(plain.writes["lib/plain/index.ts"], PLAIN);
  assert.equal(plain.writes["bot.ts"], botTs(["plain"]));
  assert.deepEqual(Object.keys(plain.writes).filter(path => path.startsWith("lib/core/") || path.startsWith("ui/")), []);
  assert.match(plain.writes["NOTES.md"]!, /lib\/core is version 3 /);
  const again = await planTemplate(old, ["plain"], options);
  assert.deepEqual([again.added, again.already, again.writes], [[], ["plain"], {}], "asking for what it has is no refusal either");
  const starter = await planTemplate({ ...release19Core(), "bot.ts": TEMPLATE }, ["plain"], options);
  assert.deepEqual([starter.mode, starter.added], ["new", ["plain"]]);
  // Two modules without a page, on release 19's core.
  const quiet = withQuiet(from);
  const two = await addModules(onRelease19((await assembleTemplate(["plain"], quiet)).files), ["quiet"], quiet);
  assert.deepEqual([two.problems, two.added, two.core], [[], ["quiet"], { bot: 3, templates: templatesCoreVersion() }]);
  assert.deepEqual(Object.keys(two.files).filter(path => path.startsWith("ui/")), []);
  // A bot on today's core, and a new bot, take the module with its page (the two tests above).
  const current = (await assembleTemplate(["plain"], from)).files;
  assert.deepEqual((await addModules(current, ["pagedemo"], from)).problems, []);
  assert.equal((await planTemplate(current, ["pagedemo"], options)).writes["ui/pagedemo.tsx"], PAGEDEMO_PAGE);
});

test("every catalog module without a page, added to a bot on release 19's lib/core, makes a draft that builds: it needs nothing core gained since", async () => {
  // An add never writes over the lib/core a bot has, and a module without a page is added to any core (pagesProblem).
  // So such a module may import only what release 19's core exports: a newer name builds in templates/ but breaks the
  // older bot's next check ("No matching export"). A module with a page is refused on that core instead (the bot
  // updates first), so every catalog module is one or the other here, whichever have pages by now. Every entry is
  // offered, whatever the builder is shown at the time.
  const catalog = readCatalog().map(({ offered: _, ...entry }): CatalogEntry => entry);
  const modules = catalog.filter(entry => entry.kind === "module").map(entry => entry.id);
  const pageless = modules.filter(id => !Object.hasOwn(templateFiles(id), pagePath(id)));
  // The list shrinks as modules get pages. Once it is empty no module goes on an older core and this test checks
  // nothing: it fails then, to be taken out on purpose rather than pass empty.
  assert.ok(pageless.length > 0, "every catalog module has a page now: none is added to an older lib/core, so this test has nothing left to check");
  const old = onRelease19((await assembleTemplate([])).files);
  const version = coreVersion(old["lib/core/version.ts"])!;
  assert.ok(version < PAGES_CORE, `release 19's lib/core is version ${version}`);
  for (const id of modules.filter(id => !pageless.includes(id))) {
    await assert.rejects(planTemplate(old, [id], { starter: TEMPLATE, catalog }), { message: pagesProblem(version, [id])! }, id);
  }
  for (const id of pageless) {
    const plan = await planTemplate(old, [id], { starter: TEMPLATE, catalog });
    assert.deepEqual([plan.mode, plan.added, Object.keys(plan.writes).filter(path => path.startsWith("lib/core/"))], ["add", [id], []], id);
    // As check bundles the draft (src/api/bots.ts, codeOf): notes and pages are not code.
    const code = Object.fromEntries(Object.entries({ ...old, ...plan.writes }).filter(([path]) => !path.endsWith(".md") && !path.startsWith("ui/")));
    await builds.bundle(code, "bot.ts").catch((error: Error) => assert.fail(`${id} on release 19's core: ${error.message}`));
  }
});

/**
 * Why a module calls a core API newer than a core use_template can add it to (CORE_API_SINCE), one sentence each: with
 * a page, PAGES_CORE's; without, `oldest` (release 19's). Its code is read without comments, so a note naming an API
 * doesn't count.
 */
function coreApiProblems(id: string, files: Readonly<Record<string, string>>, paged: boolean, oldest: number): string[] {
  const floor = paged ? PAGES_CORE : oldest;
  const code = Object.entries(files).filter(([path]) => /\.tsx?$/.test(path))
    .map(([, text]) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")).join("\n");
  return Object.entries(CORE_API_SINCE).filter(([api, since]) => since > floor && new RegExp(`\\bcore\\.${api}\\s*\\(`).test(code)).map(([api, since]) => paged
    ? `${id} calls core.${api}, which core ${since} added, but use_template can add a module with a page to a bot on core ${floor}, so raise PAGES_CORE to ${since}.`
    : `${id} calls core.${api}, which core ${since} added, but use_template can add a module without a page to a bot on release 19's core ${floor}, so it can't call it.`);
}

test("a catalog module calls no core API newer than every core use_template can add it to (CORE_API_SINCE): PAGES_CORE's with a page, release 19's without", () => {
  const oldest = coreVersion(release19Core()["lib/core/version.ts"]);
  assert.equal(oldest, 3);
  // The table has every call core gained since release 19's core, and only those (storage and eventGuild are values:
  // see the table).
  const members = (moduleTs: string) => [...(/export interface Core<[^{]*\{([\s\S]*?)\n\}/.exec(moduleTs)?.[1] ?? "").matchAll(/^  (?:readonly )?(\w+)[<(:?]/gm)].map(found => found[1]!);
  const then = new Set(members(release19Core()["lib/core/module.ts"]!));
  const gained = [...new Set(members(readFileSync(join(TEMPLATES, "lib", "core", "module.ts"), "utf8")))].filter(name => !then.has(name) && name !== "storage" && name !== "eventGuild");
  assert.deepEqual(gained.sort(), Object.keys(CORE_API_SINCE).sort());
  for (const [api, since] of Object.entries(CORE_API_SINCE)) assert.ok(since > oldest! && since <= templatesCoreVersion(), api);
  const problems = readCatalog().filter(entry => entry.kind === "module").flatMap(entry => {
    const files = templateFiles(entry.id);
    return coreApiProblems(entry.id, files, Object.hasOwn(files, pagePath(entry.id)), oldest!);
  });
  assert.deepEqual(problems, []);
  // The scan itself: a call counts, a comment doesn't, and each problem is one sentence naming the module and the API.
  assert.deepEqual(coreApiProblems("demo", { "lib/demo/index.ts": "// core.checkIdsIn(guild) one day\nawait core.checkIdsIn(guild, \"role\", ids);", "ui/demo.tsx": "" }, true, 3),
    ["demo calls core.checkIdsIn, which core 7 added, but use_template can add a module with a page to a bot on core 6, so raise PAGES_CORE to 7."]);
  assert.deepEqual(coreApiProblems("demo", { "lib/demo/index.ts": "/* core.problems(guild) */ const at = \"https://example.com\";" }, false, 3), []);
  assert.deepEqual(coreApiProblems("demo", { "lib/demo/index.ts": "const checked = await core.checkSetting(\"limit\", 1);" }, false, 3),
    ["demo calls core.checkSetting, which core 6 added, but use_template can add a module without a page to a bot on release 19's core 3, so it can't call it."]);
});

test("pagesProblem with PAGES_CORE 6: a bot whose lib/core is 4 or 5 (pages, but before checkSetting and problems) updates first, as one from before pages does", async t => {
  const from = fixture(t);
  assert.equal(PAGES_CORE, 6);
  // Core 7 added checkIdsIn, which no page calls yet: the first module with a page that calls it raises PAGES_CORE to 7.
  assert.equal(templatesCoreVersion(), 7);
  assert.ok(templatesCoreVersion() >= PAGES_CORE, "today's core holds today's pages");
  const behind = (version: number) => `This bot's ready-made parts are behind, so nothing is written. pagedemo comes with a dashboard page, and the bot's lib/core is version ${version}, older than pages need (version 6). Update the ready-made parts first: template_updates shows what would change, then update_templates with the owner's yes. Then call use_template again.`;
  for (const version of [1, 3, 4, 5]) assert.equal(pagesProblem(version, ["pagedemo"]), behind(version), `version ${version}`);
  for (const version of [6, 7, null]) assert.equal(pagesProblem(version, ["pagedemo"]), null, `version ${version}`);
  assert.equal(pagesProblem(4, []), null, "a module without a page goes on any core");
  assert.match(pagesProblem(5, ["pagedemo", "other"])!, /pagedemo, other each come with a dashboard page/);
  // A bot on core 5 (release 21's version), as use_template meets it: nothing written, the same words.
  const current = (await assembleTemplate(["plain"], from)).files;
  const five = { ...current, "lib/core/version.ts": "export const CORE_VERSION = 5;" };
  assert.deepEqual((await addModules(five, ["pagedemo"], from)).problems, [behind(5)]);
  const options = { starter: TEMPLATE, dir: from.dir, catalog: from.catalog.map(({ offered: _, ...entry }): CatalogEntry => entry) };
  await assert.rejects(planTemplate(five, ["pagedemo"], options), { message: behind(5) });
  assert.deepEqual((await planTemplate(five, ["plain"], options)).already, ["plain"], "a module it has: nothing to add");
  // A module without a page it doesn't have yet goes on core 5 as before, with its core left as it is.
  const quiet = withQuiet(from);
  const adding = await planTemplate(five, ["quiet"], { ...options, catalog: quiet.catalog.map(({ offered: _, ...entry }): CatalogEntry => entry) });
  assert.deepEqual([adding.mode, adding.added, Object.keys(adding.writes).filter(path => !path.startsWith("lib/quiet/")).sort()], ["add", ["quiet"], ["NOTES.md", "bot.ts"]], "one without a page, as before");
  assert.deepEqual((await addModules(current, ["pagedemo"], from)).problems, [], "core 6 takes it");
});

test("released.json, the changelog and updates name a page as a bot has it, and an edited page blocks nothing", async t => {
  const from = fixture(t);
  const { dir } = from;
  const changelog = (entries: object[]) => writeFileSync(join(dir, "changelog.json"), `${JSON.stringify({ baseline: 1, entries }, null, 2)}\n`);
  const two = { version: 2, kind: "normal", data: false, files: ["lib/pagedemo/README.md", "lib/pagedemo/index.ts", "lib/plain/index.ts", "ui/pagedemo.tsx"], summary: "Add the page demo." };
  changelog([two]);

  // Release 1 was lib/core alone; release 2 is the tree, the page among its files under the bot's path.
  const current = currentRelease(dir);
  assert.equal(current["ui/pagedemo.tsx"], fileHash(PAGEDEMO_PAGE));
  assert.deepEqual(Object.keys(current).filter(path => path.endsWith(".tsx")), ["ui/pagedemo.tsx"]);
  assert.deepEqual(readChangelog(dir).entries.map(entry => entry.version), [2]);
  writeReleases({ 1: Object.fromEntries(Object.entries(current).filter(([path]) => path.startsWith("lib/core/"))), 2: current }, { dir });
  const released = readReleased(dir);
  assert.deepEqual(latestOf(released), current);
  assert.deepEqual(releasedMatch(released, "ui/pagedemo.tsx", PAGEDEMO_PAGE), { versions: [2] });
  assert.deepEqual(releasedMatch(released, "ui/pagedemo.tsx", `${PAGEDEMO_PAGE}// the owner's\n`), { versions: [] });

  // Updates start only when the tree is the newest release, file for file: this is what turns them off for every bot
  // when a path rule disagrees, so it is tried with a page in the tree.
  const updates = () => new TemplateUpdates({ dir } as unknown as TemplateUpdatesOptions);
  assert.doesNotThrow(updates);
  const { "ui/pagedemo.tsx": _page, ...without } = current;
  writeReleases({ 2: without }, { dir, force: true });
  assert.throws(updates, /does not match the latest released hashes/, "a release that left the page out is not the tree");
  writeReleases({ 2: { ...current, "lib/pagedemo/page.tsx": fileHash(PAGEDEMO_PAGE) } }, { dir, force: true });
  assert.throws(() => readReleased(dir), /bot-relative lib\/ path, or a module's page/, "the templates' own path for a page is no bot's path");
  writeReleases({ 2: current }, { dir, force: true });
  assert.doesNotThrow(updates);

  // The changelog names the page the same way, and its newest entry's files must exist under templates/.
  changelog([{ ...two, files: [...two.files, "lib/pagedemo/page.tsx"] }]);
  assert.throws(() => readChangelog(dir), /bot-relative lib\/ path, or a module's page/);
  changelog([{ ...two, files: [...two.files, "ui/Shop.tsx"] }]);
  assert.throws(() => readChangelog(dir), /bot-relative lib\/ path, or a module's page/);
  changelog([{ ...two, files: [...two.files, "ui/plain.tsx"] }]);
  assert.throws(() => readChangelog(dir), /file does not exist: ui\/plain\.tsx/);
  changelog([two]);

  // A bot made from this tree is current. `latest` is put together as TemplateUpdates does it.
  const latest = () => Object.assign(templateFiles("core", dir), ...from.catalog.map(entry => templateFiles(entry.id, dir)));
  const plan = (sources: Record<string, string>) => planUpdate({ sources, latest: latest(), released: readReleased(dir), changelog: readChangelog(dir), catalog: from.catalog });
  const bot = (await assembleTemplate(["pagedemo"], from)).files;
  assert.deepEqual([plan(bot).state, plan(bot).files, plan(bot).pending], ["current", [], []]);

  // Release 3 changes the module's code and its page.
  writeFileSync(join(dir, "lib", "pagedemo", "index.ts"), `${PAGEDEMO}// a fix\n`);
  writeFileSync(join(dir, "lib", "pagedemo", "page.tsx"), `${PAGEDEMO_PAGE}// a fix\n`);
  changelog([two, { version: 3, kind: "normal", data: false, files: ["lib/pagedemo/index.ts", "ui/pagedemo.tsx"], summary: "Fix the page demo." }]);
  writeReleases({ 3: currentRelease(dir) }, { dir });
  assert.doesNotThrow(updates);

  // The bot that left its page alone gets both files.
  const moved = plan(bot);
  assert.equal(moved.state, "held", "a normal fix waits for the owner's request, as ever");
  assert.deepEqual(moved.pending.map(fix => fix.version), [3]);
  assert.deepEqual(moved.files.map(file => [file.path, file.action, file.baseVersion]), [["lib/pagedemo/index.ts", "update", 2], ["ui/pagedemo.tsx", "update", 2]]);
  assert.equal(moved.files[1]!.after, `${PAGEDEMO_PAGE}// a fix\n`);

  // The bot whose owner changed the page gets the module's code all the same, and keeps its page.
  const edited = plan({ ...bot, "ui/pagedemo.tsx": `${PAGEDEMO_PAGE}// the owner's\n` });
  assert.equal(edited.state, "held");
  assert.deepEqual(edited.files.map(file => [file.path, file.action]), [["lib/pagedemo/index.ts", "update"]]);
  assert.deepEqual(edited.reasons, moved.reasons);
});

test("a bot's recorded copies include its module pages, and never bot.ts, NOTES.md or the bot's own pages", async () => {
  const asked: unknown[][] = [];
  const db = { query: async (_sql: string, params: unknown[]) => { asked.push(params); return { rows: [] }; } } as unknown as Pick<Db, "query">;
  const writes = {
    "bot.ts": "bot", "NOTES.md": "notes", "lib/pagedemo/index.ts": "code", "ui/pagedemo.tsx": "page",
    "lib/pagedemo/page.tsx": "the templates' path for the page, never a bot's", "ui/Shop.tsx": "a page of the bot's own",
  };
  await recordCopies(db, "bot-1", writes, Object.keys(writes), 7);
  assert.deepEqual(asked, [["bot-1", ["lib/pagedemo/index.ts", "ui/pagedemo.tsx"], [fileHash("code"), fileHash("page")], 7]]);
  await recordCopies(db, "bot-1", writes, ["bot.ts", "NOTES.md", "ui/Shop.tsx"], 7);
  assert.equal(asked.length, 1, "nothing to record asks nothing");
});

test("every module's page handlers fit the page budget, and the commonest all-in-one leaves the bot's own pages room", async t => {
  assert.equal(PAGE_BUDGET.limit, 32, "the bot limit this budget is cut from (src/shared/bot-ui.ts, PAGE_LIMITS.items)");
  assert.ok(PAGE_BUDGET.allInOne < PAGE_BUDGET.limit);
  assert.ok(PAGE_BUDGET.data <= PAGE_BUDGET.allInOne && PAGE_BUDGET.methods <= PAGE_BUDGET.allInOne);

  const real = await currentUi();
  assert.deepEqual(pageBudgetProblems(real), []);
  // bot.ts exports `ui` only in a bot with a module page, so handlers without a page could never be called.
  for (const id of Object.keys(real)) assert.ok(existsSync(join(TEMPLATES, "lib", id, PAGE_SOURCE)), `${id} has page handlers and no ${PAGE_SOURCE}`);

  // The check itself: one module over its own budget, and seven within theirs that are over together.
  const names = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, n) => [`name${n}`, {}]));
  assert.deepEqual(pageBudgetProblems({ big: { data: names(5), methods: names(6) } }), [
    "big has 5 page data: a module has 4 at most",
    "big has 6 page methods: a module has 5 at most",
  ]);
  assert.deepEqual(pageBudgetProblems({ big: { data: names(4), methods: names(5) } }), []);
  assert.deepEqual(pageBudgetProblems(Object.fromEntries(ALL_IN_ONE.map(id => [id, { data: names(4), methods: names(5) }]))), [
    `${ALL_IN_ONE.join(", ")} have ${4 * ALL_IN_ONE.length} page data together: 24 at most, so the bot's own pages keep 8 of a bot's 32`,
    `${ALL_IN_ONE.join(", ")} have ${5 * ALL_IN_ONE.length} page methods together: 24 at most, so the bot's own pages keep 8 of a bot's 32`,
  ]);

  // The test module is within it too (three data, five methods).
  const from = fixture(t);
  const demo = await currentUi(from.dir);
  assert.deepEqual(pageBudgetProblems(demo), []);
  assert.deepEqual([Object.keys(demo.pagedemo!.data).length, Object.keys(demo.pagedemo!.methods).length], [3, 5]);
});

test("what a page gets before the module's tables exist fits the shape its data declares", async t => {
  const from = fixture(t);
  type Declared = { ui?: { data?: Record<string, { empty: unknown; output?: JsonSchema }> } } | undefined;
  let checked = 0;
  for (const [dir, ids] of [[from.dir, ["pagedemo"]], [TEMPLATES, readCatalog().filter(entry => entry.kind === "module").map(entry => entry.id)]] as Array<[string, string[]]>) {
    for (const id of ids) {
      const module = (await import(pathToFileURL(join(dir, "lib", id, "index.ts")).href)).default as Declared;
      for (const [name, handler] of Object.entries(module?.ui?.data ?? {})) {
        if (handler.output === undefined) continue;
        checked++;
        assert.equal(jsonValueProblem(handler.output, handler.empty), null, `${id} ui.data.${name}: \`empty\` must be an answer of its \`output\``);
      }
    }
  }
  assert.ok(checked > 0, "pagedemo's notes declares an output");
  const rows: JsonSchema = { type: "object", required: ["rows"], properties: { rows: { type: "array", items: { type: "object", properties: {} } } }, additionalProperties: false };
  assert.equal(jsonValueProblem(rows, { rows: [] }), null);
  assert.notEqual(jsonValueProblem(rows, {}), null, "an `empty` that leaves a required field out is caught");
  assert.notEqual(jsonValueProblem(rows, { rows: [], total: 0 }), null, "and one with a field the output does not declare");
});

// A module's handlers as one release recorded them, for the add-only rule below.
const CASES: ReleasedHandler = {
  needs: ["manageServer"],
  input: {
    type: "object", required: ["page"], additionalProperties: false,
    properties: { page: { type: "integer", minimum: 1, maximum: 50 }, kind: { type: "string", enum: ["warn", "ban"] }, q: { type: "string", maxLength: 100 } },
  },
  output: {
    type: "object", required: ["rows"],
    properties: {
      rows: { type: "array", items: { type: "object", required: ["id"], properties: { id: { type: "integer" }, reason: { type: "string" } } } },
      total: { type: "integer" },
    },
  },
};
const WAS: ReleasedUi = {
  demo: {
    data: { cases: CASES },
    methods: { close: { needs: ["ban", "manageServer"], input: { type: "object", required: ["id"], properties: { id: { type: "integer" } } } }, sweep: { needs: [] } },
  },
};
/** WAS with one change made to it. */
const changed = (edit: (now: any) => void): ReleasedUi => {
  const now = structuredClone(WAS);
  edit(now);
  return now;
};
const breaks = (edit: (now: any) => void) => uiProblems(WAS, changed(edit));

test("released page handlers are add-only: the tree keeps every name and shape templates/released-ui.json has", async t => {
  const current = await currentUi();
  assert.deepEqual(uiProblems(readReleasedUi(), current), [], "A released page data or method is gone or changed shape: bots keep pages that call it (templates/README.md)");
  assert.deepEqual(readReleasedUi(), current, "Page handlers were added or changed: add the release's changelog entry, then run npm run templates:released -- --current");

  // What the record is made from: each catalog module's `ui`, names sorted: the permissions each handler needs (sorted
  // too) and its shapes.
  const from = fixture(t);
  const demo = await currentUi(from.dir);
  assert.deepEqual(Object.keys(demo), ["pagedemo"], "a module without handlers is not in it");
  assert.deepEqual(Object.keys(demo.pagedemo!.data), ["notes", "seen", "sneak"]);
  assert.deepEqual(Object.keys(demo.pagedemo!.methods), ["add", "flag", "jot", "purge", "remove"]);
  assert.deepEqual(demo.pagedemo!.methods.purge, { needs: ["ban", "manageServer"] });
  assert.deepEqual(demo.pagedemo!.methods.jot!.needs, [], "a handler anyone in the server may run is recorded as needing nothing");
  assert.deepEqual(demo.pagedemo!.data.seen, { needs: [], input: { type: "object", properties: { note: { type: "string", maxLength: 100 } }, additionalProperties: false } });
  assert.deepEqual(uiProblems(demo, demo), []);

  // The record is written whole. A release that asks more of the people who run a handler is written like any other.
  assert.deepEqual(releasedUiProblems(WAS, from.dir), [], "nothing is recorded yet");
  writeReleasedUi(WAS, { dir: from.dir });
  assert.deepEqual(readReleasedUi(from.dir), WAS);
  const stricter = changed(now => { now.demo.methods.close.needs = ["ban", "kick", "manageServer"]; });
  writeReleasedUi(stricter, { dir: from.dir });
  assert.deepEqual(readReleasedUi(from.dir), stricter);
  // Taking a permission away again (who may close would widen) is refused, with no way past it here (code review M7:
  // --force replaces released.json's history, never this check).
  assert.deepEqual(releasedUiProblems(WAS, from.dir), ['demo ui.methods.close: needs: it no longer asks for "kick". A release may add a permission, never take one away']);
  assert.throws(() => writeReleasedUi(WAS, { dir: from.dir }), /add-only[\s\S]*demo ui\.methods\.close: needs: it no longer asks for "kick"[\s\S]*never this check/);
  assert.throws(() => writeReleasedUi(WAS, { dir: from.dir, force: true } as { dir: string }), /add-only/, "a force asked for anyway changes nothing");
  assert.deepEqual(readReleasedUi(from.dir), stricter, "a refusal writes nothing");
  // So is losing a released handler.
  const less = changed(now => { delete now.demo.methods.sweep; now.demo.methods.close.needs = ["ban", "kick", "manageServer"]; });
  assert.throws(() => writeReleasedUi(less, { dir: from.dir }), /add-only[\s\S]*demo ui\.methods\.sweep: it was released and is gone/);
  assert.deepEqual(readReleasedUi(from.dir), stricter, "a refusal writes nothing");
});

test("a released page handler can't lose its name, an argument, an answer field or a permission it needs", () => {
  const gone = (at: string) => `demo ui.${at}: it was released and is gone. Bots keep pages that call it: keep it, and add a new name beside it`;
  assert.deepEqual(breaks(now => { delete now.demo.data.cases; }), [gone("data.cases")]);
  assert.deepEqual(breaks(now => { now.demo.data.incidents = now.demo.data.cases; delete now.demo.data.cases; }), [gone("data.cases")], "a rename is a removal");
  assert.deepEqual(breaks(now => { now.demo.data.close = now.demo.methods.close; delete now.demo.methods.close; }), [gone("methods.close")], "so is a method made data");
  assert.deepEqual(breaks(now => { delete now.demo; }), [gone("data.cases"), gone("methods.close"), gone("methods.sweep")]);

  const input = (edit: (schema: any) => void, problem: string) =>
    assert.deepEqual(breaks(now => edit(now.demo.data.cases.input)), [`demo ui.data.cases: ${problem}`]);
  input(schema => { delete schema.properties.q; }, "input.q: an argument old pages send is gone");
  input(schema => { schema.required = ["page", "q"]; }, "input.q: it is now required, and an old page may not send it");
  input(schema => { schema.properties.sort = { type: "string" }; schema.required = ["page", "sort"]; }, "input.sort: it is now required, and an old page may not send it");
  input(schema => { schema.properties.page = { type: "string" }; }, "input.page: it was integer and is now string");
  input(schema => { schema.properties.page.maximum = 25; }, "input.page: maximum went down");
  input(schema => { schema.properties.page.minimum = 2; }, "input.page: minimum went up");
  input(schema => { schema.properties.q.maxLength = 50; }, "input.q: maxLength went down");
  input(schema => { schema.properties.q.minLength = 1; }, "input.q: minLength went up");
  input(schema => { schema.properties.kind.enum = ["warn"]; }, 'input.kind: it no longer takes "ban"');
  input(schema => { schema.properties.q.enum = ["spam"]; }, "input.q: it now takes only listed values, and took any");
  // A handler that took no arguments is called with none.
  assert.deepEqual(breaks(now => { now.demo.methods.sweep.input = { type: "object", required: ["all"], properties: { all: { type: "boolean" } } }; }),
    ["demo ui.methods.sweep: input.all: it is now required, and an old page may not send it"]);

  const output = (edit: (schema: any) => void, problem: string) =>
    assert.deepEqual(breaks(now => edit(now.demo.data.cases.output)), [`demo ui.data.cases: ${problem}`]);
  output(schema => { delete schema.properties.total; }, "output.total: a field old pages show is gone");
  output(schema => { delete schema.properties.rows.items.properties.reason; }, "output.rows.items.reason: a field old pages show is gone");
  output(schema => { schema.required = []; }, "output.rows: it was always there and now may be missing");
  output(schema => { schema.properties.rows.items.required = []; }, "output.rows.items.id: it was always there and now may be missing");
  output(schema => { schema.properties.total = { type: "string" }; }, "output.total: it was integer and is now string");
  assert.deepEqual(breaks(now => { delete now.demo.data.cases.output; }), ["demo ui.data.cases: output: it was released with a shape and now has none"]);

  // Who may run it: a release may ask for more, never for less. Loosening who may ban is never an accident.
  const needs = (at: string, ...taken: string[]) => `demo ui.${at}: needs: it no longer asks for ${taken.map(permission => `"${permission}"`).join(", ")}. A release may add a permission, never take one away`;
  assert.deepEqual(breaks(now => { now.demo.methods.close.needs = ["manageServer"]; }), [needs("methods.close", "ban")]);
  assert.deepEqual(breaks(now => { now.demo.methods.close.needs = []; }), [needs("methods.close", "ban", "manageServer")]);
  assert.deepEqual(breaks(now => { delete now.demo.methods.close.needs; }), [needs("methods.close", "ban", "manageServer")], "none recorded is none asked");
  assert.deepEqual(breaks(now => { now.demo.methods.close.needs = ["kick", "manageServer"]; }), [needs("methods.close", "ban")], "one permission in place of another takes one away");
  assert.deepEqual(breaks(now => { now.demo.data.cases.needs = []; }), [needs("data.cases", "manageServer")], "a read's too");

  // Both of a handler's shapes are checked with who may run it, and every handler.
  assert.deepEqual(breaks(now => {
    delete now.demo.data.cases.input.properties.q; delete now.demo.data.cases.output.properties.total; now.demo.data.cases.needs = [];
    delete now.demo.methods.sweep;
  }), [
    needs("data.cases", "manageServer"),
    "demo ui.data.cases: input.q: an argument old pages send is gone",
    "demo ui.data.cases: output.total: a field old pages show is gone",
    gone("methods.sweep"),
  ]);
});

test("a release may add page handlers, optional arguments, answer fields and permissions a handler needs, and loosen what it takes", () => {
  const free: Array<[what: string, edit: (now: any) => void]> = [
    ["nothing", () => {}],
    ["one more permission needed", now => { now.demo.methods.close.needs = ["ban", "kick", "manageServer"]; }],
    ["a permission for a handler that needed none", now => { now.demo.methods.sweep.needs = ["manageServer"]; now.demo.data.cases.needs = ["administrator", "manageServer"]; }],
    ["the same permissions in another order", now => { now.demo.methods.close.needs = ["manageServer", "ban"]; }],
    ["a new data name", now => { now.demo.data.more = {}; }],
    ["a new method", now => { now.demo.methods.reopen = { input: { type: "object", required: ["id"], properties: { id: { type: "integer" } } } }; }],
    ["a new module", now => { now.other = { data: {}, methods: { run: {} } }; }],
    ["a new optional argument", now => { now.demo.data.cases.input.properties.sort = { type: "string" }; }],
    ["an argument for a handler that took none", now => { now.demo.methods.sweep.input = { type: "object", properties: { all: { type: "boolean" } } }; }],
    ["a required argument made optional", now => { now.demo.data.cases.input.required = []; }],
    ["a wider bound", now => { now.demo.data.cases.input.properties.page.maximum = 100; now.demo.data.cases.input.properties.page.minimum = 0; }],
    ["a bound taken off", now => { delete now.demo.data.cases.input.properties.q.maxLength; }],
    ["one more listed value", now => { now.demo.data.cases.input.properties.kind.enum = ["warn", "ban", "kick"]; }],
    ["a list of values taken off", now => { delete now.demo.data.cases.input.properties.kind.enum; }],
    ["a new answer field", now => { now.demo.data.cases.output.properties.more = { type: "boolean" }; now.demo.data.cases.output.properties.rows.items.properties.by = { type: "string" }; }],
    ["an answer field that is now always there", now => { now.demo.data.cases.output.required = ["rows", "total"]; }],
    ["a shape for an answer that had none", now => { now.demo.methods.close.output = { type: "object", properties: { closed: { type: "boolean" } } }; }],
  ];
  for (const [what, edit] of free) assert.deepEqual(breaks(edit), [], what);
});
