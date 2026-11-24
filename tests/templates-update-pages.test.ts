// A module's dashboard page for a template bot that never had it (templates/README.md, "Updating live bots"): planned
// on the bot as the move leaves it, added only on the owner's request with bot.ts's one-line export (uiExportEdit), in
// the same release, decision and undo as the move, and never changing the bot's data or its storage. First the plan,
// pure; then real releases, with Postgres and camelRun's source API faked at its HTTP boundary.
import { test, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Agents } from "@camelai/run";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import { Drafts } from "../src/api/drafts.ts";
import type { ApiError } from "../src/api/http.ts";
import { PageRoutes } from "../src/api/page-routes.ts";
import { Versions } from "../src/app/versions.ts";
import type { DiscordRest } from "../src/discord/rest.ts";
import { OwnerNotices } from "../src/ops/owner-notices.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { builds } from "../src/runtime/build.ts";
import type { Ownership } from "../src/storage/index.ts";
import {
  assembleTemplate, BOT_TS_MAX, botTs, isTemplatePath, pagePath, PAGES_CORE, readCatalog, resolveModules, templateFiles, templateModule, TEMPLATES, templateSource,
  UI_EXPORT, UI_EXPORT_HOW, UI_EXPORT_OTHERWISE, uiExportEdit, type CatalogEntry,
} from "../src/templates/assemble.ts";
import { readChangelog, type Changelog } from "../src/templates/changelog.ts";
import { fileHash, readCopies } from "../src/templates/record.ts";
import { latestOf, readReleased, type Released } from "../src/templates/released.ts";
import { readReleasedUi } from "../src/templates/released-ui.ts";
import { PAGE_NOT_ASKED, PAGE_TAKEN_OUT, PAGES_TOO_BIG, planUpdate, TemplateUpdates, type PlanInput, type TemplateUpdatesOptions, type UpdateFile, type UpdatePlan } from "../src/templates/update.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { IDS, TemplateRig, type Run } from "./template-harness.ts";
import { templateForms, UPDATE_WAITS } from "../src/templates/fit.ts";
import { formsModule, PAGEDEMO, PAGEDEMO_PAGE, release19Core } from "./templates-pages-rig.ts";
import { currentRelease } from "../scripts/templates-released.ts";

const CATALOG = readCatalog();
const LATEST: Record<string, string> = Object.assign(templateFiles("core"), ...CATALOG.filter(entry => entry.kind === "module").map(entry => templateFiles(entry.id)));
const RELEASED = readReleased();
const CHANGELOG = readChangelog();
const TO = Math.max(...Object.keys(RELEASED.versions).map(Number));
const HANDLERS = Object.fromEntries(Object.entries(readReleasedUi()).map(([id, ui]) => [id, { data: Object.keys(ui.data).length, methods: Object.keys(ui.methods).length }]));
const PAGE = pagePath("moderation");
const MODERATION_PAGE = LATEST[PAGE]!;
const PANEL = "lib/core/panel.ts";
const VERSION_TS = "lib/core/version.ts";
const order = (ids: string[], catalog: readonly CatalogEntry[] = CATALOG) => resolveModules(ids, catalog).modules.map(entry => entry.id);

/** A bot of these modules made from today's templates that never had their pages: bot.ts as generated, without `ui`. */
async function without(ids: string[], storage: "server" | "bot" = "server") {
  const { files, modules } = await assembleTemplate(ids);
  for (const id of modules) delete files[pagePath(id)];
  files["bot.ts"] = botTs(modules, false, storage);
  return { files, modules };
}
/** The plan from today's templates: automatic unless `pages` (the owner's request). */
const plan = (sources: Record<string, string>, extra: Partial<PlanInput> = {}) =>
  planUpdate({ sources, latest: LATEST, released: RELEASED, changelog: CHANGELOG, catalog: CATALOG, handlers: HANDLERS, ...extra });
const asked = (sources: Record<string, string>, extra: Partial<PlanInput> = {}) => plan(sources, { pages: true, ...extra });
/** The copies recorded for a bot made at the latest release (never bot.ts or NOTES.md). */
const recordsOf = (files: Record<string, string>) => Object.entries(files).filter(([path]) => isTemplatePath(path)).map(([path, text]) => ({ path, hash: fileHash(text), version: TO }));
const moves = (planned: UpdatePlan) => planned.files.map(file => [file.path, file.action]);
const untouched = (planned: UpdatePlan) => [planned.state, planned.files];

// ── bot.ts ──

test("uiExportEdit makes every catalog entry's generated bot.ts, in both storage forms, exactly what a new bot with a page has", () => {
  for (const entry of CATALOG) {
    for (const storage of ["server", "bot"] as const) {
      const ids = order([entry.id]);
      assert.deepEqual(uiExportEdit(botTs(ids, false, storage)), { botTs: botTs(ids, true, storage) }, `${entry.id}, ${storage}`);
      assert.deepEqual(uiExportEdit(botTs(ids, true, storage)), { has: true }, `${entry.id}, ${storage}`);
    }
  }
  const generated = botTs(["dice"], false);
  assert.deepEqual(uiExportEdit(undefined), { why: "The bot has no bot.ts.", byHand: false });
  // The anchors are whole lines: the same words in a comment move nothing, and `$` in a name is kept as it is.
  const commented = `// import type { Bot, Manifest, Tools } from "camel-bots";\n// export const tools = bot.tools satisfies Tools;\n${generated}`;
  assert.deepEqual(uiExportEdit(commented), { botTs: `${commented.split("\n").slice(0, 2).join("\n")}\n${botTs(["dice"], true)}` });
  const dollar = generated.replace("Tools }", () => "Tools, $$T }");
  assert.deepEqual(uiExportEdit(dollar), { botTs: botTs(["dice"], true).replace("Tools, Ui }", () => "Tools, $$T, Ui }") });
  // A ui of the bot's own that spreads both of bot.ui's halves has them; any other is the owner's to change.
  assert.deepEqual(uiExportEdit(`${generated}export const ui = { data: { ...bot.ui.data }, methods: { ...bot.ui.methods } };\n`), { has: true });
  for (const own of ["export const ui = { data: { ...bot.ui.data }, methods: {} };", "export { manifest as ui };", "export * from \"./lib/core/index.ts\";"]) {
    assert.deepEqual(uiExportEdit(`${generated}${own}\n`), { why: "bot.ts has a ui export of its own.", byHand: true }, own);
  }
  for (const named of ["const pages = bot.ui;", "type Ui = string;", "const ui = { data: {} };", "function ui() {}"]) {
    assert.deepEqual(uiExportEdit(`${generated}${named}\n`), { why: "bot.ts already names ui, Ui or bot.ui.", byHand: true }, named);
  }
  // An anchor in a comment is none (security review B10): the export, both spreads, the tools line and compose alike.
  const exportLine = botTs(["dice"], true).split("\n").find(line => line.startsWith("export const ui"))!;
  for (const commented of [`// ${exportLine}`, `/* ${exportLine} */`, "/* export const ui = { data: { ...bot.ui.data }, methods: { ...bot.ui.methods } }; */"]) {
    assert.deepEqual(uiExportEdit(`${generated}${commented}\n`), { botTs: `${botTs(["dice"], true)}${commented}\n` }, commented);
  }
  const tools = "export const tools = bot.tools satisfies Tools;";
  const usual = { why: "bot.ts doesn't compose its modules the usual way.", byHand: true };
  const shapes = {
    "the tools line only in a block comment": generated.replace(tools, `/*\n${tools}\n*/\nexport const tools = bot.tools as Tools;`),
    "the import only in a comment": generated.replace(/^(import type .*)$/m, "// $1"),
    "a second compose call": generated.replace("\nexport const manifest", "\nconst extra = compose([]);\nexport const manifest"),
    "the tools line with a comment after it": generated.replace(tools, `${tools} // tools`),
  };
  for (const [shape, text] of Object.entries(shapes)) assert.deepEqual(uiExportEdit(text), usual, shape);
  // Strings are kept: a // in one is no comment, and the edit goes as before.
  const url = generated.replace("\nexport const manifest", "\nconst home = \"https://example.com/*\";\nexport const manifest");
  assert.deepEqual(uiExportEdit(url), { botTs: botTs(["dice"], true).replace("\nexport const manifest", "\nconst home = \"https://example.com/*\";\nexport const manifest") });
});

