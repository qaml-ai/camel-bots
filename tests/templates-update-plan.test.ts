import { test } from "node:test";
import assert from "node:assert/strict";
import { planUpdate, autoUpdatesFromEnv, moved, type PlanInput } from "../src/templates/update.ts";
import { fileHash } from "../src/templates/record.ts";
import { botTs, PAGES_CORE, type CatalogEntry } from "../src/templates/assemble.ts";

const module = (id: string): CatalogEntry => ({ id, kind: "module", title: id, summary: id, needs: [], offered: false });
const hashes = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([path, text]) => [path, fileHash(text)]));
const old = { "lib/core/index.ts": "index", "lib/core/panel.ts": "old", "lib/core/text.ts": "text" };
const latest = { ...old, "lib/core/panel.ts": "new" };
function input(overrides: Partial<PlanInput> = {}): PlanInput {
  return {
    sources: { ...old, "bot.ts": "owner bot", "NOTES.md": "owner notes", "lib/own/index.ts": "owner file" }, latest,
    released: { versions: { 1: hashes(old), 2: hashes(latest) } }, catalog: [],
    changelog: { baseline: 1, entries: [{ version: 2, kind: "safety", data: false, files: ["lib/core/panel.ts"], summary: "Check settings permissions." }] },
    ...overrides,
  };
}

test("moved writes a plan's files over the bot's: an after replaces, none removes, the rest stay, the input untouched", () => {
  const sources = { "bot.ts": "bot", "lib/core/panel.ts": "old", "lib/core/gone.ts": "gone" };
  const before = structuredClone(sources);
  assert.deepEqual(moved(sources, [{ path: "lib/core/panel.ts", after: "new" }, { path: "lib/core/gone.ts" }, { path: "ui/extra.tsx", after: "page" }]),
    { "bot.ts": "bot", "lib/core/panel.ts": "new", "ui/extra.tsx": "page" });
  assert.deepEqual(sources, before);
  assert.deepEqual(moved(sources, []), sources);
});

test("automatic updates require the exact opt-in", () => {
  for (const value of [undefined, "", "off", "ON", "true"]) assert.equal(autoUpdatesFromEnv({ TEMPLATE_AUTO_UPDATES: value }), false);
  assert.equal(autoUpdatesFromEnv({ TEMPLATE_AUTO_UPDATES: "on" }), true);
});

test("untouched recorded and legacy sources move all changed template files without changing inputs", () => {
  for (const recorded of [false, true]) {
    const given = input({ records: recorded ? Object.entries(old).map(([path, content]) => ({ path, hash: fileHash(content), version: 1 })) : [] });
    const before = structuredClone(given);
    const plan = planUpdate(given);
    assert.equal(plan.state, "ready");
    assert.deepEqual(plan.pending.map(fix => fix.version), [2]);
    assert.deepEqual(plan.files, [{ path: "lib/core/panel.ts", action: "update", baseVersion: 1, before: "old", after: "new" }]);
    assert.deepEqual(given, before);
  }
});

test("current, no source, and no core index are distinct", () => {
  assert.equal(planUpdate(input({ sources: latest })).state, "current");
  assert.equal(planUpdate(input({ sources: null })).state, "no_source");
  assert.equal(planUpdate(input({ sources: { "bot.ts": "owner" } })).state, "not_template_bot");
});

test("a released match is untouched even with a different record, and an unknown original uses its recorded version", () => {
  const records = [{ path: "lib/core/panel.ts", hash: fileHash("some other original"), version: 1 }];
  assert.equal(planUpdate(input({ records })).state, "ready", "overwriting a released version loses no owner's edits");
  const plan = planUpdate(input({ sources: { ...old, "lib/core/panel.ts": "unlisted original" }, records: [{ ...records[0], hash: fileHash("unlisted original") }] }));
  assert.equal(plan.state, "ready");
  assert.equal(plan.files[0].baseVersion, 1);
});

test("a rollback to v4 remains untouched when the recorded original is v5", () => {
  const given = input({ records: [{ path: "lib/core/panel.ts", hash: fileHash("new"), version: 5 }] });
  given.released.versions = { 4: hashes(old), 5: hashes(latest) };
  given.changelog = { baseline: 4, entries: [{ ...given.changelog.entries[0], version: 5 }] };
  const plan = planUpdate(given);
  assert.equal(plan.state, "ready");
  assert.equal(plan.files[0].action, "update");
  assert.equal(plan.files[0].baseVersion, 4);
});

