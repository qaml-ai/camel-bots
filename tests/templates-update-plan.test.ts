import { test } from "node:test";
import assert from "node:assert/strict";
import { planUpdate, autoUpdatesFromEnv, type PlanInput } from "../src/templates/update.ts";
import { fileHash } from "../src/templates/record.ts";
import type { CatalogEntry } from "../src/templates/assemble.ts";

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