test("uiExportEdit can't stall a node: a bot.ts past BOT_TS_MAX is the owner's, untested, and the line tests are linear", async () => {
  // A generated bot.ts with every catalog module, the longest there is, fits BOT_TS_MAX four times over.
  const every = order(CATALOG.filter(entry => entry.kind === "module").map(entry => entry.id));
  for (const storage of ["server", "bot"] as const) assert.ok(4 * botTs(every, true, storage).length <= BOT_TS_MAX, `${botTs(every, true, storage).length}`);
  const generated = botTs(["moderation"], false);
  // The fastest of three reads: a GC pause or a busy machine slows one, never all three.
  const timed = (text: string) => {
    let answer: ReturnType<typeof uiExportEdit> | undefined, ms = Infinity;
    for (let run = 0; run < 3; run++) { const started = performance.now(); answer = uiExportEdit(text); ms = Math.min(ms, performance.now() - started); }
    return { answer, ms };
  };
  const usual = { why: "bot.ts doesn't compose its modules the usual way.", byHand: false };
  // 256 KiB, the most a file may be (BUNDLE_LIMITS.fileBytes), padded as a slow pattern would want it.
  const big = 256 * 1024;
  const padded: Record<string, string> = {
    "blank lines": `${"\n".repeat(big)}${generated}`,
    "spaces": `${" ".repeat(big)}\n${generated}`,
    "one comment of exports": `// ${"export ".repeat(big / 7)}\n${generated}`,
  };
  for (const [shape, text] of Object.entries(padded)) {
    assert.ok(text.length > BOT_TS_MAX, shape);
    const { answer, ms } = timed(text);
    assert.deepEqual(answer, usual, shape);
    assert.ok(ms < 50, `${shape}: ${ms} ms`);
  }
  // Just under the bound the tests run, and each is linear: the shapes the old patterns took quadratic time on (blank
  // lines for /^\s*export\s*[{*]/m; one line of exports with no ; for /\bexport\b[^\n;]*\bui\b/, here real code, an
  // export whose string is full of them, so exportsUi reads it) take a few milliseconds. The bound leaves room for a busy
  // machine, under what the old patterns took on these, measured once on the pool: 319 ms on the blank lines, 39 ms on
  // the line of exports (Z-report.md).
  const room = BOT_TS_MAX - generated.length - 8;
  const exportsLine = `export const words = "${"export ".repeat(Math.floor((room - 32) / 7))}";`;
  const under: Record<string, [string, unknown, number]> = {
    "blank lines": [`${"\n".repeat(room)}${generated}`, { botTs: `${"\n".repeat(room)}${botTs(["moderation"], true)}` }, 50],
    "spaces": [`${" ".repeat(room)}\n${generated}`, { botTs: `${" ".repeat(room)}\n${botTs(["moderation"], true)}` }, 50],
    "one line of exports, in code": [`${exportsLine}\n${generated}`, { botTs: `${exportsLine}\n${botTs(["moderation"], true)}` }, 15],
  };
  for (const [shape, [text, expected, most]] of Object.entries(under)) {
    assert.ok(text.length <= BOT_TS_MAX, shape);
    const { answer, ms } = timed(text);
    assert.deepEqual(answer, expected, shape);
    assert.ok(ms < most, `${shape}: ${ms} ms`);
  }
  // Through the plan: the page is skipped with the words a changed bot.ts gets, and no line to add (it can't help).
  const { files } = await without(["moderation"]);
  const planned = asked({ ...files, "bot.ts": padded["blank lines"]! });
  assert.deepEqual(untouched(planned), ["current", []]);
  assert.deepEqual(planned.pages?.skipped, [{ path: PAGE, reason: "bot_ts", why: usual.why }]);
});

// ── Which pages ──

test("a bot that never had its module's page gets it and bot.ts's one line on request, in both storage forms, held for that request", async () => {
  for (const storage of ["server", "bot"] as const) {
    const { files, modules } = await without(["moderation"], storage);
    const before = structuredClone(files);
    const request = asked(files);
    assert.equal(request.state, "held", storage);
    assert.deepEqual(request.reasons, ["A module's dashboard page can be added. It changes bot.ts, so it needs the owner's request."]);
    assert.deepEqual(request.pending, []);
    assert.deepEqual(request.files, [
      { path: "bot.ts", action: "export", baseVersion: TO, before: files["bot.ts"], after: botTs(modules, true, storage) },
      { path: PAGE, action: "page", baseVersion: TO, after: MODERATION_PAGE },
    ]);
    assert.deepEqual(request.pages, { add: [PAGE], botTs: "added", generated: true, skipped: [] });
    assert.deepEqual(files, before, "the input is not changed");

    // An automatic plan reports the page and adds nothing: for it, this bot is current.
    const auto = plan(files);
    assert.deepEqual([auto.state, auto.files, auto.pending], ["current", [], []], storage);
    assert.deepEqual(auto.pages, request.pages);
  }
});

test("a page taken out after it was added is not added again in either mode, until the owner names it", async () => {
  const { files } = await without(["moderation"]);
  const records = [...recordsOf(files), { path: PAGE, hash: fileHash(MODERATION_PAGE), version: 20 }];
  for (const pages of [false, true]) {
    const planned = plan(files, { records, pages });
    assert.deepEqual(untouched(planned), ["current", []]);
    assert.deepEqual(planned.pages, { add: [], botTs: null, skipped: [{ path: PAGE, reason: "deleted", why: PAGE_TAKEN_OUT }] });
  }
  // A request that names another page, or none, leaves it out too.
  for (const said of [[], ["tickets"]]) assert.deepEqual(asked(files, { records, asked: said }).pages?.skipped.map(skip => skip.reason), ["deleted"], said.join());
  assert.match(PAGE_TAKEN_OUT, /adds it again only if the owner asks for it back: update_templates with its module id in pages\./);
  // The owner's yes to it by name brings it back, with bot.ts's export, as for a page it never had.
  const back = asked(files, { records, asked: ["moderation"] });
  assert.equal(back.state, "held");
  assert.deepEqual(moves(back), [["bot.ts", "export"], [PAGE, "page"]]);
  assert.deepEqual(back.pages, { add: [PAGE], botTs: "added", generated: true, skipped: [] });
});

test("a page of the bot's own at the module's page path stays as it is, and nothing is added", async () => {
  const { files } = await without(["moderation"]);
  const planned = asked({ ...files, [PAGE]: "the owner's own page" });
  assert.deepEqual(untouched(planned), ["current", []]);
  assert.deepEqual(planned.pages, { add: [], botTs: null, skipped: [] });
});

test("a bot.ts the owner changed (a module of their own) gets the same two lines and nothing else", async () => {
  const { files } = await without(["moderation"]);
  const mine = files["bot.ts"]!
    .replace('import moderation from "./lib/moderation/index.ts";', 'import moderation from "./lib/moderation/index.ts";\nimport custom from "./lib/custom/index.ts";')
    .replace("compose([moderation]", "compose([moderation, custom]");
  assert.notEqual(mine, files["bot.ts"]);
  const planned = asked({ ...files, "bot.ts": mine, "lib/custom/index.ts": "export default {};\n" });
  assert.equal(planned.state, "held");
  assert.deepEqual(moves(planned), [["bot.ts", "export"], [PAGE, "page"]]);
  assert.deepEqual([planned.pages?.botTs, planned.pages?.generated], ["added", undefined]);
  const was = mine.split("\n"), now = planned.files[0]!.after!.split("\n");
  assert.equal(now.length, was.length + 1);
  assert.deepEqual(was.filter(line => !now.includes(line)), ['import type { Bot, Manifest, Tools } from "camel-bots";']);
  assert.deepEqual(now.filter(line => !was.includes(line)), ['import type { Bot, Manifest, Tools, Ui } from "camel-bots";', UI_EXPORT]);
});

