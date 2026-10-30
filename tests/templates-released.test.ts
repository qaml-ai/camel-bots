// Release guards use only checked-in files, so they run without git or a database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentRelease, writeReleases } from "../scripts/templates-released.ts";
import { readCatalog, templateFiles } from "../src/templates/assemble.ts";
import { readChangelog, templatesVersion } from "../src/templates/changelog.ts";
import { fileHash } from "../src/templates/record.ts";
import { fileVersions, fixesBetween, latestOf, readReleased, releasedMatch, type Released } from "../src/templates/released.ts";

const update = "Template files need a new release: add the next changelog entry, then run npm run templates:released -- --current.";

const latest = templatesVersion();
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

test("the newest release contains exactly the current template files and hashes", () => {
  let released!: Released;
  assert.doesNotThrow(() => { released = readReleased(); }, update);
  const current: Record<string, string> = {};
  for (const id of ["core", ...readCatalog().filter(entry => entry.kind === "module").map(entry => entry.id)]) {
    for (const [path, content] of Object.entries(templateFiles(id))) current[path] = fileHash(content);
  }
  const latest = latestOf(released);
  const different = [...new Set([...Object.keys(current), ...Object.keys(latest)])]
    .filter(path => current[path] !== latest[path]).sort();
  assert.deepEqual(different, [], update);
});

test("each changelog entry lists exactly the files changed or added in its release", () => {
  const released = readReleased();
  for (const entry of readChangelog().entries) {
    const before = released.versions[entry.version - 1], after = released.versions[entry.version];
    const changed = Object.keys(after).filter(path => before[path] !== after[path]).sort();
    assert.deepEqual([...entry.files].sort(), changed, `Changelog version ${entry.version} must list every changed or added file, and only those files`);
  }
});

test("releasedMatch recognizes old and current copies, unchanged files, and exact edits", () => {
  const released = readReleased();
  const panel = "lib/core/panel.ts";
  const oldPanel = readFileSync(new URL("./fixtures/templates-v1/lib/core/panel.ts.txt", import.meta.url), "utf8");
  const core = templateFiles("core");
  assert.deepEqual(releasedMatch(released, panel, oldPanel), { versions: [1, 2, 3] });
  assert.equal(releasedMatch(released, panel, core[panel]).versions.at(-1), latest);
  assert.deepEqual(releasedMatch(released, "lib/core/text.ts", core["lib/core/text.ts"]), { versions: upTo(latest) });
  assert.deepEqual(releasedMatch(released, panel, `${core[panel]} `), { versions: [] });
  assert.deepEqual(releasedMatch(released, panel, core[panel].replace(/\n/g, "\r\n")), { versions: [] });
  assert.deepEqual(releasedMatch(released, "lib/core/absent.ts", oldPanel), { versions: [] });
});

test("release lookups return ordered file versions, the newest map, and later fixes", () => {
  const released = readReleased(), changelog = readChangelog();
  assert.deepEqual(fileVersions(released, "lib/core/panel.ts"), upTo(latest));
  assert.deepEqual(fileVersions(released, "lib/core/absent.ts"), []);
  assert.equal(latestOf(released), released.versions[templatesVersion()]);
  assert.deepEqual(fixesBetween(changelog, 1), changelog.entries);
  assert.deepEqual(fixesBetween(changelog, 2).map(entry => entry.version), upTo(latest).slice(2));
  assert.deepEqual(fixesBetween(changelog, latest), []);

  const path = "lib/core/example.ts", hash = fileHash("// Example.\n");
  const removed: Released = { versions: { 1: {}, 2: { [path]: hash }, 3: {} } };
  assert.deepEqual(fileVersions(removed, path), [2]);
  assert.deepEqual(releasedMatch(removed, path, "// Example.\n"), { versions: [2] });
  assert.equal(latestOf(removed), removed.versions[3]);
});