test("a missing legacy file is a deletion when any existing template copy has an unknown base", () => {
  const path = "lib/core/new.ts";
  const given = input({ sources: { ...old, "lib/core/text.ts": "owner's unknown text" }, latest: { ...latest, [path]: "added" } });
  given.released.versions[2] = hashes(given.latest);
  given.changelog.entries[0].files.push(path);
  const plan = planUpdate(given);
  assert.equal(plan.state, "blocked");
  assert.equal(plan.files.find(file => file.path === path)?.action, "deleted");
  given.records = [{ path: "lib/core/text.ts", hash: fileHash("owner's unknown text"), version: 1 }];
  assert.equal(planUpdate(given).files.find(file => file.path === path)?.action, "add", "a record establishes the unknown file's base");
});

test("greatest matching version is used, not the first historical match", () => {
  const given = input();
  given.released.versions = { 1: hashes(old), 2: hashes(old), 3: hashes(latest) };
  given.changelog.entries = [{ ...given.changelog.entries[0], version: 3 }];
  const plan = planUpdate(given);
  assert.equal(plan.files[0].baseVersion, 2);
  assert.equal(plan.fromTemplates, 2);
  assert.equal(plan.toTemplates, 3);
});

test("one edited or deleted file blocks the whole two-file fix", () => {
  for (const deleted of [false, true]) {
    const sources: Record<string, string> = { ...old, "lib/core/panel.ts": "owner's panel" };
    if (deleted) delete sources["lib/core/panel.ts"];
    const given = input({ sources, latest: { ...latest, "lib/core/text.ts": "new text" } });
    given.released.versions[2] = hashes(given.latest);
    given.changelog.entries[0].files.push("lib/core/text.ts");
    const plan = planUpdate(given);
    assert.equal(plan.state, "blocked");
    assert.equal(plan.files.find(file => file.path === "lib/core/panel.ts")?.action, deleted ? "deleted" : "edited");
    assert.equal(plan.files.find(file => file.path === "lib/core/text.ts")?.action, "update");
  }
});

test("a new file is added, but a missing original is the owner's deletion", () => {
  const given = input({ latest: { ...latest, "lib/core/new.ts": "added" } });
  given.released.versions[2] = hashes(given.latest);
  given.changelog.entries[0].files.push("lib/core/new.ts");
  assert.equal(planUpdate(given).files.find(file => file.path.endsWith("new.ts"))?.action, "add");
  given.released.versions[1]["lib/core/new.ts"] = fileHash("previous");
  assert.equal(planUpdate(given).files.find(file => file.path.endsWith("new.ts"))?.action, "deleted");
  assert.equal(planUpdate(given).state, "blocked");
});

test("an addition alone is pending even when every existing file also matches the target", () => {
  const path = "lib/core/new.ts";
  for (const recorded of [false, true]) {
    const given = input({ latest: { ...old, [path]: "added" } });
    given.released.versions[2] = hashes(given.latest);
    given.changelog.entries[0].files = [path];
    given.records = recorded ? Object.entries(old).map(([path, content]) => ({ path, hash: fileHash(content), version: 1 })) : [];
    const plan = planUpdate(given);
    assert.equal(plan.state, "ready");
    assert.equal(plan.fromTemplates, 1);
    assert.deepEqual(plan.pending.map(fix => fix.version), [2]);
    assert.deepEqual(plan.files, [{ path, action: "add", baseVersion: 1, after: "added" }]);

    // Once copied, an owner's deletion is left alone until this file has another fix.
    given.records = [...given.records, { path, hash: fileHash("added"), version: 2 }];
    assert.equal(planUpdate(given).state, "current");
    assert.deepEqual(planUpdate(given).files, []);
    given.latest = { ...given.latest, [path]: "fixed" };
    given.released.versions[3] = hashes(given.latest);
    given.changelog.entries.push({ ...given.changelog.entries[0], version: 3 });
    assert.equal(planUpdate(given).state, "blocked");
    assert.equal(planUpdate(given).files[0].action, "deleted");
  }
});