test("a bot.ts with a ui export of its own gets no page, and camel-builder gets the lines to add by hand", async () => {
  const { files } = await without(["moderation"]);
  const planned = asked({ ...files, "bot.ts": `${files["bot.ts"]}export const ui = { data: {}, methods: {} };\n` });
  assert.deepEqual(untouched(planned), ["current", []]);
  assert.deepEqual(planned.pages, { add: [], botTs: null, skipped: [{ path: PAGE, reason: "bot_ts", why: "bot.ts has a ui export of its own.", add: UI_EXPORT_HOW }] });
});

test("a bot.ts with the export already gets only the page, and a bot current otherwise is held for the request", async () => {
  const { files, modules } = await without(["moderation"]);
  for (const text of [botTs(modules, true), `${files["bot.ts"]}export const ui = { data: { ...bot.ui.data }, methods: { ...bot.ui.methods } };\n`]) {
    const planned = asked({ ...files, "bot.ts": text });
    assert.equal(planned.state, "held");
    assert.deepEqual(planned.reasons, ["A module's dashboard page can be added. It needs the owner's request."]);
    assert.deepEqual(moves(planned), [[PAGE, "page"]]);
    assert.deepEqual(planned.pages, { add: [PAGE], botTs: "has", skipped: [] });
  }
});

