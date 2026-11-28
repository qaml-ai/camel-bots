import assert from "node:assert/strict";
import { existsSync as hostExistsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { posix } from "node:path";
import { test } from "node:test";

// Generate exactly the assets Wrangler bundles, then give the template readers the same node:fs alias.
// This file runs in its own test process; removing the hook after imports leaves other imports alone.
await import("../scripts/generate-worker-assets.ts");
const shimUrl = new URL("../cloudflare-worker/src/aws-empty-shim.ts", import.meta.url).href;
const templateModulesUrl = new URL("../src/templates/", import.meta.url).href;
const aliasedReaders = new Set<string>();
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "node:fs" && context.parentURL?.startsWith(templateModulesUrl)) {
      aliasedReaders.add(context.parentURL);
      return { shortCircuit: true, url: shimUrl };
    }
    return nextResolve(specifier, context);
  },
});
const { readChangelog, templatesVersion } = await import("../src/templates/changelog.ts");
const { readReleased } = await import("../src/templates/released.ts");
const { readReleasedUi } = await import("../src/templates/released-ui.ts");
const { templateSource } = await import("../src/templates/assemble.ts");
const shim = await import(shimUrl);
hooks.deregister();

const readSourceJson = (name: string): unknown => JSON.parse(readFileSync(new URL(`../templates/${name}`, import.meta.url), "utf8"));
const disklessTemplates = "/__camel_worker_without_filesystem__/templates";

test("Worker template readers load the released metadata through the embedded filesystem", () => {
  assert.equal(hostExistsSync(disklessTemplates), false, "the readers must not depend on a real templates directory");
  for (const name of ["changelog.ts", "released.ts", "released-ui.ts", "assemble.ts"]) {
    assert.ok(aliasedReaders.has(new URL(name, templateModulesUrl).href), `${name} must use the Worker filesystem shim`);
  }

  const changelog = readChangelog(disklessTemplates);
  assert.deepEqual(changelog, readSourceJson("changelog.json"));
  assert.equal(templatesVersion(disklessTemplates), changelog.entries.at(-1)?.version ?? changelog.baseline);
  assert.deepEqual(readReleased(disklessTemplates), readSourceJson("released.json"));
  assert.deepEqual(readReleasedUi(disklessTemplates), readSourceJson("released-ui.json"));

  // Default paths also work, as used by TemplateUpdates and OwnerNotices in the deployed Worker.
  assert.deepEqual(readChangelog(), changelog);
  assert.equal(templatesVersion(), templatesVersion(disklessTemplates));
  assert.deepEqual(readReleased(), readReleased(disklessTemplates));
  assert.deepEqual(readReleasedUi(), readReleasedUi(disklessTemplates));
});

test("Worker embedded template paths pass the newest changelog's existence and file checks", () => {
  const newest = readChangelog(disklessTemplates).entries.at(-1)!;
  assert.ok(newest.files.length > 0);
  for (const path of newest.files) {
    const source = posix.join(disklessTemplates, templateSource(path));
    assert.equal(shim.existsSync(source), true, path);
    assert.equal(shim.statSync(source).isFile(), true, path);
    assert.equal(shim.statSync(source).isDirectory(), false, path);
  }
});

test("Worker template filesystem rejects assets that were not embedded", () => {
  const absent = posix.join(disklessTemplates, "lib/does-not-exist/index.ts");
  assert.equal(shim.existsSync(absent), false);
  assert.throws(() => shim.statSync(absent), { code: "ENOENT" });
  assert.throws(() => shim.readFileSync(absent, "utf8"), { code: "ENOENT" });
});
