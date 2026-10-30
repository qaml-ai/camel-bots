// use_template's plan (src/templates/draft.ts): what template modules write into a bot's draft from its files as read,
// and what the tool answers. Pure: no camelRun, no v8-exec (tests/builder-tools.test.ts runs the tool itself).
import { test } from "node:test";
import assert from "node:assert/strict";
import { TEMPLATE } from "../src/api/bots.ts";
import { assembleTemplate, botTs, mergeNotes, offeredCatalog, readCatalog, templateFiles, type CatalogEntry } from "../src/templates/assemble.ts";
import { isStarter, planTemplate, templateAnswer, templateIds, templateToolDescription } from "../src/templates/draft.ts";

// Leveling is the rig for these tests but is not offered to the builder yet ("offered": false), so they plan with a
// catalog that offers every entry. The test of what the builder is refused uses the real one.
const everything = readCatalog().map(({ offered: _, ...entry }): CatalogEntry => entry);
const plan = (files: Record<string, string>, ids: string[]) => planTemplate(files, ids, { starter: TEMPLATE, catalog: everything });
const core = () => templateFiles("core");
const UNOFFERED = ["announce", "events", "leveling"];

test("a bot still at the starter bot.ts is made from the templates whole: core, the modules, bot.ts, NOTES.md", async () => {
  assert.equal(isStarter({ "bot.ts": TEMPLATE }, TEMPLATE), true);
  assert.equal(isStarter({ "bot.ts": TEMPLATE.replace(/\n/g, "\r\n") + "\n" }, TEMPLATE), true, "line endings and trailing space aside");
  assert.equal(isStarter({}, TEMPLATE), true, "no bot.ts at all");
  assert.equal(isStarter({ "bot.ts": TEMPLATE.replace("Say hello", "Wave") }, TEMPLATE), false);
  const made = await plan({ "bot.ts": TEMPLATE }, [" Leveling ", "leveling"]);
  const expected = await assembleTemplate(["leveling"]);
  assert.equal(made.mode, "new");
  assert.deepEqual(Object.keys(made.writes).sort(), Object.keys(expected.files).sort());
  assert.equal(made.writes["bot.ts"], botTs(["leveling"]));
  assert.equal(made.writes["NOTES.md"], expected.files["NOTES.md"]);
  assert.deepEqual([made.added, made.modules, made.conflicts, made.botTs.rewritten], [["leveling"], ["leveling"], [], true]);
  // NOTES.md the bot had keeps its own sections.
  const noted = await plan({ "bot.ts": TEMPLATE, "NOTES.md": "# Notes\n\n## Decisions\n\n- Purple is the brand colour.\n" }, ["leveling"]);
  assert.match(noted.writes["NOTES.md"]!, /^# Notes\n\n## Decisions\n\n- Purple is the brand colour\.\n\n## Modules\n/);
  // A file of the template there already, the same, isn't written again; one that differs is a conflict, left alone.
  const partial = await plan({ "bot.ts": TEMPLATE, "lib/core/text.ts": core()["lib/core/text.ts"]!, "lib/core/ui.ts": "// mine\n" }, ["leveling"]);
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
  const offered = offeredCatalog().map(entry => entry.id);
  assert.deepEqual(readCatalog().map(entry => entry.id).filter(id => !offered.includes(id)), UNOFFERED);
  assert.ok(offered.includes("tickets"));
  // The tool's description lists the offered ones only, even given the whole catalog.
  const description = templateToolDescription(readCatalog());
  for (const id of UNOFFERED) assert.doesNotMatch(description, new RegExp(`\\n- ${id}:`), id);
  for (const id of offered) assert.match(description, new RegExp(`\\n- ${id}: `), id);
  // Asked for, they are refused as an unknown id is, and the message names the offered ones only.
  const real = (files: Record<string, string>, ids: string[]) => planTemplate(files, ids, { starter: TEMPLATE });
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

test("a bot made from templates gets modules added: new files only, bot.ts rewritten only while it is as generated", async () => {
  // A bot of core alone, as assembled: its bot.ts is as generated (for no modules).
  const { files } = await assembleTemplate([]);
  const generated = await plan(files, ["leveling"]);
  assert.equal(generated.mode, "add");
  assert.equal(generated.writes["bot.ts"], botTs(["leveling"]));
  assert.ok(generated.writes["lib/leveling/index.ts"] && !generated.writes["lib/core/index.ts"]);
  assert.match(generated.writes["NOTES.md"]!, /## Modules[\s\S]*\*\*Leveling\*\*/);
  // bot.ts the builder changed: the lines to add, never a rewrite; a changed core file: a conflict.
  const own = { ...files, "bot.ts": files["bot.ts"]!.replace("compose([])", "compose([custom])"), "lib/core/text.ts": "// mine\n", "NOTES.md": `${files["NOTES.md"]}\n## Own notes\n\n- Kept.\n` };
  const added = await plan(own, ["leveling"]);
  assert.equal(added.writes["bot.ts"], undefined);
  assert.equal(added.writes["lib/core/text.ts"], undefined);
  assert.deepEqual([added.conflicts, added.botTs.rewritten, added.botTs.composes, added.botTs.imports, added.botTs.compose], [["lib/core/text.ts"], false, true, ['import leveling from "./lib/leveling/index.ts";'], ["leveling"]]);
  // NOTES.md: its Modules section made again for every module, its own section kept as it was.
  assert.match(added.writes["NOTES.md"]!, /## Modules[\s\S]*\*\*Leveling\*\*[\s\S]*\n## Own notes\n\n- Kept\.\n$/);
  const answer = await templateAnswer(added, { written: Object.keys(added.writes), changed: [] });
  assert.deepEqual(answer.botTs, { add: 'import leveling from "./lib/leveling/index.ts";\n// and in compose([...]), before the bot\'s own module: leveling' });
  assert.deepEqual(answer.conflicts?.files, ["lib/core/text.ts"]);
  // Already there: nothing to add, nothing written.
  const again = await plan({ ...files, ...generated.writes }, ["leveling"]);
  assert.deepEqual([again.added, again.already, Object.keys(again.writes)], [[], ["leveling"], []]);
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
  assert.match(answer.next, /^Read lib\/<module>\/README\.md before changing a module, and make what the person asked there \(settings\.ts defaults, its code\), not in lib\/core\. Then check, preview the main paths \(a grouped command by its name alone: command "rank"\), and save\.$/);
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