test("a bot.ts without the anchors, with two composes, or with CRLF line ends gets no page: the lines are added by hand", async () => {
  const { files } = await without(["moderation"]);
  const generated = files["bot.ts"]!;
  const shapes: Record<string, string> = {
    "no tools export": generated.replace("export const tools = bot.tools satisfies Tools;\n", ""),
    "no type import": generated.replace(/^import type .*\n/m, ""),
    "two composes": generated.replace(/^(const bot = compose\(.*\n)/m, "$1const bot = compose([]);\n"),
    "CRLF": generated.replace(/\n/g, "\r\n"),
  };
  for (const [shape, text] of Object.entries(shapes)) {
    assert.notEqual(text, generated, shape);
    const planned = asked({ ...files, "bot.ts": text });
    assert.deepEqual(untouched(planned), ["current", []], shape);
    assert.deepEqual(planned.pages?.skipped, [{ path: PAGE, reason: "bot_ts", why: "bot.ts doesn't compose its modules the usual way.", add: UI_EXPORT_HOW }], shape);
  }
});

test("doing what a skip's add says is never met with the same skip: the next request adds the page, CRLF and hand-typed lines included", async () => {
  const { files, modules } = await without(["moderation"]);
  const generated = files["bot.ts"]!;
  /** camel-builder's hand edit: Ui in the import if there is one, and the export line as typed, in the file's line ends. */
  const byHand = (text: string, line: string) => {
    const end = text.includes("\r\n") ? "\r\n" : "\n";
    return `${text.replace("Tools }", "Tools, Ui }")}${line}${end}`;
  };
  const shapes: Record<string, string> = {
    "no tools export": generated.replace("export const tools = bot.tools satisfies Tools;\n", ""),
    "two composes": generated.replace("\nexport const manifest", "\nconst bot = compose([]);\nexport const manifest"),
    "CRLF": generated.replace(/\n/g, "\r\n"),
    "names bot.ui": `${generated}const pages = bot.ui;\n`,
  };
  for (const [shape, text] of Object.entries(shapes)) {
    assert.notEqual(text, generated, shape);
    const first = asked({ ...files, "bot.ts": text });
    assert.deepEqual(first.pages?.skipped.map(skip => [skip.reason, skip.add]), [["bot_ts", UI_EXPORT_HOW]], shape);
    for (const line of [UI_EXPORT, `${UI_EXPORT} // for the dashboard`, "export const ui = bot.ui;", `${UI_EXPORT}   `]) {
      const next = asked({ ...files, "bot.ts": byHand(text, line) });
      assert.deepEqual([next.state, moves(next), next.pages], ["held", [[PAGE, "page"]], { add: [PAGE], botTs: "has", skipped: [] }], `${shape}: ${line}`);
    }
  }
  // The export typed another way (code review finding 4): the words name the one line to make, with no second line to
  // add beside it, and making it brings the page.
  for (const typed of ["export const ui: Ui = bot.ui;", "export const ui = bot.ui as Ui;", "export const ui = bot.ui satisfies Ui", "export const ui : Ui = bot.ui // pages"]) {
    const text = byHand(generated, typed);
    const first = asked({ ...files, "bot.ts": text });
    assert.deepEqual(first.pages?.skipped, [{ path: PAGE, reason: "bot_ts", why: UI_EXPORT_OTHERWISE }], typed);
    const made = asked({ ...files, "bot.ts": text.replace(typed, UI_EXPORT) });
    assert.deepEqual([made.pages?.add, made.pages?.botTs], [[PAGE], "has"], typed);
  }
  // A ui of its own: the add says to spread both halves into it, and then the page comes.
  const own = asked({ ...files, "bot.ts": `${generated}export const ui = { data: {}, methods: {} };\n` });
  assert.equal(own.pages?.skipped[0]?.add, UI_EXPORT_HOW);
  assert.deepEqual(asked({ ...files, "bot.ts": `${generated}export const ui = { data: { ...bot.ui.data }, methods: { ...bot.ui.methods } };\n` }).pages?.add, [PAGE]);
  // No bot.ts: nothing to put a line in, so no line is offered.
  const { "bot.ts": _bot, ...none } = files;
  assert.deepEqual(asked(none).pages?.skipped, [{ path: PAGE, reason: "bot_ts", why: "The bot has no bot.ts." }]);
  assert.equal(asked({ ...files, "bot.ts": botTs(modules, true) }).pages?.botTs, "has");
});

test("an export that would hand the bot more page handlers than a bot may have adds no page; a bot.ts exporting them already isn't counted", async () => {
  const { files, modules } = await without(["moderation"]);
  const over = { moderation: { data: 33, methods: 7 } };
  const planned = asked(files, { handlers: over });
  assert.deepEqual(untouched(planned), ["current", []]);
  assert.deepEqual(planned.pages?.skipped, [{ path: PAGE, reason: "budget", why: "The bot's modules have 33 page data and 7 page methods: a bot has 32 of each at most." }]);
  assert.deepEqual(asked(files, { handlers: { moderation: { data: 32, methods: 32 } } }).pages?.add, [PAGE], "32 of each fits");
  assert.deepEqual(asked({ ...files, "bot.ts": botTs(modules, true) }, { handlers: over }).pages?.add, [PAGE]);
});

/** Today's templates and pagedemo (tests/templates-pages-rig.ts) released after them: two modules with a page. */
function twoPaged(): Partial<PlanInput> & { catalog: CatalogEntry[] } {
  const demo = { "lib/pagedemo/index.ts": PAGEDEMO, "ui/pagedemo.tsx": PAGEDEMO_PAGE };
  const latest = { ...LATEST, ...demo };
  const released: Released = { versions: { ...RELEASED.versions, [TO + 1]: Object.fromEntries(Object.entries(latest).map(([path, text]) => [path, fileHash(text)])) } };
  const changelog: Changelog = { ...CHANGELOG, entries: [...CHANGELOG.entries, { version: TO + 1, kind: "normal", data: false, files: Object.keys(demo), summary: "The page demo." }] };
  const entry: CatalogEntry = { id: "pagedemo", title: "Page demo", summary: "Notes staff keep, on a page.", needs: [], kind: "module", order: 90 };
  return { latest, released, changelog, catalog: [...CATALOG, entry] };
}

test("two modules with pages get both pages and one bot.ts edit; past a bot's ten pages, the rest are not added", async () => {
  const fixture = twoPaged();
  const ids = order(["moderation", "pagedemo"], fixture.catalog);
  assert.deepEqual(ids, ["moderation", "pagedemo"]);
  const { files } = await without(["moderation"]);
  const bot = { ...files, "lib/pagedemo/index.ts": PAGEDEMO, "bot.ts": botTs(ids, false) };
  const planned = asked(bot, fixture);
  assert.equal(planned.state, "held");
  assert.deepEqual(moves(planned), [["bot.ts", "export"], [PAGE, "page"], ["ui/pagedemo.tsx", "page"]]);
  assert.equal(planned.files[0]!.after, botTs(ids, true));
  assert.deepEqual(planned.pages, { add: [PAGE, "ui/pagedemo.tsx"], botTs: "added", generated: true, skipped: [] });

  // Nine pages of its own leave room for one, the first in compose order.
  const own = Object.fromEntries(Array.from({ length: 9 }, (_, n) => [`ui/own${n + 1}.tsx`, "a page"]));
  const crowded = asked({ ...bot, ...own }, fixture);
  assert.deepEqual(moves(crowded), [["bot.ts", "export"], [PAGE, "page"]]);
  assert.deepEqual(crowded.pages?.skipped, [{ path: "ui/pagedemo.tsx", reason: "page_cap", why: "The bot would have 11 pages: a bot has 10 at most." }]);
  const full = asked({ ...bot, ...own, "ui/own10.tsx": "a page" }, fixture);
  assert.deepEqual([...untouched(full), full.pages?.add, full.pages?.botTs, full.pages?.skipped.length], ["current", [], [], null, 2]);
});

test("a request adds only the pages the owner was shown and said yes to: one a newer release brings is not added, and the plan says so", async () => {
  // template_updates showed moderation's page; by the click a release has brought pagedemo's too.
  const fixture = twoPaged();
  const ids = order(["moderation", "pagedemo"], fixture.catalog);
  const { files } = await without(["moderation"]);
  const bot = { ...files, "lib/pagedemo/index.ts": PAGEDEMO, "bot.ts": botTs(ids, false) };
  const shown = asked(bot, { ...fixture, asked: ["moderation"] });
  assert.equal(shown.state, "held");
  assert.deepEqual(moves(shown), [["bot.ts", "export"], [PAGE, "page"]]);
  assert.deepEqual(shown.pages, { add: [PAGE], botTs: "added", generated: true, skipped: [{ path: "ui/pagedemo.tsx", reason: "not_asked", why: PAGE_NOT_ASKED }] });
  // A module id the plan doesn't offer (no page, or not installed) adds nothing and costs nothing.
  assert.deepEqual(moves(asked(bot, { ...fixture, asked: ["moderation", "tickets", "ui/pagedemo.tsx"] })), moves(shown));
  // Both said yes to: both, as with no list.
  assert.deepEqual(moves(asked(bot, { ...fixture, asked: ["pagedemo", "moderation"] })), moves(asked(bot, fixture)));
});

test("a module whose code is the owner's gets no page, and the words name the file", async () => {
  const { files } = await without(["moderation"]);
  const path = "lib/moderation/index.ts";
  const records = recordsOf(files);
  const changed = asked({ ...files, [path]: `${files[path]}// mine\n` }, { records });
  assert.deepEqual(untouched(changed), ["current", []], "an edit no fix has touched is the owner's alone, and blocks nothing");
  assert.deepEqual(changed.pages?.skipped, [{ path: PAGE, reason: "own_code", why: `${path} is this bot's own version, so the moderation dashboard page isn't added: the page is made for the template's code.` }]);
  const added = asked({ ...files, "lib/moderation/mine.ts": "export const mine = 1;\n" }, { records });
  assert.deepEqual(added.pages?.skipped.map(skip => [skip.reason, skip.why.split(" ")[0]]), [["own_code", "lib/moderation/mine.ts"]]);
  // Its notes and data are no code: they change nothing.
  assert.deepEqual(asked({ ...files, "lib/moderation/README.md": "mine" }, { records }).pages?.add, [PAGE]);
});

test("an owner's own lib/core is their code too: every page call is checked in compose.ts, so the page waits, and the words name the file", async () => {
  const { files } = await without(["moderation"]);
  const records = recordsOf(files);
  const compose = "lib/core/compose.ts";
  // An edit no fix has changed since its base: the move keeps it and blocks nothing, and the page isn't added on it.
  const looser = asked({ ...files, [compose]: `${files[compose]}// mine: a looser gate\n` }, { records });
  assert.deepEqual(untouched(looser), ["current", []]);
  assert.deepEqual(looser.pages?.skipped, [{ path: PAGE, reason: "own_code", why: `${compose} is this bot's own version, so the moderation dashboard page isn't added: the page is made for the template's code.` }]);
  // A code file the owner added to lib/core counts too; its README doesn't.
  assert.deepEqual(asked({ ...files, "lib/core/mine.ts": "export const mine = 1;\n" }, { records }).pages?.skipped.map(skip => [skip.reason, skip.why.split(" ")[0]]), [["own_code", "lib/core/mine.ts"]]);
  assert.deepEqual(asked({ ...files, "lib/core/README.md": "mine" }, { records }).pages?.add, [PAGE]);
});

test("a bot whose lib/core is still older than PAGES_CORE after the move (a 5 between pages and core 6) gets no page", async () => {
  const { files } = await without(["moderation"]);
  const five = `export const CORE_VERSION = ${PAGES_CORE - 1};\n`;
  // The owner's own version.ts (no fix since its base changed it): it stays, so the page waits.
  const planned = asked({ ...files, [VERSION_TS]: five }, { records: recordsOf(files) });
  assert.deepEqual(untouched(planned), ["current", []]);
  assert.deepEqual(planned.pages?.skipped, [{ path: PAGE, reason: "core", why: `The bot's lib/core is version ${PAGES_CORE - 1}, older than pages need (version ${PAGES_CORE}).` }]);
  // The copy it was given at release 23, before core 6: the request moves lib/core first, and the page comes with it.
  const given = recordsOf(files).map(record => record.path === VERSION_TS ? { path: VERSION_TS, hash: fileHash(five), version: 23 } : record);
  const moved = asked({ ...files, [VERSION_TS]: five }, { records: given });
  assert.equal(moved.state, "held");
  assert.deepEqual(moves(moved), [["bot.ts", "export"], [VERSION_TS, "update"], [PAGE, "page"]]);
  assert.deepEqual(moved.pages, { add: [PAGE], botTs: "added", generated: true, skipped: [] });
  assert.deepEqual(moves(plan({ ...files, [VERSION_TS]: five }, { records: given })), [[VERSION_TS, "update"]], "automatic: the code alone");
});

test("a bot from before pages gets lib/core and the page in one request; an automatic plan moves the code alone", async () => {
  const { files } = await without(["moderation"]);
  const old = { ...files, [VERSION_TS]: release19Core()[VERSION_TS]! };
  const request = asked(old);
  assert.equal(request.state, "held");
  assert.ok(request.pending.length > 0);
  assert.deepEqual(moves(request), [["bot.ts", "export"], [VERSION_TS, "update"], [PAGE, "page"]]);
  const auto = plan(old);
  assert.deepEqual(moves(auto), [[VERSION_TS, "update"]]);
  assert.deepEqual(auto.pages?.add, [PAGE], "and it says what a request would add");
});

test("the owner's no to the pages is never no to the fixes: pages [] moves the code alone, held or not, and says why", async () => {
  const { files } = await without(["moderation"]);
  const old = { ...files, [VERSION_TS]: release19Core()[VERSION_TS]! };
  const all = asked(old);
  const none = asked(old, { asked: [] });
  assert.deepEqual(moves(none), [[VERSION_TS, "update"]], "no page and no bot.ts line");
  assert.deepEqual([none.state, none.pending], [all.state, all.pending], "the same fixes, in the same order and state");
  assert.deepEqual(none.pages, { add: [], botTs: null, skipped: [{ path: PAGE, reason: "not_asked", why: PAGE_NOT_ASKED }] });
  // A bot current but for its page: no page asked for is nothing to do.
  const current = asked(files, { asked: [] });
  assert.deepEqual(untouched(current), ["current", []]);
  // The page by its module id adds it as before.
  assert.deepEqual(moves(asked(old, { asked: ["moderation"] })), moves(all));
});

test("a plan blocked by an edit, or with a data fix pending, has no pages", async () => {
  const { files } = await without(["moderation"]);
  const old = { ...files, [VERSION_TS]: release19Core()[VERSION_TS]! };
  const blocked = asked({ ...old, [VERSION_TS]: "// the owner's\nexport const CORE_VERSION = 3;\n" });
  assert.equal(blocked.state, "blocked");
  assert.equal("pages" in blocked, false);
  assert.ok(!blocked.files.some(file => file.action === "page" || file.action === "export"));
  // The newest fix to lib/core's version, made a data fix: it is pending for a bot on release 19's lib/core.
  const fix = Math.max(...CHANGELOG.entries.filter(entry => entry.files.includes(VERSION_TS)).map(entry => entry.version));
  assert.ok(fix > 19);
  const data = { ...CHANGELOG, entries: CHANGELOG.entries.map(entry => entry.version === fix ? { ...entry, data: true } : entry) };
  const held = asked(old, { changelog: data });
  assert.equal(held.state, "manual_data");
  assert.equal("pages" in held, false);
  assert.ok(!held.files.some(file => file.action === "page" || file.action === "export"));
});

test("a bot with settings fields keeps the Settings page it has without a page of its own: no module page takes its place", async () => {
  const { files } = await without(["moderation"]);
  const planned = asked(files, { ownSettings: true });
  assert.deepEqual(untouched(planned), ["current", []]);
  assert.deepEqual(planned.pages?.skipped, [{ path: PAGE, reason: "settings", why: "The bot's Settings page on the web would go: a bot has it only while it has no page of its own." }]);
  assert.deepEqual(asked({ ...files, "ui/shop.tsx": "a page" }, { ownSettings: true }).pages?.add, [PAGE], "a page of its own took that place already");
});

// ── Real releases ──

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const pool = new LocalWorkerdExec();
after(async () => { pool.close(); await builds.close(); });
const options = { skip, timeout: 240_000 };
const OWNER = "pages-update-owner";
const BOT = "pages-update-bot";
/** The real changelog with every fix a safety fix: an automatic update applies them. */
const SAFETY: Changelog = { ...CHANGELOG, entries: CHANGELOG.entries.map(entry => ({ ...entry, kind: "safety" as const })) };

type Config = Pick<TemplateUpdatesOptions, "dir" | "changelog" | "released">;
async function rig(t: TestContext, files: Record<string, string>, config: Config = {}) {
  const { pool: makePool } = await testDatabase();
  const db = makePool();
  const camel = await fakeCamelRun();
  t.after(async () => { await camel.close(); });
  const drafts = new Drafts(db, bot => `bot-${bot}`, camel.v2DraftsConfig);
  const versions = new Versions(db);
  const bots = new Bots({
    db, drafts, versions, pool, admin: {} as BotsDeps["admin"], dispatcher: {} as BotsDeps["dispatcher"], rest: {} as BotsDeps["rest"],
    release: async (bot, version, base) => { await versions.release(bot, version, db, base); },
  });
  await db.query("insert into users (id, name) values ($1, 'Owner')", [OWNER]);
  const makeService = (extra: Config = {}) => new TemplateUpdates({ db, bots, drafts, versions, env: { TEMPLATE_AUTO_UPDATES: "on" }, ...config, ...extra });
  async function save(bot: string, files: Record<string, string>) {
    const existing = await drafts.read(bot).catch(() => null);
    for (const path of Object.keys(existing?.files ?? {})) {
      if (!Object.hasOwn(files, path)) await drafts.removeFile(bot, path);
    }
    const { commit } = await drafts.write(bot, Object.entries(files).map(([path, content]) => ({ path, content })));
    await bots.saveDraft(bot, files, { id: commit!, seq: 0 });
  }
  await db.query("insert into discord_bots (bot, name) values ($1, $1)", [BOT]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [BOT, OWNER]);
  await save(BOT, files);
  await bots.release(BOT, undefined, OWNER);
  const live = async () => (await versions.releasedMetadata(BOT))!.version;
  const liveFiles = async () => (await drafts.version(BOT, await live()))!;
  const manifest = async (version?: number) => (await versions.get(BOT, version ?? await live()))!.manifest;
  const rows = async () => (await db.query("select * from template_updates where bot = $1 order by id", [BOT])).rows;
  const count = async () => Number((await db.query("select count(*) from bot_versions where bot = $1", [BOT])).rows[0].count);
  const copies = async () => Object.fromEntries((await readCopies(db, BOT)).map(copy => [copy.path, [copy.hash, copy.version]]));
  return { db, drafts, versions, bots, service: makeService(), makeService, save, live, liveFiles, manifest, rows, count, copies };
}
/** The owner's request for its fixes and moderation's page, named as update_templates names it. */
const request = (w: { service: TemplateUpdates }) => w.service.apply(BOT, { mode: "request", user: OWNER, pages: ["moderation"] });

/** A templates folder of the real tree with these bot files changed (a page by its bot path), as release 2 after it. */
function synthetic(changes: Record<string, string>, kind: "safety" | "normal" = "safety", data = false): Config {
  const dir = tempDir();
  cpSync(TEMPLATES, dir, { recursive: true });
  const before = latestOf(readReleased());
  const target = { ...before };
  for (const [path, content] of Object.entries(changes)) {
    const at = join(dir, templateSource(path));
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, content);
    target[path] = fileHash(content);
  }
  return { dir, changelog: { baseline: 1, entries: [{ version: 2, kind, data, files: Object.keys(changes), summary: "Update these template files." }] }, released: { versions: { 1: before, 2: target } } };
}

