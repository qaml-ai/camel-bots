// use_template's plan (src/templates/draft.ts): what template modules write into a bot's draft from its files as read,
// and what the tool answers. Pure: no camelRun, no v8-exec (tests/builder-tools.test.ts runs the tool itself).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { TEMPLATE } from "../src/api/bots.ts";
import { assembleTemplate, botTs, isOffered, mergeNotes, offeredCatalog, readCatalog, templateFiles, type CatalogEntry } from "../src/templates/assemble.ts";
import { SANDBOX_LIMITS } from "../src/runtime/codemode.ts";
import { BUNDLE_LIMITS, filesTooBigWords } from "../src/runtime/build.ts";
import { EVENT_RESERVE, FIT_LIMITS, FORMS_ALREADY, largest, loadSize, templateForms, TOO_BIG_ALREADY } from "../src/templates/fit.ts";
import { ALL_IN_ONE } from "./template-harness.ts";
import { isStarter, planTemplate, templateAnswer, templateIds, templateToolDescription } from "../src/templates/draft.ts";
import { fitTemplates, HEAVY_REFUSED, pagedTemplates } from "./templates-pages-rig.ts";

// These tests plan with a catalog that offers every entry, whatever is hidden from the builder at the time ("offered":
// false). The test of what the builder is refused hides three on purpose.
const everything = readCatalog().map(({ offered: _, ...entry }): CatalogEntry => entry);
const plan = (files: Record<string, string>, ids: string[]) => planTemplate(files, ids, { starter: TEMPLATE, catalog: everything });
// With `limit`, the load's size limit is a smaller one: a refusal just past a bot's own size, by the same code path.
const planOver = (files: Record<string, string>, ids: string[], limit: number) => planTemplate(files, ids, { starter: TEMPLATE, catalog: everything, limit });
const core = () => templateFiles("core");
const UNOFFERED = ["announce", "events", "leveling"];
const hiding = everything.map((entry): CatalogEntry => UNOFFERED.includes(entry.id) ? { ...entry, offered: false } : entry);

/**
 * A templates folder of the real lib/core and test-only modules (tests/templates-pages-rig.ts), every entry offered: for
 * the tests that need a module without a page, which any catalog module may stop being.
 */
function plainTemplates(t: TestContext) {
  const from = pagedTemplates();
  t.after(() => from.close());
  const catalog = from.catalog.map(({ offered: _, ...entry }): CatalogEntry => entry);
  return {
    plan: (files: Record<string, string>, ids: string[]) => planTemplate(files, ids, { starter: TEMPLATE, dir: from.dir, catalog }),
    assemble: (ids: string[]) => assembleTemplate(ids, { dir: from.dir, catalog }),
  };
}