test("normal fixes hold safety fixes, and data fixes cannot use this path", () => {
  const given = input();
  given.changelog.entries.push({ version: 3, kind: "normal", data: false, files: ["lib/core/text.ts"], summary: "Change the text." });
  given.latest = { ...latest, "lib/core/text.ts": "new text" };
  given.released.versions[3] = hashes(given.latest);
  assert.equal(planUpdate(given).state, "held");
  assert.deepEqual(planUpdate(given).pending.map(fix => fix.version), [2, 3]);
  given.changelog.entries[1].data = true;
  assert.equal(planUpdate(given).state, "manual_data");
});

test("only installed catalog modules count, including unoffered ones; own files never enter D", () => {
  const given = input({ catalog: [module("extra")] });
  given.latest = { ...latest, "lib/extra/index.ts": "index", "lib/extra/new.ts": "new file" };
  given.released.versions[1]["lib/extra/index.ts"] = fileHash("index");
  given.released.versions[2] = hashes(given.latest);
  given.changelog.entries[0].files = ["lib/extra/new.ts"];
  assert.equal(planUpdate(given).state, "current");
  given.sources = { ...old, "lib/extra/index.ts": "index", "lib/core/own.ts": "own" };
  const plan = planUpdate(given);
  assert.equal(plan.state, "ready");
  assert.deepEqual(plan.files.map(file => file.path), ["lib/core/panel.ts", "lib/extra/new.ts"]);
});

test("mixed template ages use each file's base; an edit outside D is irrelevant", () => {
  const given = input({ catalog: [module("extra")] });
  given.latest = { ...latest, "lib/extra/index.ts": "new module" };
  given.sources = { ...old, "lib/extra/index.ts": "new module" };
  given.released.versions[1]["lib/extra/index.ts"] = fileHash("old module");
  given.released.versions[2] = hashes(given.latest);
  given.changelog.entries[0].files.push("lib/extra/index.ts");
  // Changed since recording, but already exactly the target: it is outside D.
  given.records = [{ path: "lib/extra/index.ts", hash: fileHash("old module"), version: 1 }];
  const plan = planUpdate(given);
  assert.equal(plan.state, "ready");
  assert.deepEqual(plan.files.map(file => file.path), ["lib/core/panel.ts"]);
});

test("an owner's edit to a file no fix has changed neither blocks nor counts as pending", () => {
  const given = input();
  given.sources = { ...old, "lib/core/text.ts": "owner's text", "lib/core/panel.ts": "old" };
  const plan = planUpdate(given);
  assert.equal(plan.state, "ready");
  assert.deepEqual(plan.files.map(file => file.path), ["lib/core/panel.ts"]);
  // The same bot with nothing pending is simply current, not blocked.
  given.sources = { ...latest, "lib/core/text.ts": "owner's text" };
  assert.equal(planUpdate(given).state, "current");
});

// A module's dashboard page (ui/<id>.tsx). It moves only while it is the copy the bot was given, and it never blocks.

/**
 * A bot with the `extra` module, one release behind: release 2 changes lib/core's panel, the module's code and its page.
 * `page`: the bot's ui/extra.tsx (undefined: it has none).
 */
function paged(page: string | undefined, records: PlanInput["records"] = []): PlanInput {
  const given = input({ catalog: [module("extra")], records });
  const was = { ...old, "lib/extra/index.ts": "old module", "ui/extra.tsx": "old page" };
  given.latest = { ...latest, "lib/extra/index.ts": "new module", "ui/extra.tsx": "new page" };
  given.released.versions = { 1: hashes(was), 2: hashes(given.latest) };
  given.changelog.entries[0].files = ["lib/core/panel.ts", "lib/extra/index.ts", "ui/extra.tsx"];
  given.sources = { ...old, "bot.ts": "owner bot", "lib/extra/index.ts": "old module", ...(page === undefined ? {} : { "ui/extra.tsx": page }) };
  return given;
}
const moves = (given: PlanInput) => planUpdate(given).files.map(file => [file.path, file.action, file.baseVersion]);
/** What the module's code moves, with or without its page. */
const CODE = [["lib/core/panel.ts", "update", 1], ["lib/extra/index.ts", "update", 1]];
const PAGE_RECORD = { path: "ui/extra.tsx", hash: fileHash("old page"), version: 1 };
const PAGE_RECORDS: PlanInput["records"][] = [[], [PAGE_RECORD]];