for (const storage of ["bot", "server"] as const) test(`a request adds the page and bot.ts's one line to a bot with ${storage} storage, and nothing else about it changes`, options, async t => {
  const { files, modules } = await without(["moderation"], storage);
  const w = await rig(t, files);
  const was = await w.manifest();
  assert.equal("ui" in was, false);
  assert.equal(was.storage, storage === "server" ? "server" : undefined);

  // What the owner is shown: the page handlers the bot gains, by name alone.
  const preview = await w.service.preview(BOT);
  assert.equal(preview.state, "held");
  const ui = preview.manifestChanges?.added.ui as { data: string[]; methods: string[] };
  const named = (names: string[]) => names.map(name => `moderation_${name}`).sort();
  assert.deepEqual({ data: [...ui.data].sort(), methods: [...ui.methods].sort() },
    { data: named(Object.keys(readReleasedUi().moderation!.data)), methods: named(Object.keys(readReleasedUi().moderation!.methods)) });
  assert.deepEqual(preview.files.map(file => [file.path, file.action]), [["bot.ts", "export"], [PAGE, "page"]]);

  const result = await request(w);
  assert.equal(result.status, "applied", result.reason);
  assert.equal(await w.live(), 2);
  const live = await w.liveFiles();
  assert.deepEqual(live, { ...files, "bot.ts": botTs(modules, true, storage), [PAGE]: MODERATION_PAGE });
  const now = await w.manifest();
  const { ui: handlers, ...rest } = now;
  assert.ok(handlers && Object.keys(handlers.data).length > 0);
  assert.deepEqual(rest, was, "the manifest only gains ui: storage, commands and the rest are as they were");
  assert.deepEqual((await w.versions.get(BOT, 2))!.pages?.map(page => page.id), ["moderation"]);
  // The page is recorded as copied at the release it came from; bot.ts never is.
  const copies = await w.copies();
  assert.deepEqual(copies[PAGE], [fileHash(MODERATION_PAGE), TO]);
  assert.equal("bot.ts" in copies, false);
  // One decision, the owner's, and the draft is what runs.
  assert.deepEqual((await w.rows()).map(row => [row.mode, row.status, row.files, row.fixes]), [["request", "applied", ["bot.ts", PAGE], []]]);
  assert.deepEqual((await w.drafts.read(BOT)).files, live);
  assert.deepEqual((await w.drafts.saved(BOT)).files, live);
  // Nothing more to add.
  const again = await w.service.plan(BOT, "request");
  assert.deepEqual([again.state, again.pages?.add, again.pages?.skipped], ["current", [], []]);
});

