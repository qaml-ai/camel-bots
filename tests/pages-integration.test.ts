import assert from "node:assert/strict";
import { test } from "node:test";
import { Bots, sourceHash } from "../src/api/bots.ts";
import type { Drafts } from "../src/api/drafts.ts";
import { compilePages } from "../src/api/pages.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { Versions } from "../src/app/versions.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const executor = new V8Exec({ prespawn: 1 });
test.after(() => executor.close());
const page = 'import { Page, Text, bot, config } from "@camel/ui"; export default (<Page title={config.title}><Text>{bot.data("stats").count}</Text></Page>);';
const code = `export default { async message() {} };
export const manifest = { config: { title: { type: "text", label: "Title", default: "Stats" } } };
export const ui = {
 data: { stats: { async run() { return { count: 1 }; } } },
 methods: { join: { access: "member", async run() { return null; } }, leave: { access: "member", async run() { return null; } } }
};`;
const files = { "bot.ts": code, "ui/index.tsx": page };

function bots() {
  return new Bots({ db, pool: executor, rest: {}, drafts: { withReleaseSnapshot: async (...args: Parameters<Drafts["withReleaseSnapshot"]>) => args[3](async () => "snapshot"), restore: async () => 1 }, versions: new Versions(db) } as any);
}

test("check and preview bundle share page compilation and member warnings; release stores the same trees", async () => {
  const api = bots();
  const checked = await api.checkDraft({ files, problems: [], ignored: [] });
  assert.equal(checked.ok, true, JSON.stringify(checked.problems));
  assert.equal(checked.pages?.length, 1);
  assert.equal(checked.warnings?.filter(warning => warning.includes("members can call this")).length, 2);
  assert.ok(checked.warnings?.some(warning => warning.includes("ui/index.tsx")));
  const preview = await api.bundle("pages", files);
  assert.ok(preview.ok);
  assert.deepEqual(preview.pages, checked.pages);
  let current = files;
  (api as any).deps.drafts.read = async () => ({ files: current, problems: [], ignored: [] });
  const firstPreview = await (api as any).previewConfigDeclaration("pages", 1);
  current = { ...files, "ui/index.tsx": page + "\n" };
  const editedPreview = await (api as any).previewConfigDeclaration("pages", 1);
  assert.notEqual(editedPreview.version, firstPreview.version);
  assert.equal(editedPreview.sourceHash, sourceHash(current));
  const released = await (api as any).prepareRelease("pages", files, {});
  const versions = new Versions(db);
  const stored = await versions.get("pages", released.version);
  assert.deepEqual(stored?.pages, checked.pages);
  assert.deepEqual((await db.query("select source_hash from bot_versions where bot = 'pages'")).rows[0].source_hash, sourceHash(files));
  // Exercise rollback's actual copy, without sending commands or restoring any external workspace.
  (api as any).publish = async () => {};
  (api as any).listVersions = async () => [{ version: 2 }];
  await api.rollback("pages", 1, "owner");
  assert.deepEqual((await versions.get("pages", 2))?.pages, stored?.pages);
  assert.deepEqual((await versions.get("pages", 2))?.manifest, stored?.manifest);
  await versions.create("legacy-pages", stored!.script, stored!.manifest, { snapshot: "legacy" });
  await api.rollback("legacy-pages", 1, "owner");
  assert.equal((await versions.get("legacy-pages", 2))?.pages, undefined);
});

test("invalid pages block check, preview and release before pinning; backend types exclude JSX", async () => {
  const api = bots();
  const broken = { ...files, "ui/index.tsx": page.replace('"stats"', '"missing"') };
  const checked = await api.checkDraft({ files: broken, problems: [], ignored: [] });
  assert.equal(checked.ok, false);
  assert.equal(checked.problems[0].file, "ui/index.tsx");
  assert.equal((checked.problems[0] as { line?: number }).line, 1);
  assert.match(checked.problems[0].message, /missing/);
  assert.equal((await api.bundle("bad-pages", broken)).ok, false);
  await assert.rejects((api as any).prepareRelease("bad-pages", broken, {}), /draft has .*problem/);
  assert.equal((await db.query("select * from bot_versions where bot = 'bad-pages'")).rows.length, 0);
});

test("page-only edits invalidate source hashes; notes do not", () => {
  assert.notEqual(sourceHash(files), sourceHash({ ...files, "ui/index.tsx": page + "\n" }));
  assert.equal(sourceHash(files), sourceHash({ ...files, "NOTES.md": "notes" }));
});

test("no pages gets Settings; absent ui exports reject names; the collection enforces page count", () => {
  const generated = compilePages({}, {});
  assert.deepEqual(generated.problems, []);
  assert.equal(generated.pages[0].id, "index");
  assert.equal(generated.pages[0].access, "guildAdmin");
  assert.equal(generated.pages[0].root.c?.[0] && "t" in generated.pages[0].root.c[0] && generated.pages[0].root.c[0].t, "Settings");
  assert.ok(compilePages({ "ui/index.tsx": page }, {}).problems.length);
  assert.match(compilePages(Object.fromEntries(Array.from({ length: 11 }, (_, n) => [`ui/p${n}.tsx`, page])), {}).problems[0].message, /at most 10/);
});