test("a module's page the bot left alone moves with the module's code", () => {
  const given = paged("old page");
  const before = structuredClone(given);
  const plan = planUpdate(given);
  assert.equal(plan.state, "ready");
  assert.deepEqual(plan.pending.map(fix => fix.version), [2]);
  assert.deepEqual(moves(given), [...CODE, ["ui/extra.tsx", "update", 1]]);
  assert.deepEqual(plan.files.at(-1), { path: "ui/extra.tsx", action: "update", baseVersion: 1, before: "old page", after: "new page" });
  assert.deepEqual(given, before);
});

test("a page the owner changed never blocks: the module's code updates and the page stays as it is", () => {
  for (const records of PAGE_RECORDS) {
    const given = paged("the owner's page", records);
    assert.equal(planUpdate(given).state, "ready");
    assert.deepEqual(planUpdate(given).pending.map(fix => fix.version), [2]);
    assert.deepEqual(moves(given), CODE);
  }
  // The same kind of edit to the module's code blocks, as it did before pages.
  const given = paged("the owner's page");
  given.sources = { ...given.sources!, "lib/extra/index.ts": "the owner's module" };
  const blocked = planUpdate(given);
  assert.equal(blocked.state, "blocked");
  assert.deepEqual(blocked.files.filter(file => file.action === "edited").map(file => file.path), ["lib/extra/index.ts"]);
  assert.equal(blocked.files.some(file => file.path === "ui/extra.tsx"), false);
});

test("a page the bot deleted or never had is not added automatically; a request adds only the one it never had", () => {
  // A lib/core that can hold pages, and bot.ts as generated (planPages, tests/templates-update-pages.test.ts): what a
  // request needs to add the page and bot.ts's one line.
  const core = { "lib/core/version.ts": `export const CORE_VERSION = ${PAGES_CORE};\n` };
  const able = (records: PlanInput["records"]) => {
    const given = paged(undefined, records);
    given.latest = { ...given.latest, ...core };
    given.released.versions = { 1: { ...given.released.versions[1], ...hashes(core) }, 2: hashes(given.latest) };
    given.sources = { ...given.sources!, ...core, "bot.ts": botTs(["extra"]) };
    return given;
  };
  for (const records of PAGE_RECORDS) {
    for (const given of [paged(undefined, records), able(records)]) {
      const plan = planUpdate(given);
      assert.equal(plan.state, "ready");
      assert.deepEqual(moves(given), CODE, "an automatic plan adds no page");
    }
  }
  // Never had: the request adds it and the export, held for that request (one release with the fixes).
  const never = planUpdate({ ...able([]), pages: true });
  assert.equal(never.state, "held");
  assert.deepEqual(never.files.map(file => [file.path, file.action, file.baseVersion]),
    [["bot.ts", "export", 2], ...CODE, ["ui/extra.tsx", "page", 2]]);
  assert.equal(never.files[0].after, botTs(["extra"], true));
  assert.deepEqual(never.files.at(-1), { path: "ui/extra.tsx", action: "page", baseVersion: 2, after: "new page" });
  assert.deepEqual(never.pages, { add: ["ui/extra.tsx"], botTs: "added", generated: true, skipped: [] });
  // Deleted (a record and no file): it stays deleted, on request too.
  const deleted = planUpdate({ ...able([PAGE_RECORD]), pages: true });
  assert.equal(deleted.state, "ready");
  assert.deepEqual(deleted.files.map(file => [file.path, file.action, file.baseVersion]), CODE);
  assert.deepEqual(deleted.pages?.skipped.map(skip => [skip.path, skip.reason]), [["ui/extra.tsx", "deleted"]]);
  // A lib/core from before pages (none recorded here is version 1): the request reports the page and adds nothing.
  assert.deepEqual(planUpdate({ ...paged(undefined, []), pages: true }).pages?.skipped.map(skip => skip.reason), ["core"]);
});

test("a page that matches no release moves while it is still the copy recorded for the bot", () => {
  const plan = planUpdate(paged("an unlisted page", [{ ...PAGE_RECORD, hash: fileHash("an unlisted page") }]));
  assert.equal(plan.state, "ready");
  assert.deepEqual(plan.files.at(-1), { path: "ui/extra.tsx", action: "update", baseVersion: 1, before: "an unlisted page", after: "new page" });
});