test("a sweep applies a safety fix without the page and leaves bot.ts byte for byte", options, async t => {
  const { files } = await without(["moderation"]);
  const fixed = `${files[PANEL]}\n// A safety fix.\n`;
  const w = await rig(t, files, synthetic({ [PANEL]: fixed }));
  const [result] = await w.service.sweep();
  assert.equal(result?.status, "applied", result?.reason);
  assert.deepEqual(await w.liveFiles(), { ...files, [PANEL]: fixed });
  assert.deepEqual(result!.row!.files, [PANEL]);
  assert.deepEqual(result!.plan.pages?.add, [PAGE], "reported for a request, never added by a sweep");
  assert.equal("ui" in await w.manifest(), false);
});

test("a request with pages [] applies the safety fix alone: bot.ts byte for byte, no page and no record of one", options, async t => {
  const { files } = await without(["moderation"]);
  const fixed = `${files[PANEL]}\n// A safety fix.\n`;
  const w = await rig(t, files, synthetic({ [PANEL]: fixed }));
  const result = await w.service.apply(BOT, { mode: "request", user: OWNER, pages: [] });
  assert.equal(result.status, "applied", result.reason);
  assert.deepEqual(await w.liveFiles(), { ...files, [PANEL]: fixed });
  assert.deepEqual(result.row!.files, [PANEL]);
  assert.equal(PAGE in await w.copies(), false);
  assert.equal("ui" in await w.manifest(), false);
  assert.deepEqual(result.plan.pages?.skipped.map(skip => [skip.path, skip.reason]), [[PAGE, "not_asked"]]);
  // The page waits for the next request, which offers it again.
  assert.deepEqual((await w.service.plan(BOT, "request")).pages?.add, [PAGE]);
});

test("undo takes the page and the line out and the page is offered again; a page deleted after it was added is not", options, async t => {
  const { files } = await without(["moderation"]);
  const w = await rig(t, files);
  assert.equal((await request(w)).status, "applied");
  const undone = await w.service.undo(BOT, OWNER);
  assert.equal(undone.restoredVersion, 1);
  assert.deepEqual(await w.liveFiles(), files);
  assert.equal(PAGE in await w.copies(), false, "its record goes, so it counts as never had");
  const offered = await w.service.plan(BOT, "request");
  assert.deepEqual([offered.state, offered.pages?.add], ["held", [PAGE]]);

  assert.equal((await request(w)).status, "applied");
  const { [PAGE]: _page, ...deleted } = await w.liveFiles();
  await w.save(BOT, deleted);
  await w.bots.release(BOT, undefined, OWNER);
  const kept = await w.service.plan(BOT, "request");
  assert.deepEqual([kept.state, kept.files], ["current", []]);
  assert.deepEqual(kept.pages?.skipped.map(skip => [skip.path, skip.reason]), [[PAGE, "deleted"]]);
});

test("a rollback to before the page was added takes its record, so it is offered again; a rollback to after the owner took it out keeps it out", options, async t => {
  const { files } = await without(["moderation"]);
  const w = await rig(t, files);
  assert.equal((await request(w)).status, "applied");
  // The owner publishes since, so undo refuses: they roll back from the versions list to the bot from before.
  const edited = (text: string, note: string) => `${text}// ${note}\n`;
  await w.save(BOT, { ...await w.liveFiles(), "bot.ts": edited((await w.liveFiles())["bot.ts"]!, "since") });
  await w.bots.release(BOT, undefined, OWNER);
  await assert.rejects(w.service.undo(BOT, OWNER), { code: "published_since" });
  await w.bots.rollback(BOT, 1, OWNER);
  assert.deepEqual(await w.liveFiles(), files);
  assert.equal(PAGE in await w.copies(), false, "nobody deleted it: the rollback took the update's page out");
  const offered = await w.service.plan(BOT, "request");
  assert.deepEqual([offered.state, offered.pages?.add, offered.pages?.skipped], ["held", [PAGE], []]);

  // Added again; the owner takes it out and publishes once more; a rollback to the version without it keeps it out.
  assert.equal((await request(w)).status, "applied");
  const { [PAGE]: _page, ...taken } = await w.liveFiles();
  await w.save(BOT, taken);
  await w.bots.release(BOT, undefined, OWNER);
  const takenOut = await w.live();
  await w.save(BOT, { ...taken, "bot.ts": edited(taken["bot.ts"]!, "later") });
  await w.bots.release(BOT, undefined, OWNER);
  await w.bots.rollback(BOT, takenOut, OWNER);
  assert.ok(PAGE in await w.copies());
  const kept = await w.service.plan(BOT, "request");
  assert.deepEqual([kept.state, kept.pages?.add, kept.pages?.skipped], ["current", [], [{ path: PAGE, reason: "deleted", why: PAGE_TAKEN_OUT }]]);
  // Until the owner asks for it back by name.
  const back = await w.service.apply(BOT, { mode: "request", user: OWNER, pages: ["moderation"] });
  assert.equal(back.status, "applied", back.reason);
  assert.equal((await w.liveFiles())[PAGE], MODERATION_PAGE);
  assert.deepEqual((await w.copies())[PAGE], [fileHash(MODERATION_PAGE), TO]);
});

/**
 * The web's page routes over the bot's live release (its manifest and compiled pages, as Versions.releasedPage reads
 * them), for its owner, with the bot's code stubbed: `runs` is each method that got past the routes' checks.
 */
function liveRoutes(w: Awaited<ReturnType<typeof rig>>) {
  const guild = { id: IDS.guildA, name: "Server" };
  const runs: string[] = [];
  const bots = {
    setPageAuthorizer() {}, worked: async () => ({}),
    pageBuild: async () => ({ ...(await w.versions.releasedPage(BOT))!, config: {}, guild }),
    runPage: async (_bot: string, _user: string, _build: unknown, event: { name: string }) => { runs.push(event.name); return { ok: true, result: null }; },
  };
  const access = { memberGuilds: async () => [{ id: guild.id }], pageRights: async () => ({ rights: "owner", guild, version: await w.live() }) };
  const routes = new PageRoutes(bots as never, access as never);
  const session = { id: "pages-update-session", user: { id: OWNER, name: "Owner", avatarUrl: null } };
  let n = 0;
  const call = async (method: string, args: Record<string, unknown>) => {
    try { return await routes.call(session, BOT, { guild: guild.id, preview: false, version: await w.live(), id: `pages-update-${++n}`, method, args }); }
    catch (error) { return { refused: [(error as ApiError).status, (error as ApiError).code] }; }
  };
  /** One read, as the page's web fetches it: "ok", or the refusal's status and code. */
  const read = async (name: string, args: Record<string, unknown> = {}) => {
    const [answer] = await routes.data(session, BOT, { guild: guild.id, preview: false, version: await w.live(), fetches: [{ name, args }] });
    if (!answer) throw new Error(`no answer for ${name}`);
    return answer.ok ? "ok" : { refused: [answer.error.status, answer.error.code] };
  };
  return { runs, call, read };
}

