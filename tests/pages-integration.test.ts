import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import type { BotManifest } from "../src/types.ts";
import { Bots, sourceHash } from "../src/api/bots.ts";
import type { Drafts } from "../src/api/drafts.ts";
import { compilePages, GENERATED_PAGE_HASHES, isGeneratedPage } from "../src/api/pages.ts";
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
  await db.query("insert into users (id, name) values ('page-publisher', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ('pages', 'page-publisher')");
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
  assert.ok(await madeAt("pages"), "release records the first own page without saveDraft");
  assert.deepEqual((await db.query("select source_hash from bot_versions where bot = 'pages'")).rows[0].source_hash, sourceHash(files));
  // Exercise rollback's actual copy, without sending commands or restoring any external workspace.
  (api as any).publish = async () => {};
  (api as any).listVersions = async () => [{ version: 2 }];
  await db.query("update app_bots set page_made_at = null where bot = 'pages'");
  await api.rollback("pages", 1, "owner");
  assert.ok(await madeAt("pages"), "rollback also records a copied own page");
  assert.deepEqual((await versions.get("pages", 2))?.pages, stored?.pages);
  assert.deepEqual((await versions.get("pages", 2))?.manifest, stored?.manifest);
  await versions.release("pages", 2);
  await db.query("update app_bots set page_made_at = null where bot = 'pages'");
  await api.releaseSources("pages", files, { expectedVersion: 2 });
  assert.ok(await madeAt("pages"), "a template update records an own page without saving its sources");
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


const pageMadeMigration = readFileSync(new URL("../migrations/202611111940_bot_page_made.sql", import.meta.url), "utf8");
const historicalGeneratedHashes = ["ea66914f68905f22", "be10f038197b9ee9"];

test("generated Settings pages are recognized from current and historical sources", () => {
  const generated = compilePages({}, {} as BotManifest).pages[0];
  assert.equal(generated.id, "index");
  assert.equal(isGeneratedPage(generated), true);
  for (const sourceHash of historicalGeneratedHashes) assert.ok(GENERATED_PAGE_HASHES.includes(sourceHash));
  for (const sourceHash of GENERATED_PAGE_HASHES) {
    assert.equal(isGeneratedPage({ id: "index", sourceHash }), true);
    assert.equal(isGeneratedPage({ id: "settings", sourceHash }), false);
  }
  assert.equal(isGeneratedPage({ id: "index", sourceHash: "own" }), false);
});

test("the first-page migration stays pinned to the two generated sources stored when it shipped", () => {
  const hashes = [...pageMadeMigration.matchAll(/\('index', '([a-f0-9]+)'\)/g)].map(match => match[1]);
  assert.deepEqual(hashes.sort(), [...historicalGeneratedHashes].sort());
});

test("the first-page backfill takes the earliest own page, leaving generated and missing pages out", async () => {
  await db.query("insert into users (id, name) values ('page-backfill', 'Owner')");
  for (const bot of ["backfill-own", "backfill-generated", "backfill-legacy", "backfill-kept", "backfill-renamed"]) {
    await db.query("insert into app_bots (bot, owner) values ($1, 'page-backfill')", [bot]);
  }
  const generated = { id: "index", sourceHash: historicalGeneratedHashes[1] };
  const version = (bot: string, n: number, pages: unknown, at: string) => db.query(
    "insert into bot_versions (bot, version, script, manifest, pages, created_at) values ($1, $2, '', '{}', $3, $4)", [bot, n, pages === null ? null : JSON.stringify(pages), at]);
  await version("backfill-own", 1, [generated], "2026-11-08T00:00:00Z");
  await version("backfill-own", 2, [{ ...generated, sourceHash: "own-page" }], "2026-11-09T00:00:00Z");
  await version("backfill-own", 3, [{ ...generated, sourceHash: "later-page" }], "2026-11-10T00:00:00Z");
  await version("backfill-generated", 2, [{ ...generated, sourceHash: "ea66914f68905f22" }], "2026-11-08T00:01:00Z");
  await version("backfill-generated", 1, [generated], "2026-11-08T00:00:00Z");
  await version("backfill-legacy", 1, null, "2026-11-08T00:00:00Z");
  await version("backfill-kept", 1, [{ ...generated, sourceHash: "own" }], "2026-11-09T00:00:00Z");
  await version("backfill-renamed", 1, [{ ...generated, id: "settings" }], "2026-11-10T00:00:00Z");
  await db.query("update app_bots set page_made_at = '2026-11-08T12:00:00Z' where bot = 'backfill-kept'");
  await db.query("begin;" + pageMadeMigration.slice(pageMadeMigration.indexOf("create temp table"), pageMadeMigration.indexOf("alter table"))
    + pageMadeMigration.slice(pageMadeMigration.indexOf("update app_bots")) + "commit;");
  const { rows } = await db.query("select bot, page_made_at from app_bots where owner = 'page-backfill' order by bot");
  assert.deepEqual(rows.map(row => [row.bot, row.page_made_at?.toISOString() ?? null]), [
    ["backfill-generated", null], ["backfill-kept", "2026-11-08T12:00:00.000Z"], ["backfill-legacy", null],
    ["backfill-own", "2026-11-09T00:00:00.000Z"], ["backfill-renamed", "2026-11-10T00:00:00.000Z"],
  ]);
});