test("a bot still at the starter bot.ts is made from the templates whole: core, the modules, bot.ts, NOTES.md", async t => {
  assert.equal(isStarter({ "bot.ts": TEMPLATE }, TEMPLATE), true);
  assert.equal(isStarter({ "bot.ts": TEMPLATE.replace(/\n/g, "\r\n") + "\n" }, TEMPLATE), true, "line endings and trailing space aside");
  assert.equal(isStarter({}, TEMPLATE), true, "no bot.ts at all");
  assert.equal(isStarter({ "bot.ts": TEMPLATE.replace("Say hello", "Wave") }, TEMPLATE), false);
  const { plan, assemble } = plainTemplates(t);
  const made = await plan({ "bot.ts": TEMPLATE }, [" Plain ", "plain"]);
  const expected = await assemble(["plain"]);
  assert.equal(made.mode, "new");
  assert.deepEqual(Object.keys(made.writes).sort(), Object.keys(expected.files).sort());
  assert.equal(made.writes["bot.ts"], botTs(["plain"]));
  assert.equal(made.writes["NOTES.md"], expected.files["NOTES.md"]);
  assert.deepEqual([made.added, made.modules, made.conflicts, made.botTs.rewritten], [["plain"], ["plain"], [], true]);
  // NOTES.md the bot had keeps its own sections.
  const noted = await plan({ "bot.ts": TEMPLATE, "NOTES.md": "# Notes\n\n## Decisions\n\n- Purple is the brand colour.\n" }, ["plain"]);
  assert.match(noted.writes["NOTES.md"]!, /^# Notes\n\n## Decisions\n\n- Purple is the brand colour\.\n\n## Modules\n/);
  // A file of the template there already, the same, isn't written again; one that differs is a conflict, left alone.
  const partial = await plan({ "bot.ts": TEMPLATE, "lib/core/text.ts": core()["lib/core/text.ts"]!, "lib/core/ui.ts": "// mine\n" }, ["plain"]);
  assert.equal(partial.writes["lib/core/text.ts"], undefined);
  assert.equal(partial.writes["lib/core/ui.ts"], undefined);
  assert.deepEqual(partial.conflicts, ["lib/core/ui.ts"]);
});

test("unknown ids, or none, are refused naming the catalog", async () => {
  const ids = everything.map(entry => entry.id).join(", ");
  assert.match(ids, /\bleveling\b/);
  await assert.rejects(plan({ "bot.ts": TEMPLATE }, ["levelling"]), { message: `No template "levelling": the catalog has ${ids}` });
  await assert.rejects(plan({ "bot.ts": TEMPLATE }, [" "]), { message: `templates: one or more of ${ids}` });
  assert.deepEqual(templateIds([" Leveling", "leveling", "", "Tickets "]), ["leveling", "tickets"]);
});

test("templates marked \"offered\": false are not offered: left out of the list, refused when asked for, and still assembled", async () => {
  // The three the builder was first kept from have passed their reviews, and are offered in the real catalog.
  for (const id of UNOFFERED) assert.ok(offeredCatalog().some(entry => entry.id === id), id);
  const offered = hiding.filter(isOffered).map(entry => entry.id);
  assert.ok(offered.includes("tickets"));
  // The tool's description lists the offered ones only, even given the whole catalog.
  const description = templateToolDescription(hiding);
  for (const id of UNOFFERED) assert.doesNotMatch(description, new RegExp(`\\n- ${id}:`), id);
  for (const id of offered) assert.match(description, new RegExp(`\\n- ${id}: `), id);
  // Asked for, they are refused as an unknown id is, and the message names the offered ones only.
  const real = (files: Record<string, string>, ids: string[]) => planTemplate(files, ids, { starter: TEMPLATE, catalog: hiding });
  const names = offered.join(", ");
  for (const id of UNOFFERED) {
    await assert.rejects(real({ "bot.ts": TEMPLATE }, [id]), { message: `No template "${id}": the catalog has ${names}` }, id);
    await assert.rejects(real({ "bot.ts": TEMPLATE }, ["tickets", id]), { message: `No template "${id}": the catalog has ${names}` }, `tickets and ${id}`);
  }
  // Adding to a bot made from templates is refused the same, and an empty ask lists the offered ones.
  const { files } = await assembleTemplate([]);
  await assert.rejects(real(files, ["leveling"]), { message: `No template "leveling": the catalog has ${names}` });
  await assert.rejects(real({ "bot.ts": TEMPLATE }, [" "]), { message: `templates: one or more of ${names}` });
  // What is offered still plans, and the others still assemble (the rig for their own tests).
  assert.equal((await real({ "bot.ts": TEMPLATE }, ["tickets"])).mode, "new");
  for (const id of UNOFFERED) assert.deepEqual((await assembleTemplate([id])).problems, [], id);
});

test("a bot made from the starter whose bot.ts changed meanwhile is told every module's lines to add, not none", async () => {
  const made = await plan({ "bot.ts": TEMPLATE }, ["tickets", "dice"]);
  const imports = ['import tickets from "./lib/tickets/index.ts";', 'import dice from "./lib/dice/index.ts";'];
  assert.deepEqual([made.modules, made.botTs.imports, made.botTs.compose, made.botTs.ui], [["tickets", "dice"], imports, ["tickets", "dice"], true]);
  // bot.ts refused as changed (412): the answer gives the lines for both, and bot.ts is a conflict. Tickets has a
  // dashboard page, written with the rest, so the lines end with the ui export its page calls through.
  const answer = await templateAnswer(made, { written: Object.keys(made.writes).filter(path => path !== "bot.ts"), changed: ["bot.ts"] });
  // Dice has a dashboard page, so the lines say how to export the modules' `ui` too.
  assert.deepEqual(answer.botTs, { add: `${imports.join("\n")}\n// and in compose([...]), before the bot's own module: tickets, dice\n`
    + "// and for the modules' dashboard pages, Ui in the camel-bots type import and this export (a bot.ts with a `ui` of its own spreads bot.ui.data and bot.ui.methods into it):\n"
    + "export const ui = bot.ui satisfies Ui;" });
  assert.deepEqual(answer.conflicts?.files, ["bot.ts"]);
  assert.ok(answer.pages?.files.includes("ui/tickets.tsx"), JSON.stringify(answer.pages));
  // Written whole, it just says so.
  assert.equal((await templateAnswer(made, { written: Object.keys(made.writes), changed: [] })).botTs, "bot.ts composes tickets, dice");
});

test("a bot made from templates gets modules added: new files only, bot.ts rewritten only while it is as generated", async t => {
  // A bot of core alone, as assembled: its bot.ts is as generated (for no modules).
  const { plan, assemble } = plainTemplates(t);
  const { files } = await assemble([]);
  const generated = await plan(files, ["plain"]);
  assert.equal(generated.mode, "add");
  assert.equal(generated.writes["bot.ts"], botTs(["plain"]));
  assert.ok(generated.writes["lib/plain/index.ts"] && !generated.writes["lib/core/index.ts"]);
  assert.match(generated.writes["NOTES.md"]!, /## Modules[\s\S]*\*\*Plain\*\*/);
  // bot.ts the builder changed: the lines to add, never a rewrite; a changed core file: a conflict.
  const own = { ...files, "bot.ts": files["bot.ts"]!.replace("compose([]", "compose([custom]"), "lib/core/text.ts": "// mine\n", "NOTES.md": `${files["NOTES.md"]}\n## Own notes\n\n- Kept.\n` };
  const added = await plan(own, ["plain"]);
  assert.equal(added.writes["bot.ts"], undefined);
  assert.equal(added.writes["lib/core/text.ts"], undefined);
  assert.deepEqual([added.conflicts, added.botTs.rewritten, added.botTs.composes, added.botTs.imports, added.botTs.compose], [["lib/core/text.ts"], false, true, ['import plain from "./lib/plain/index.ts";'], ["plain"]]);
  // NOTES.md: its Modules section made again for every module, its own section kept as it was.
  assert.match(added.writes["NOTES.md"]!, /## Modules[\s\S]*\*\*Plain\*\*[\s\S]*\n## Own notes\n\n- Kept\.\n$/);
  const answer = await templateAnswer(added, { written: Object.keys(added.writes), changed: [] });
  assert.deepEqual(answer.botTs, { add: 'import plain from "./lib/plain/index.ts";\n// and in compose([...]), before the bot\'s own module: plain' });
  assert.deepEqual(answer.conflicts?.files, ["lib/core/text.ts"]);
  // Already there: nothing to add, nothing written.
  const again = await plan({ ...files, ...generated.writes }, ["plain"]);
  assert.deepEqual([again.added, again.already, Object.keys(again.writes)], [[], ["plain"], []]);
  assert.equal((await templateAnswer(again, { written: [], changed: [] })).botTs, "bot.ts is as it was");
});

test("a plain bot (its own bot.ts, no compose) gets the files and how to compose its own code as a module", async () => {
  const plain = { "bot.ts": "import type { Bot } from \"camel-bots\";\nexport default { async command(event, ctx) { await ctx.reply(\"hi\"); } } satisfies Bot;\n", "NOTES.md": "# Notes\n\nA greeter.\n" };
  const added = await plan(plain, ["leveling"]);
  assert.equal(added.mode, "add");
  assert.equal(added.writes["bot.ts"], undefined, "its bot.ts is never replaced");
  assert.ok(added.writes["lib/core/index.ts"] && added.writes["lib/leveling/index.ts"]);
  assert.equal(added.botTs.composes, false);
  assert.match(added.writes["NOTES.md"]!, /^# Notes\n\nA greeter\.\n\n## Modules\n/);
  const answer = await templateAnswer(added, { written: Object.keys(added.writes), changed: [] });
  assert.match((answer.botTs as { how: string }).how, /bot\.ts doesn't compose modules yet: make its own manifest and handlers a module \(defineModule\(\{ id: "custom"/);
});

test("the answer: each module's commands with their group and its settings, conflicts, and next steps", async () => {
  const made = await plan({ "bot.ts": TEMPLATE }, ["leveling"]);
  const answer = await templateAnswer(made, { written: Object.keys(made.writes), changed: ["NOTES.md"] });
  assert.equal(answer.written, Object.keys(made.writes).length);
  assert.equal(answer.botTs, "bot.ts composes leveling");
  const leveling = answer.added!.find(module => module.id === "leveling")!;
  assert.deepEqual(leveling.commands, ["level rank", "level leaderboard", "level xp", "level level-reward"]);
  assert.ok(leveling.settings!.includes("message: Level-up message"), leveling.settings!.join());
  // A file changed while it was written (412) is a conflict, and NOTES.md isn't said to be updated.
  assert.deepEqual(answer.conflicts?.files, ["NOTES.md"]);
  assert.equal(answer.notes, undefined);
  assert.match(answer.next, /^Read lib\/<module>\/README\.md before changing a module, and make what the person asked there \(settings\.ts defaults, its code\), not in lib\/core\. Then check, preview the main paths \(a grouped command by its name alone: command "rank"\), and save\. The bot has a dashboard too: look at it with preview_ui and ask the person what to change on it\.$/);
  // Leveling has a dashboard page, so the answer ends with the line about it.
});

test("NOTES.md: the Modules section replaced in place, the rest kept; added when it has none", () => {
  const section = "## Modules\n\nNew list.\n";
  assert.equal(mergeNotes(undefined, section), "# Notes\n\n## Modules\n\nNew list.\n");
  assert.equal(mergeNotes("  \n", section), "# Notes\n\n## Modules\n\nNew list.\n");
  assert.equal(mergeNotes("# Notes\n\nIdeas.\n", section), "# Notes\n\nIdeas.\n\n## Modules\n\nNew list.\n");
  assert.equal(mergeNotes("# Notes\n\n## Modules\n\nOld list.\n\n## Later\n\n- Kept.\n", section), "# Notes\n\n## Modules\n\nNew list.\n\n## Later\n\n- Kept.\n");
  assert.equal(mergeNotes("# Notes\n\n## Before\n\nx\n\n## Modules\n\nOld.\n", section), "# Notes\n\n## Before\n\nx\n\n## Modules\n\nNew list.\n");
  // "## Modules and more" is another section, not this one.
  assert.equal(mergeNotes("## Modules and more\n\nx\n", section), "## Modules and more\n\nx\n\n## Modules\n\nNew list.\n");
});

test("use_template's description is the catalog, one line each, with when to use it", () => {
  const catalog: CatalogEntry[] = [
    { id: "leveling", title: "Leveling", summary: "XP and levels.", needs: [], kind: "module" },
    { id: "community", title: "Community", summary: "All of it.", needs: [], kind: "combo", modules: ["leveling"] },
  ];
  const description = templateToolDescription(catalog);
  assert.match(description, /\n- leveling: XP and levels\.\n- community: All of it\.$/);
  assert.match(description, /A new bot whose request matches templates starts from them \(create_bot's `templates` does both\), then is changed to fit what was asked; one matching none \(a dice roller, an API lookup\) is written without\./);
  assert.match(description, /Adding a feature a template covers to an existing bot adds its module\./);
  for (const entry of offeredCatalog()) assert.ok(templateToolDescription().includes(`- ${entry.id}: ${entry.summary}`), entry.id);
  assert.ok(templateToolDescription(catalog).length < 900);
});

// ---- Too big to load, past the files' total, or too many forms: refused before anything is written (src/templates/fit.ts) ----
// Each precondition is met by test-only modules built for it (tests/templates-pages-rig.ts, FIT_MODULES), whatever the
// catalog's modules weigh. One test holds the real catalog to it: every template fits, and the heaviest set is refused.

const refusal = (planned: Promise<unknown>) => planned.then(() => assert.fail("planned"), (error: Error) => error.message);

/** A templates folder of the real lib/core and the fit tests' own modules, and planning against it. */
async function fitRig(t: TestContext) {
  const from = await fitTemplates();
  t.after(() => from.close());
  const options = { dir: from.dir, catalog: from.catalog };
  const assemble = (ids: string[]) => assembleTemplate(ids, options);
  return {
    assemble,
    plan: (files: Record<string, string>, ids: string[], extra: { limit?: number; liveForms?: string[] } = {}) => planTemplate(files, ids, { starter: TEMPLATE, ...options, ...extra }),
    forms: (ids: readonly string[]) => templateForms(ids, from.dir),
    /** What each module adds to the load, about: bundled alone with core, less core alone (as the refusal weighs them). */
    async sizes(ids: string[]) {
      const core = (await loadSize((await assemble([])).files))!;
      return Object.fromEntries(await Promise.all(ids.map(async id => [id, (await loadSize((await assemble([id])).files))! - core] as const)));
    },
  };
}
const BULK = ["bulka", "bulkb", "bulkc"];

test("modules too big to load together are refused before any write, in plain words naming the two that add the most", async t => {
  const fit = await fitRig(t);
  const made = await fit.assemble(BULK);
  // Every check on the files passes (file count, each file, their total), and any two of them load: all three don't.
  assert.deepEqual(made.problems, []);
  assert.ok((await loadSize(made.files))! > FIT_LIMITS.characters);
  for (const pair of [["bulka", "bulkb"], ["bulkb", "bulkc"]]) assert.ok((await loadSize((await fit.assemble(pair)).files))! <= FIT_LIMITS.characters, pair.join());
  assert.deepEqual(largest(await fit.sizes(BULK)), ["bulka", "bulkb"]);
  const words = await refusal(fit.plan({ "bot.ts": TEMPLATE }, BULK));
  assert.equal(words, "These modules are too big for one bot together, so nothing was written. Drop bulka or bulkb, the largest, or pick fewer.");
  assert.doesNotMatch(words, /\d|:/, "no numbers and no colon joins");
});

test("a set just within the load's limit plans, and one character less refuses it", async t => {
  const fit = await fitRig(t);
  const size = (await loadSize((await fit.assemble(["bulka", "bulkb"])).files))!;
  assert.equal((await fit.plan({ "bot.ts": TEMPLATE }, ["bulka", "bulkb"], { limit: size })).mode, "new");
  assert.equal(await refusal(fit.plan({ "bot.ts": TEMPLATE }, ["bulka", "bulkb"], { limit: size - 1 })), "These modules are too big for one bot together, so nothing was written. Drop bulka or bulkb, the largest, or pick fewer.");
  assert.equal((await fit.plan({ "bot.ts": TEMPLATE }, ["bulka", "bulkb"])).mode, "new", "and within the real line");
});

test("the load's limit keeps room for an event: a bot v8-exec would still load, within that room of its line, is refused", async t => {
  const fit = await fitRig(t);
  assert.equal(EVENT_RESERVE, 48_000);
  assert.equal(FIT_LIMITS.characters, SANDBOX_LIMITS.codeCharacters - EVENT_RESERVE);
  // A bot of its own with big strings (200,000 characters a file, within a file's limit), sized so that with plain it
  // comes to 40,000 characters inside the reserve: past the fit line, short of v8-exec's.
  const own = (n: number): Record<string, string> => {
    const parts = Array.from({ length: Math.ceil(n / 200_000) }, (_, at) => `export const big${at} = "${"x".repeat(Math.min(200_000, n - at * 200_000))}";\n`);
    return {
      ...Object.fromEntries(parts.map((text, at) => [`big${at}.ts`, text])),
      "bot.ts": `${parts.map((_, at) => `import { big${at} } from "./big${at}.ts";`).join("\n")}\nexport default { async message() { return [${parts.map((_, at) => `big${at}`).join(", ")}].length; } };\n`,
    };
  };
  const sized = async (n: number) => { const files = own(n); return (await loadSize({ ...(await fit.assemble(["plain"])).files, ...files, "bot.ts": `${files["bot.ts"]}import "./lib/plain/index.ts";\n` }))!; };
  const n = FIT_LIMITS.characters + 40_000 - await sized(0);
  const total = await sized(n);
  assert.ok(total > FIT_LIMITS.characters && total < SANDBOX_LIMITS.codeCharacters, `${total} characters`);
  assert.equal(await refusal(fit.plan(own(n), ["plain"])), TOO_BIG_ALREADY);
});

test("files past their total are refused in the total's own words, before the load or the forms are looked at", async t => {
  const fit = await fitRig(t);
  const made = await fit.assemble(["bignotes"]);
  const total = Object.values(made.files).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  assert.ok(total > BUNDLE_LIMITS.totalBytes, `${total} bytes`);
  assert.ok((await loadSize(Object.fromEntries(Object.entries(made.files).filter(([path]) => !path.endsWith(".md")))))! <= FIT_LIMITS.characters, "its code loads");
  const words = await refusal(fit.plan({ "bot.ts": TEMPLATE }, ["bignotes"]));
  assert.equal(words, filesTooBigWords(made.files));
  assert.match(words, /^The bot's files are too big\. They're \d+ KB over the 2\.5 MB a bot's files can be\. The biggest are lib\/bignotes\//);
});

test("modules with more forms together than a bot may have are refused in words of their own; 25 is the line", async t => {
  const fit = await fitRig(t);
  const all = ["formsa", "formsb", "formsc"];
  // They load (their code is small): only the forms are past the limit, 26 of 25.
  assert.ok((await loadSize((await fit.assemble(all)).files))! <= FIT_LIMITS.characters);
  assert.equal((await fit.forms(all))!.total, 26);
  assert.equal(await refusal(fit.plan({ "bot.ts": TEMPLATE }, all)), "These modules have too many forms for one bot together, so nothing was written. Drop formsa or formsb, which have the most, or pick fewer.");
  assert.equal(FIT_LIMITS.forms, 25);
  assert.equal((await fit.forms(["formsa", "formsb"]))!.total, 25);
  assert.equal((await fit.plan({ "bot.ts": TEMPLATE }, ["formsa", "formsb"])).mode, "new");
});

test("added to a bot, modules that would take it past a limit are refused too: with bot.ts generated, and with bot.ts the builder changed", async t => {
  const fit = await fitRig(t);
  const base = await fit.assemble(["bulka"]);
  const words = "These modules would make the bot too big, so nothing was added. Drop bulkb or bulkc, the largest, or add fewer.";
  // Only the modules being added are named: the others are in the bot already.
  assert.equal(await refusal(fit.plan(base.files, ["bulkb", "bulkc"])), words);
  assert.equal(await refusal(fit.plan({ ...base.files, "bot.ts": `${base.files["bot.ts"]}\n// the builder's own change\n` }, ["bulkb", "bulkc"])), words);
  // One module more, within the limit, still plans; and the modules a bot has already add nothing.
  assert.deepEqual((await fit.plan(base.files, ["bulkb"])).added, ["bulkb"]);
  assert.deepEqual((await fit.plan(base.files, ["bulka"])).added, []);
  // Forms the same way: the bot has 25, and formsc's one would take it past.
  const forms = await fit.assemble(["formsa", "formsb"]);
  assert.equal(await refusal(fit.plan(forms.files, ["formsc"])), "These modules would give the bot too many forms, so nothing was added. Drop formsc, which has the most, or add fewer.");
});

test("added to a bot, its own forms count with the templates': its live version's names, as liveForms reads them", async t => {
  const fit = await fitRig(t);
  const base = await fit.assemble(["formsa"]);
  const theirs = (await fit.forms(base.modules))!.names;
  assert.equal(theirs.length, 15);
  const live = (count: number) => [...theirs, ...Array.from({ length: count - theirs.length }, (_, n) => `own-${n}`)];
  // With 9 of its own (24), formsc's one makes 25 and fits; with 10 (25), it makes 26 and doesn't.
  assert.deepEqual((await fit.plan(base.files, ["formsc"])).added, ["formsc"], "the templates' forms alone fit");
  assert.deepEqual((await fit.plan(base.files, ["formsc"], { liveForms: live(24) })).added, ["formsc"]);
  assert.equal(await refusal(fit.plan(base.files, ["formsc"], { liveForms: live(25) })), "These modules would give the bot too many forms, so nothing was added. Drop formsc, which has the most, or add fewer.");
  // Past the limit whichever module is added, as a bot can't be live (its check would fail), the words say so.
  assert.equal(await refusal(fit.plan(base.files, ["plain"], { liveForms: live(26) })), FORMS_ALREADY);
  assert.equal(FORMS_ALREADY, "This bot has too many forms already, so nothing was added. It needs fewer forms of its own before more modules fit.");
});

test("a bot whose own code is already past the limit is told to shorten it, as dropping modules would not help", async t => {
  const fit = await fitRig(t);
  const big = (n: number) => `export const data${n} = [${Array.from({ length: 9_000 }, (_, i) => `"${n}-${i}-padding-padding"`).join(", ")}];\n`;
  const own: Record<string, string> = Object.fromEntries([0, 1, 2, 3, 4].map(n => [`big${n}.ts`, big(n)]));
  own["bot.ts"] = `${[0, 1, 2, 3, 4].map(n => `import { data${n} } from "./big${n}.ts";`).join("\n")}\nexport const all = [${[0, 1, 2, 3, 4].map(n => `data${n}`).join(", ")}];\nexport default { async message() {} };\n`;
  assert.equal(await refusal(fit.plan(own, ["plain"], { limit: 512 * 1024 })), TOO_BIG_ALREADY);
  assert.equal(TOO_BIG_ALREADY, "This bot is too big already, so nothing was added. Its own code needs to get smaller before more modules fit.");
});

test("the real catalog: every template fits alone, the all-in-one fits, and the heaviest set is refused in plain words", async () => {
  // What a person can ask for: each catalog template and the all-in-one plan as they are today. The heaviest set is
  // past a limit, which one depends on what its modules weigh: its refusal is one of the refusals' words, never the
  // sandbox's own (tests/builder-tools.test.ts runs it through use_template, with nothing written).
  for (const entry of everything) assert.equal((await plan({ "bot.ts": TEMPLATE }, [entry.id])).mode, "new", entry.id);
  assert.equal((await plan({ "bot.ts": TEMPLATE }, [...ALL_IN_ONE])).mode, "new", "the all-in-one");
  const heavy = await refusal(plan({ "bot.ts": TEMPLATE }, ["moderation", "welcome", "tickets", "giveaways", "character", "helpdesk", "trivia", "voice"]));
  assert.match(heavy, HEAVY_REFUSED);
});