// #837: a method no page of the bot offers is refused as a missing one, and #846 does the same for a read no page
// fetches. So a module's handlers are reachable from the web only while its page is there: the page this update adds
// is what opens them, and taking it away closes them, its reads as well as its actions.
test("the page an update adds is what makes its module's methods and reads reachable from the web, and only while it is there", options, async t => {
  const { files } = await without(["moderation"]);
  const w = await rig(t, files);
  const { runs, call, read } = liveRoutes(w);
  const missing = { refused: [403, "page_forbidden"] };
  const named = (names: string[]) => names.map(name => `moderation_${name}`).sort();
  const methods = named(Object.keys(readReleasedUi().moderation!.methods));
  const reads = named(Object.keys(readReleasedUi().moderation!.data));
  // Before: no export, so no method and no read at all.
  assert.equal("ui" in await w.manifest(), false);
  for (const method of methods) assert.deepEqual(await call(method, { case: 1 }), missing, method);
  for (const name of reads) assert.deepEqual(await read(name), missing, name);

  assert.equal((await request(w)).status, "applied");
  // The export hands over the module's methods, and the page offers every one of them.
  assert.deepEqual(Object.keys((await w.manifest()).ui!.methods).sort(), methods);
  assert.deepEqual([...new Set((await w.versions.releasedPage(BOT))!.pages!.flatMap(page => page.methods))].sort(), methods);
  // And its reads: the page fetches every one, and they answer.
  assert.deepEqual(Object.keys((await w.manifest()).ui!.data).sort(), reads);
  assert.deepEqual([...new Set((await w.versions.releasedPage(BOT))!.pages!.flatMap(page => page.data.map(fetch => fetch.name)))].sort(), reads);
  assert.deepEqual(await call("moderation_undo", { case: 1 }), { ok: true, result: null });
  assert.equal(await read("moderation_overview"), "ok");
  assert.deepEqual(runs, ["moderation_undo", "moderation_overview"]);

  // The owner deletes the page and keeps the export: the methods are in the manifest still, and missing again.
  const { [PAGE]: _page, ...deleted } = await w.liveFiles();
  await w.save(BOT, deleted);
  await w.bots.release(BOT, undefined, OWNER);
  assert.ok((await w.manifest()).ui!.methods.moderation_undo);
  assert.ok((await w.manifest()).ui!.data.moderation_overview);
  for (const method of methods) assert.deepEqual(await call(method, { case: 1 }), missing, method);
  for (const name of reads) assert.deepEqual(await read(name), missing, name);
  assert.deepEqual(runs, ["moderation_undo", "moderation_overview"]);
  // And no update gives the page back, unless the owner names it (update_templates' pages).
  assert.deepEqual((await w.service.plan(BOT, "request")).pages?.add, []);
});

test("a bot from before pages: a request moves lib/core and adds the page; an automatic update moves the code alone", options, async t => {
  const { files } = await without(["moderation"]);
  const old = { ...files, [VERSION_TS]: release19Core()[VERSION_TS]! };
  const owner = await rig(t, old);
  assert.equal((await request(owner)).status, "applied");
  assert.deepEqual(await owner.liveFiles(), { ...(await assembleTemplate(["moderation"])).files, "bot.ts": botTs(["moderation"], true) });

  const auto = await rig(t, old, { changelog: SAFETY });
  const [swept] = await auto.service.sweep();
  assert.equal(swept?.status, "applied", swept?.reason);
  assert.deepEqual(await auto.liveFiles(), files);
  assert.equal((await request(auto)).status, "applied", "then the owner's request adds the page");
  assert.equal((await auto.liveFiles())[PAGE], MODERATION_PAGE);
});

/** A page the check refuses: it uses a part the page kit doesn't have. */
const BROKEN_PAGE = 'import { Page } from "@camel/ui";\n\nexport default (\n  <Page title="Moderation"><Nothing /></Page>\n);\n';