const madeAt = async (bot: string) => (await db.query("select page_made_at from app_bots where bot = $1", [bot])).rows[0].page_made_at?.toISOString() ?? null;

test("stored versions record only own pages and preserve the first page's date", async () => {
  await db.query("insert into users (id, name) values ('page-version-owner', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ('page-version', 'page-version-owner')");
  const versions = new Versions(db);
  const generated = compilePages({}, {}).pages[0];
  await versions.create("page-version", "", {});
  await versions.create("page-version", "", {}, { pages: [] });
  await versions.create("page-version", "", {}, { pages: [generated, ...GENERATED_PAGE_HASHES.map(sourceHash => ({ ...generated, sourceHash }))], label: "settings" });
  assert.equal(await madeAt("page-version"), null, "missing and generated pages do not count");
  const own = { ...generated, sourceHash: "own" };
  await assert.rejects(versions.create("page-version", "", {}, { pages: [own], label: "settings" }), /duplicate key/);
  assert.equal(await madeAt("page-version"), null, "a rejected version does not count");
  await versions.create("page-version", "", {}, { pages: [generated, own] });
  assert.ok(await madeAt("page-version"));
  await db.query("update app_bots set page_made_at = '2026-11-08T00:00:00Z' where bot = 'page-version'");
  await versions.create("page-version", "", {}, { pages: [{ ...generated, id: "settings" }] });
  await versions.create("page-version", "", {}, { pages: [generated] });
  assert.equal(await madeAt("page-version"), "2026-11-08T00:00:00.000Z");
});

test("saveDraft records a first own page only on an accepted save and never moves it", async () => {
  const api = bots();
  await db.query("insert into users (id, name) values ('page-saver', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ('page-saved', 'page-saver')");
  const save = (sources: Record<string, string>, seq: number) => api.saveDraft("page-saved", sources, { id: `snapshot-${seq}`, seq });
  await save({ "bot.ts": code }, 2);
  assert.equal(await madeAt("page-saved"), null, "generated Settings isn't an own page");
  assert.equal((await save(files, 1)).saved, false);
  assert.equal(await madeAt("page-saved"), null, "a stale snapshot wasn't saved");
  await save(files, 3);
  assert.ok(await madeAt("page-saved"));
  // An old time makes moving it detectable without a wall-clock wait.
  await db.query("update app_bots set page_made_at = '2026-11-08T00:00:00Z' where bot = 'page-saved'");
  await save({ ...files, "ui/stats.tsx": page }, 4);
  await save({ "bot.ts": code }, 5);
  assert.equal(await madeAt("page-saved"), "2026-11-08T00:00:00.000Z");
});

test("preview pageBuild records draft-only pages once, including preview_ui's supplied draft, and a failed write leaves the read working", async t => {
  const api = bots();
  await db.query("insert into users (id, name) values ('page-preview-owner', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ('page-preview', 'page-preview-owner'), ('page-preview-failed', 'page-preview-owner')");
  let draft = { files: { "bot.ts": code } as Record<string, string>, problems: [], ignored: [] };
  const build = { ok: true as const, manifest: {}, script: "", pages: [], handlers: [], warnings: [] };
  (api as any).deps.drafts.read = async () => draft;
  (api as any).configGuildChoices = async () => ({ guilds: [{ id: "100000000000000001", name: "Test" }] });
  api.bundle = async () => build;
  const preview = (bot = "page-preview") => api.pageBuild("page-preview-owner", bot, true, null);
  await preview();
  assert.equal(await madeAt("page-preview"), null);
  draft = { ...draft, files };
  await preview();
  assert.ok(await madeAt("page-preview"));
  await db.query("update app_bots set page_made_at = '2026-11-08T00:00:00Z' where bot = 'page-preview'");
  let writes = 0;
  (api as any).deps.db = { query: async (sql: string, values: unknown[]) => {
    if (sql.startsWith("update app_bots set page_made_at")) { writes++; throw new Error("page timestamp unavailable"); }
    return db.query(sql, values);
  } };
  const logged = t.mock.method(console, "error", () => {});
  await preview();
  assert.equal(writes, 0, "the known timestamp skips the write");
  assert.equal(await madeAt("page-preview"), "2026-11-08T00:00:00.000Z");
  const result = await api.pageBuild("page-preview-owner", "page-preview-failed", true, null, { draft, build });
  assert.equal(result.guild.name, "Test");
  assert.equal(writes, 1);
  assert.equal(JSON.parse(String(logged.mock.calls[0].arguments[0])).type, "bot_page_made_failed");
  assert.equal(await madeAt("page-preview-failed"), null);
  (api as any).deps.db = db;
  await api.pageBuild("page-preview-owner", "page-preview-failed", true, null, { draft, build });
  assert.ok(await madeAt("page-preview-failed"), "a later read retries the failed write");
});