test("readReleased rejects gaps, extra versions, invalid maps and bad hashes", t => {
  const dir = mkdtempSync(join(tmpdir(), "templates-released-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = "lib/core/example.ts", content = "// Example.\n", hash = fileHash(content);
  mkdirSync(join(dir, "lib", "core"), { recursive: true });
  writeFileSync(join(dir, path), content);
  writeFileSync(join(dir, "changelog.json"), JSON.stringify({ baseline: 1, entries: [
    { version: 2, kind: "normal", files: [path], data: false, summary: "The example works." },
  ] }));
  const valid: Released = { versions: { 1: { [path]: hash }, 2: { [path]: hash } } };
  const write = (value: unknown) => writeFileSync(join(dir, "released.json"), JSON.stringify(value));
  write(valid);
  assert.deepEqual(readReleased(dir), valid);
  for (const versions of [{ 2: valid.versions[2] }, { 1: valid.versions[1], 3: valid.versions[2] }, { ...valid.versions, 3: {} }]) {
    write({ versions });
    assert.throws(() => readReleased(dir), /versions 1\.\.2 with none missing/);
  }
  for (const bad of [null, [], {}, { versions: [] }, { versions: { 1: [], 2: {} } }]) {
    write(bad);
    assert.throws(() => readReleased(dir), /versions object|file map/);
  }
  for (const badHash of ["a".repeat(63), "a".repeat(65), "g".repeat(64), 42, null]) {
    write({ versions: { ...valid.versions, 2: { [path]: badHash } } });
    assert.throws(() => readReleased(dir), /hash must be 64 hex characters/);
  }
  write({ versions: { ...valid.versions, 2: { [path]: hash.toUpperCase() } } });
  assert.deepEqual(releasedMatch(readReleased(dir), path, content), { versions: [1, 2] });
  write({ versions: { ...valid.versions, 2: { "lib/core/../example.ts": hash } } });
  assert.throws(() => readReleased(dir), /bot-relative lib\/ path/);
});

test("the generator keeps released maps unless forced and writes sorted JSON", t => {
  const dir = mkdtempSync(join(tmpdir(), "templates-released-script-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = "lib/core/a.ts", z = "lib/core/z.ts";
  const first = { [z]: fileHash("Last.\n"), [a]: fileHash("First.\n") };
  const path = writeReleases({ 1: first }, { dir });
  const before = readFileSync(path, "utf8");
  assert.equal(before, `${JSON.stringify({ versions: { 1: { [a]: first[a], [z]: first[z] } } }, null, 2)}\n`);
  writeReleases({ 1: first }, { dir });
  assert.equal(readFileSync(path, "utf8"), before);
  const changed = { ...first, [a]: fileHash("Changed.\n") };
  assert.throws(() => writeReleases({ 1: changed, 2: changed }, { dir }), /already released.*--force/);
  assert.equal(readFileSync(path, "utf8"), before);
  writeReleases({ 2: changed }, { dir });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { versions: { 1: first, 2: changed } });
  writeReleases({ 1: changed }, { dir, force: true });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).versions[1], changed);

  // Offered status does not affect what is recorded; templateFiles decides the extensions and recursion.
  mkdirSync(join(dir, "catalog"));
  mkdirSync(join(dir, "lib", "hidden", "nested"), { recursive: true });
  mkdirSync(join(dir, "lib", "core"), { recursive: true });
  writeFileSync(join(dir, "catalog", "hidden.json"), JSON.stringify({ id: "hidden", kind: "module", needs: [], offered: false }));
  writeFileSync(join(dir, "lib", "core", "README.md"), "Core.\r\n");
  writeFileSync(join(dir, "lib", "hidden", "nested", "data.json"), "{}\n");
  writeFileSync(join(dir, "lib", "hidden", "nested", "skip.txt"), "Not copied.\n");
  assert.deepEqual(currentRelease(dir), {
    "lib/core/README.md": fileHash("Core.\r\n"),
    "lib/hidden/nested/data.json": fileHash("{}\n"),
  });
});