test("a page the check refuses is left out: the fixes go alone, bot.ts stays as it was, and a page-only update fails", options, async t => {
  const { files } = await without(["moderation"]);
  const fixed = `${files[PANEL]}\n// A safety fix.\n`;
  const w = await rig(t, files, synthetic({ [PANEL]: fixed, [PAGE]: BROKEN_PAGE }));
  const result = await request(w);
  assert.equal(result.status, "applied", result.reason);
  assert.deepEqual(await w.liveFiles(), { ...files, [PANEL]: fixed });
  assert.deepEqual(result.pagesDropped?.pages, [PAGE]);
  assert.match(result.pagesDropped!.problem, /^ui\/moderation\.tsx/);
  const [row] = await w.rows();
  assert.deepEqual(row.files, [PANEL]);
  assert.deepEqual(row.detail.pagesDropped, result.pagesDropped);
  assert.equal(PAGE in await w.copies(), false);
  assert.deepEqual(result.plan.pages?.add, []);
  // The words don't blame the page for what may have been the fixes' own problem (security review B7).
  assert.deepEqual(result.plan.pages?.skipped.map(skip => [skip.path, skip.reason, skip.why]), [[PAGE, "check", `The update didn't pass the check with the page, so the fixes went without it: ${result.pagesDropped!.problem}`]]);

  const alone = await rig(t, files, synthetic({ [PAGE]: BROKEN_PAGE }));
  const versions = await alone.count();
  const failed = await request(alone);
  assert.deepEqual([failed.status, failed.reasonCode], ["failed", "check_failed"]);
  assert.match(failed.reason, /^The update with the page didn't pass the check: ui\/moderation\.tsx/);
  assert.equal(await alone.live(), 1);
  assert.equal(await alone.count(), versions);
  assert.deepEqual(await alone.liveFiles(), files);
});

/** fit() as if the pages were what takes the bot past a limit (a page isn't code, fit.ts: it never is by itself). */
const pagesTooBig = (sized: string[][]) => async (plan: UpdatePlan, _sources: unknown, moves: readonly UpdateFile[] = plan.files) => {
  sized.push(moves.map(file => file.path));
  return moves.some(file => file.action === "page" || file.action === "export") ? "size" as const : null;
};

test("pages that would take the bot past a limit while its fixes alone fit: the fixes go without them, and nothing is held", options, async t => {
  const { files } = await without(["moderation"]);
  const fixed = `${files[PANEL]}\n// A safety fix.\n`;
  const w = await rig(t, files, synthetic({ [PANEL]: fixed }));
  const sized: string[][] = [];
  t.mock.method(w.service, "fit", pagesTooBig(sized));
  // What the owner is shown: the fix alone, the page left out in words, and nothing too big.
  const preview = await w.service.preview(BOT);
  assert.equal(preview.tooBig, undefined);
  assert.deepEqual(preview.files.map(file => [file.path, file.action]), [[PANEL, "update"]]);
  assert.deepEqual(preview.pages?.skipped, [{ path: PAGE, reason: "too_big", why: PAGES_TOO_BIG.size }]);
  assert.deepEqual(sized, [["bot.ts", PANEL, PAGE], [PANEL]], "sized with the page, then as the fixes alone (pages: [])");
  const result = await w.service.apply(BOT, { mode: "request", user: OWNER, pages: ["moderation"] });
  assert.equal(result.status, "applied", result.reason);
  assert.deepEqual(await w.liveFiles(), { ...files, [PANEL]: fixed }, "bot.ts byte for byte, and no page");
  const [row] = await w.rows();
  assert.deepEqual([row.mode, row.status, row.files, row.detail.pagesTooBig], ["request", "applied", [PANEL], { pages: [PAGE], limit: "size" }]);
  assert.deepEqual(result.plan.pages?.skipped.map(skip => [skip.path, skip.reason, skip.why]), [[PAGE, "too_big", PAGES_TOO_BIG.size]]);

  // A request that is its page alone: nothing to do, in words, and nothing held or recorded.
  const alone = await rig(t, files);
  t.mock.method(alone.service, "fit", pagesTooBig([]));
  const only = await alone.service.apply(BOT, { mode: "request", user: OWNER, pages: ["moderation"] });
  assert.deepEqual([only.status, only.reasonCode, only.reason], ["nothing", "pages_too_big", PAGES_TOO_BIG.size]);
  assert.deepEqual(await alone.rows(), []);
  assert.equal(await alone.live(), 1);
});

test("when the fixes alone won't fit either, the update waits whole, held as too big, its safety fix pending and told", options, async t => {
  // #847's 26th form, counted on the test's own modules (as #849 does), whatever the catalog's weigh: moderation, with
  // its page, and a test-only forms module that brings the bot to 25 forms, the most a bot may have; release 2 is a
  // safety fix giving it one more. A page adds no form, so with the page or without, the bot would be past 25.
  const own = (await templateForms(["moderation"]))!.total;
  const dir = tempDir();
  cpSync(TEMPLATES, dir, { recursive: true });
  const forms = (count: number) => writeFileSync(join(dir, "lib", "plain", "index.ts"), formsModule("plain", count));
  mkdirSync(join(dir, "lib", "plain"));
  forms(25 - own);
  writeFileSync(join(dir, "catalog", "plain.json"), `${JSON.stringify({ id: "plain", title: "Plain", summary: "Test-only forms.", needs: [], kind: "module", order: 90, offered: false })}\n`);
  const one = currentRelease(dir);
  forms(26 - own);
  const changelog: Changelog = { baseline: 1, entries: [{ version: 2, kind: "safety", data: false, files: ["lib/plain/index.ts"], summary: "Plain gets one more form." }] };
  const ids = order(["moderation", "plain"], readCatalog(dir));
  const { files: base } = await without(["moderation"]);
  const files = { ...base, "lib/plain/index.ts": formsModule("plain", 25 - own), "bot.ts": botTs(ids, false) };
  const w = await rig(t, files, { dir, changelog, released: { versions: { 1: one, 2: currentRelease(dir) } } });
  assert.equal(Object.keys((await w.manifest()).modals ?? {}).length, 25);
  const paged = (await w.service.plan(BOT, "request")).pages?.add ?? [];
  assert.ok(paged.includes(PAGE), JSON.stringify(paged));
  // The sweep holds it, as #847 does: an automatic row with its safety fix, which owner-notices tells.
  const [swept] = await w.service.sweep();
  assert.deepEqual([swept!.status, swept!.reasonCode], ["held", "too_big"]);
  // The owner's request with its pages: too big as its fixes alone too, so held whole, and nothing moved.
  const preview = await w.service.preview(BOT);
  assert.equal(preview.tooBig, "forms");
  const held = await w.service.apply(BOT, { mode: "request", user: OWNER, pages: paged.map(path => templateModule(path)!) });
  assert.deepEqual([held.status, held.reasonCode, held.reason], ["held", "too_big", UPDATE_WAITS.forms]);
  assert.equal(await w.live(), 1);
  assert.deepEqual(await w.liveFiles(), files);
  const rows = await w.rows();
  assert.deepEqual(rows.map(row => [row.mode, row.status, row.detail.reasonCode, row.detail.limit, row.fixes]), [["auto", "held", "too_big", "forms", [2]], ["request", "held", "too_big", "forms", [2]]]);
  assert.equal(rows[0].notified_at, null, "the automatic row waits for owner-notices to tell of its safety fix");
  assert.deepEqual((await w.service.plan(BOT)).pending.map(fix => fix.version), [2], "the safety fix stays pending");
});

test("an automatic update handed a page (it never plans one) drops it and applies the safety fix alone, never holding it", options, async t => {
  const { files } = await without(["moderation"]);
  const fixed = `${files[PANEL]}\n// A safety fix.\n`;
  const w = await rig(t, files, synthetic({ [PANEL]: fixed }));
  // As if load() planned the owner's request in the sweep: the page, bot.ts's export, and "held" for them.
  const service = w.service as unknown as { load(bot: string, mode: string): Promise<{ plan: UpdatePlan }> };
  const load = service.load.bind(service);
  const asRequest = (bot: string) => load(bot, "request");
  assert.deepEqual([(await asRequest(BOT)).plan.state, moves((await asRequest(BOT)).plan)], ["held", [["bot.ts", "export"], [PANEL, "update"], [PAGE, "page"]]]);
  t.mock.method(service, "load", asRequest);
  const [result] = await w.service.sweep();
  assert.equal(result?.status, "applied", result?.reason);
  assert.deepEqual(await w.liveFiles(), { ...files, [PANEL]: fixed }, "bot.ts byte for byte, and no page");
  assert.deepEqual(result!.row!.files, [PANEL]);
  assert.equal("ui" in await w.manifest(), false);
});

test("a pending data fix is refused with no page", options, async t => {
  const { files } = await without(["moderation"]);
  const w = await rig(t, files, synthetic({ [PANEL]: `${files[PANEL]}\n// A data fix.\n` }, "safety", true));
  const result = await request(w);
  assert.deepEqual([result.status, result.reasonCode], ["held", "manual_data"]);
  assert.equal("pages" in result.plan, false);
  assert.equal(await w.live(), 1);
  assert.deepEqual(await w.liveFiles(), files);
});

test("an update that only adds a page is the owner's request: its row is marked notified, and no one is told", options, async t => {
  const { files } = await without(["moderation"]);
  const w = await rig(t, files);
  assert.equal((await request(w)).status, "applied");
  const posts: unknown[] = [], mail: unknown[] = [];
  const notices = new OwnerNotices({
    db: w.db, ownership: {} as Ownership, publicUrl: "https://bots.example", send: true,
    rest: { post: async (...args: unknown[]) => { posts.push(args); return { id: "x" }; } } as unknown as DiscordRest,
    mail: { from: "camel@example.com", mailer: { send: async message => { mail.push(message); } } },
  });
  assert.equal(await notices.deliverTemplateUpdates(), 0);
  const [row] = await w.rows();
  assert.ok(row.notified_at);
  assert.equal(row.notice, null);
  assert.deepEqual([posts, mail], [[], []]);
});

test("a legacy shared-storage bot given the page reads each server's own cases on it", options, async t => {
  const { files } = await without(["moderation"], "bot");
  const w = await rig(t, files);
  assert.equal((await request(w)).status, "applied");
  const rig2 = await TemplateRig.start(await w.liveFiles(), pool);
  t.after(() => rig2.close());
  for (const guild of [IDS.guildA, IDS.guildB]) assert.equal((await rig2.command("help", {}, { guild })).outcome.ok, true);
  const insert = "insert into moderation_cases (guild_id, case_id, user_id, user_name, kind, rule_id, strikes, status, notes, at) values (?, ?, ?, ?, 'remove', 'respect', 1, 'open', ?, ?)";
  const notes = JSON.stringify({ kind: "removal", embed: { title: "Removed · Be respectful" } });
  rig2.execIn(IDS.guildA, insert, IDS.guildA, 701, "400000000000000001", "Ann", notes, Date.now());
  rig2.execIn(IDS.guildB, insert, IDS.guildB, 702, "400000000000000002", "Ben", notes, Date.now());
  const answer = (run: Run) => { assert.equal(run.outcome.ok, true, `${run.outcome.reason}: ${run.outcome.error}`); return run.outcome.result as { rows: Array<{ id: number }> }; };
  const gone = (run: Run) => { assert.equal(run.outcome.ok, false); assert.equal(run.outcome.error, "That case is gone."); };
  assert.deepEqual(answer(await rig2.pageAs("manager", "data", "moderation_cases", { view: "all" })).rows.map(row => row.id), [701]);
  assert.deepEqual(answer(await rig2.pageAs("otherServer", "data", "moderation_cases", { view: "all" })).rows.map(row => row.id), [702]);
  gone(await rig2.pageAs("manager", "data", "moderation_case", { case: 702 }));
  gone(await rig2.pageAs("otherServer", "data", "moderation_case", { case: 701 }));
});