test("a fix to a page alone is pending only for the bot whose copy of the page moves", () => {
  const was: Record<string, string> = { ...old, "lib/extra/index.ts": "module", "ui/extra.tsx": "old page" };
  const given = input({ catalog: [module("extra")], sources: was, latest: { ...was, "ui/extra.tsx": "new page" } });
  given.released.versions = { 1: hashes(was), 2: hashes(given.latest) };
  given.changelog.entries[0].files = ["ui/extra.tsx"];
  const plan = planUpdate(given);
  assert.equal(plan.state, "ready");
  assert.deepEqual(plan.pending.map(fix => fix.version), [2]);
  assert.deepEqual(plan.files, [{ path: "ui/extra.tsx", action: "update", baseVersion: 1, before: "old page", after: "new page" }]);
  // Nothing to do for the bot whose page is its owner's, the bot without the page, and the bot that has the new one.
  const without = { ...was };
  delete without["ui/extra.tsx"];
  for (const sources of [{ ...was, "ui/extra.tsx": "the owner's page" }, without, given.latest]) {
    const none = planUpdate({ ...given, sources });
    assert.deepEqual([none.state, none.files, none.pending], ["current", [], []]);
  }
});

test("a page the templates removed goes from the bot that left it alone, and stays in the bot that changed it", () => {
  const was = { ...old, "lib/extra/index.ts": "old module", "ui/extra.tsx": "old page" };
  const now = { ...old, "lib/extra/index.ts": "new module" };
  const given = input({ catalog: [module("extra")], sources: was, latest: now });
  given.released.versions = { 1: hashes(was), 2: hashes(now) };
  given.changelog.entries[0].files = ["lib/extra/index.ts"];
  const plan = planUpdate(given);
  assert.equal(plan.state, "ready");
  assert.deepEqual(plan.files.map(file => [file.path, file.action, file.baseVersion]), [["lib/extra/index.ts", "update", 1], ["ui/extra.tsx", "removed", 1]]);
  assert.deepEqual(plan.files[1], { path: "ui/extra.tsx", action: "removed", baseVersion: 1, before: "old page" });
  const kept = planUpdate({ ...given, sources: { ...was, "ui/extra.tsx": "the owner's page" } });
  assert.equal(kept.state, "ready");
  assert.deepEqual(kept.files.map(file => file.path), ["lib/extra/index.ts"]);
});

// Code review L8: a release whose only change is a page it removes is pending, so its kind decides.
test("a release that only removes a page is pending for the bot whose copy goes: a normal one holds the update for the owner, a safety one is ready", () => {
  const was = { ...old, "lib/extra/index.ts": "module", "ui/extra.tsx": "old page" };
  const now = { ...old, "lib/extra/index.ts": "module" };
  const given = input({ catalog: [module("extra")], sources: was, latest: now });
  given.released.versions = { 1: hashes(was), 2: hashes(now) };
  given.changelog.entries[0] = { ...given.changelog.entries[0], kind: "normal", files: ["ui/extra.tsx"] };
  const held = planUpdate(given);
  assert.deepEqual([held.state, held.pending.map(fix => fix.version)], ["held", [2]]);
  assert.deepEqual(held.files, [{ path: "ui/extra.tsx", action: "removed", baseVersion: 1, before: "old page" }]);
  given.changelog.entries[0].kind = "safety";
  assert.equal(planUpdate(given).state, "ready");
  // A bot whose page is its owner's keeps it, and nothing is pending for it.
  const kept = planUpdate({ ...given, sources: { ...was, "ui/extra.tsx": "the owner's page" } });
  assert.deepEqual([kept.state, kept.files, kept.pending], ["current", [], []]);
});

test("a page named as a module the bot does not have is the bot's own page", () => {
  const given = paged("old page");
  const sources: Record<string, string> = { ...given.sources! };
  delete sources["lib/extra/index.ts"];
  const plan = planUpdate({ ...given, sources });
  assert.equal(plan.state, "ready");
  assert.deepEqual(plan.files.map(file => file.path), ["lib/core/panel.ts"]);
});
