// Real release and rollback checks, with Postgres and camelRun's source API faked at its HTTP boundary.
import { test, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Agents } from "@camelai/run";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import { Drafts } from "../src/api/drafts.ts";
import { Versions } from "../src/app/versions.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { builds, BUNDLE_LIMITS } from "../src/runtime/build.ts";
import { assembleTemplate, TEMPLATES, templateFiles } from "../src/templates/assemble.ts";
import { readChangelog, templatesVersion, type Changelog } from "../src/templates/changelog.ts";
import { latestOf, readReleased, type Released } from "../src/templates/released.ts";
import { fileHash, readCopies, recordCopies } from "../src/templates/record.ts";
import { TemplateUpdates, type TemplateUpdatesOptions } from "../src/templates/update.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { IDS, lastMessage, TemplateRig, textOf } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built";
const pool = new V8Exec({ prespawn: 0 });
after(async () => { pool.close(); await builds.close(); });
const options = { skip, timeout: 120_000 };
const PANEL = "lib/core/panel.ts";
const OWNER = "template-update-owner";
const BOT = "template-update-bot";
const V1_FIXTURES = new URL("./fixtures/templates-v1/", import.meta.url);
const v1Paths = readdirSync(V1_FIXTURES, { recursive: true, encoding: "utf8" }).filter(path => path.endsWith(".txt")).map(path => path.slice(0, -4)).sort();

async function v1(modules: string[] = []) {
  const { files } = await assembleTemplate(modules);
  for (const path of v1Paths) {
    if (Object.hasOwn(files, path)) files[path] = readFileSync(new URL(`${path}.txt`, V1_FIXTURES), "utf8");
  }
  return files;
}

type Config = Pick<TemplateUpdatesOptions, "dir" | "changelog" | "released" | "workers">;
async function rig(t: TestContext, input: { files?: Record<string, string>; originals?: Record<string, string>; recorded?: boolean; config?: Config } = {}) {
  const { pool: makePool } = await testDatabase();
  const db = makePool();
  const camel = await fakeCamelRun();
  t.after(async () => { await camel.close(); });
  const drafts = new Drafts(db, new Agents({ apiKey: camel.apiKey, url: camel.url, fetch: camel.fetch }).runtime, bot => `bot-${bot}`);
  const versions = new Versions(db);
  const publication: { after?: () => Promise<void> } = {};
  const bots = new Bots({
    db, drafts, versions, pool, admin: {} as BotsDeps["admin"], dispatcher: {} as BotsDeps["dispatcher"], rest: {} as BotsDeps["rest"],
    release: async (bot, version, base) => { await versions.release(bot, version, db, base); await publication.after?.(); },
  });
  await db.query("insert into users (id, name) values ($1, 'Owner')", [OWNER]);
  const env = { TEMPLATE_AUTO_UPDATES: "on" };
  const makeService = (extra: Partial<TemplateUpdatesOptions> = {}) => new TemplateUpdates({ db, bots, drafts, versions, env, ...input.config, ...extra });
  async function save(bot: string, files: Record<string, string>) {
    const volume = await drafts.volume(bot);
    const snapshot = camel.snapshot(volume.id, files);
    const seq = await drafts.restore(bot, snapshot);
    await bots.saveDraft(bot, files, { id: snapshot, seq });
    return volume;
  }
  async function add(bot: string, files: Record<string, string>, recorded = false) {
    await db.query("insert into discord_bots (bot, name) values ($1, $1)", [bot]);
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, OWNER]);
    const volume = await save(bot, files);
    await bots.release(bot, undefined, OWNER);
    if (recorded) await recordCopies(db, bot, input.originals ?? files, Object.keys(input.originals ?? files), 1);
    return volume;
  }
  const files = input.files ?? await v1();
  const volume = await add(BOT, files, input.recorded);
  const service = makeService();
  const live = async () => (await versions.releasedMetadata(BOT))!.version;
  const liveFiles = async () => (await drafts.version(BOT, await live()))!;
  const rows = async () => (await db.query("select * from template_updates where bot = $1 order by id", [BOT])).rows;
  const counts = async () => (await db.query("select (select count(*) from bot_versions) as versions, (select count(*) from template_updates) as updates")).rows[0];
  return { db, camel, drafts, versions, bots, publication, volume, files, service, makeService, env, save, add, live, liveFiles, rows, counts };
}

/** Synthetic release, on a real templates tree, so the normal bundle and typecheck still run. */
function synthetic(changes: Record<string, string>, kind: "safety" | "normal" = "safety", data = false): Config {
  const dir = tempDir();
  cpSync(TEMPLATES, dir, { recursive: true });
  const before = latestOf(readReleased());
  const target = { ...before };
  for (const [path, content] of Object.entries(changes)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
    target[path] = fileHash(content);
  }
  const changelog: Changelog = { baseline: 1, entries: [{ version: 2, kind, data, files: Object.keys(changes), summary: "Update these template files." }] };
  const released: Released = { versions: { 1: before, 2: target } };
  return { dir, changelog, released };
}

for (const recorded of [true, false]) test(`automatic safety update uses ${recorded ? "recorded originals" : "released hashes for a legacy bot"}`, options, async t => {
  const w = await rig(t, { recorded });
  const before = await w.liveFiles();
  const result = await w.service.sweep();
  assert.equal(result[0].status, "applied");
  assert.equal(await w.live(), 2);
  const after = await w.liveFiles();
  const current = templateFiles("core"), target = latestOf(readReleased());
  const changed = Object.keys(current).filter(path => !Object.hasOwn(before, path) || fileHash(before[path]) !== target[path]);
  assert.ok(changed.includes(PANEL));
  assert.deepEqual(after, { ...before, ...current });
  assert.deepEqual((await w.drafts.saved(BOT)).files, after);
  assert.deepEqual((await w.drafts.read(BOT)).files, after);
  assert.equal(await w.drafts.unsaved(BOT), false);
  const copies = await readCopies(w.db, BOT);
  for (const path of changed) {
    const copy = copies.find(file => file.path === path)!;
    assert.ok(copy, path);
    assert.equal(copy.hash, target[path], path);
    assert.equal(copy.version, templatesVersion(), path);
  }
  assert.equal((await w.rows())[0].notified_at, null);
  await w.service.sweep();
  assert.equal(await w.live(), 2);
  assert.equal((await w.rows()).length, 1);
});

test("the /settings fix denies a non-staff press only after a legacy bot is updated", options, async t => {
  const w = await rig(t, { files: await v1(["helpdesk"]) });
  const runtime = await TemplateRig.start(await w.liveFiles(), pool);
  t.after(() => runtime.close());
  const messageId = runtime.lastMessageId(await runtime.command("settings"));
  const click = () => runtime.click("core:s:ask:core:timezone", { messageId, user: { id: IDS.bo, name: "Bo" }, modal: "core-value", fields: { value: "new york" } });
  const before = await click();
  assert.equal(before.outcome.ok, true, before.outcome.error);
  assert.ok(before.actions.some(action => action.type === "edit"));
  assert.match(JSON.stringify(runtime.query("select * from core_settings")), /America\/New_York/);
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).status, "applied");
  await runtime.update(await w.liveFiles());
  const settings = runtime.query("select * from core_settings");
  const after = await click();
  assert.equal(after.outcome.ok, true, after.outcome.error);
  assert.equal(textOf(lastMessage(after)), "Only people with Manage Server can change these settings.");
  assert.deepEqual(after.actions.map(action => action.type), ["reply"]);
  assert.deepEqual(runtime.query("select * from core_settings"), settings);
});

test("all v1 fixtures are recognized; the character normal fix holds the safety fixes until requested", options, async t => {
  const w = await rig(t, { files: await v1(["helpdesk", "character"]) });
  const plan = await w.service.plan(BOT);
  assert.deepEqual(plan.files.map(file => file.path), v1Paths);
  assert.ok(plan.files.every(file => file.action === "update"));
  assert.deepEqual(plan.pending.map(fix => fix.version), readChangelog().entries.map(fix => fix.version));
  assert.equal(plan.state, "held");
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).status, "held");
  assert.equal(await w.live(), 1);
  assert.equal((await w.rows())[0].notified_at, null);
  assert.equal((await w.service.apply(BOT, { mode: "request", user: OWNER })).status, "applied");
  const files = await w.liveFiles();
  for (const fix of readChangelog().entries) for (const path of fix.files) assert.equal(files[path], readFileSync(join(TEMPLATES, path), "utf8"));
});

test("an edited file blocks the whole move and the preview compares the owner's text to the template", options, async t => {
  const originals = await v1();
  const files = { ...originals, [PANEL]: `${originals[PANEL]}\n// Owner's change\n` };
  const w = await rig(t, { files, originals, recorded: true });
  const counts = await w.counts();
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).status, "blocked");
  assert.equal(await w.live(), 1);
  assert.equal((await w.counts()).versions, counts.versions);
  assert.deepEqual(await w.liveFiles(), files);
  const preview = await w.service.preview(BOT);
  const panel = preview.files.find(file => file.path === PANEL)!;
  assert.ok(panel);
  assert.equal(panel.manualMerge, true);
  assert.match(panel.preview, /--- owner\/lib\/core\/panel.ts/);
  assert.ok(preview.files.reduce((n, file) => n + file.preview.length, 0) <= 16_000);
  await w.service.sweep();
  assert.equal((await w.rows()).length, 1);
});

test("a two-file fix with one edit applies neither file", options, async t => {
  const { files: originals } = await assembleTemplate([]);
  const text = "lib/core/text.ts";
  const config = synthetic({ [PANEL]: `${originals[PANEL]}\n// fixed\n`, [text]: `${originals[text]}\n// fixed\n` });
  const files = { ...originals, [text]: `${originals[text]}\n// Owner's text\n` };
  const w = await rig(t, { files, originals, recorded: true, config });
  const result = await w.service.apply(BOT, { mode: "request", user: OWNER });
  assert.equal(result.status, "blocked");
  assert.deepEqual(result.row?.detail.edited, [text]);
  assert.deepEqual(await w.liveFiles(), files);
  assert.equal(await w.live(), 1);
});

test("a missing original is blocked; a file added since the base is recorded and released", options, async t => {
  const { files } = await assembleTemplate([]);
  const path = "lib/core/new.ts";
  const config = synthetic({ [path]: "export const added = true;\n" });
  const w = await rig(t, { files, config });
  const plan = await w.service.plan(BOT);
  assert.equal(plan.state, "ready");
  assert.deepEqual(plan.files.map(file => ({ path: file.path, action: file.action })), [{ path, action: "add" }]);
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).status, "applied");
  assert.equal((await w.liveFiles())[path], "export const added = true;\n");
  assert.ok((await readCopies(w.db, BOT)).some(copy => copy.path === path));
  // A copy deleted by its owner is theirs once no fix has changed it since: nothing is pending, so nothing happens.
  await w.save(BOT, files);
  await w.bots.release(BOT, undefined, OWNER);
  const deleted = await w.service.apply(BOT, { mode: "request", user: OWNER });
  assert.equal(deleted.status, "nothing");
  assert.equal((await w.liveFiles())[path], undefined);
});

test("a failed bundle is recorded once, and a request can retry it", options, async t => {
  const w = await rig(t);
  const original = w.bots.bundle.bind(w.bots);
  let checked = 0;
  w.bots.bundle = async () => { checked++; return { ok: false, problems: [{ message: "Injected bundle failure" }] }; };
  const counts = await w.counts();
  const failed = await w.service.apply(BOT, { mode: "auto" });
  assert.equal(failed.status, "failed");
  assert.match(failed.reason, /Injected bundle failure/);
  assert.equal(await w.live(), 1);
  assert.equal((await w.counts()).versions, counts.versions);
  await w.service.sweep();
  assert.equal(checked, 1);
  assert.equal((await w.rows()).length, 1);
  w.bots.bundle = original;
  assert.equal((await w.service.apply(BOT, { mode: "request", user: OWNER })).status, "applied");
});

test("a real type error in the target leaves the released version and draft unchanged", options, async t => {
  const { files } = await assembleTemplate([]);
  const config = synthetic({ [PANEL]: `${files[PANEL]}\nconst broken: number = 'text';\n` });
  const w = await rig(t, { files, config });
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).status, "failed");
  assert.equal(await w.live(), 1);
  assert.equal((await w.counts()).versions, "1");
  assert.deepEqual((await w.drafts.read(BOT)).files, files);
});

test("undo goes through rollback, restores the old sources, and sticks across sweeps", options, async t => {
  const w = await rig(t, { recorded: true });
  await w.service.apply(BOT, { mode: "auto" });
  const last = await w.service.lastUpdate(BOT);
  assert.deepEqual({ ...last, date: undefined }, { date: undefined, from: 1, to: 2, canUndo: true });
  assert.ok(last?.date instanceof Date);
  const undone = await w.service.undo(BOT, OWNER);
  assert.equal(undone.version, 3);
  assert.equal(undone.restoredVersion, 1);
  assert.equal(await w.service.lastUpdate(BOT), null);
  assert.deepEqual(await w.liveFiles(), w.files);
  assert.deepEqual((await w.drafts.saved(BOT)).files, w.files);
  assert.deepEqual((await w.drafts.read(BOT)).files, w.files);
  assert.equal((await w.rows())[0].status, "undone");
  assert.ok((await w.rows())[0].undone_at);
  assert.equal((await w.db.query("select rolled_back_from from bot_versions where bot = $1 and version = 3", [BOT])).rows[0].rolled_back_from, 1);
  await w.service.sweep();
  assert.equal(await w.live(), 3);
  assert.equal((await w.rows()).length, 1);
  assert.equal((await w.service.plan(BOT)).state, "ready", "original hashes were restored for the next target");
});

test("undo refuses after another release, and refuses an owner's dirty draft", options, async t => {
  const w = await rig(t);
  await w.service.apply(BOT, { mode: "auto" });
  await w.volume.write("NOTES.md", "Work in progress");
  assert.equal((await w.service.lastUpdate(BOT))?.canUndo, false);
  await assert.rejects(w.service.undo(BOT, OWNER), /draft is in progress/);
  await w.save(BOT, { ...await w.liveFiles(), "NOTES.md": "Saved notes since the update" });
  await assert.rejects(w.service.undo(BOT, OWNER), /draft is in progress/);
  assert.equal((await w.drafts.saved(BOT)).files["NOTES.md"], "Saved notes since the update");
  await w.save(BOT, await w.liveFiles());
  await w.bots.release(BOT, undefined, OWNER);
  assert.equal((await w.service.lastUpdate(BOT))?.canUndo, false);
  await assert.rejects(w.service.undo(BOT, OWNER), /published since; roll back from the versions list instead/);
  assert.equal((await w.rows())[0].status, "applied");
});

for (const kind of ["unsaved", "saved", "notes"] as const) test(`${kind} draft changes wait without being touched and are retried when clean`, options, async t => {
  const w = await rig(t);
  if (kind === "unsaved") await w.volume.write("NOTES.md", "Work in progress");
  else await w.save(BOT, { ...w.files, [kind === "notes" ? "NOTES.md" : "bot.ts"]: kind === "notes" ? "Saved notes" : `${w.files["bot.ts"]}\n// Saved changes\n` });
  const draft = (await w.drafts.read(BOT)).files;
  assert.equal((await w.service.plan(BOT)).draftInProgress, true);
  for (let n = 0; n < 2; n++) assert.equal((await w.service.apply(BOT, { mode: "auto" })).reasonCode, "draft_in_progress");
  assert.equal((await w.rows()).length, 1);
  assert.equal((await w.rows())[0].notified_at, null);
  const dry = (await w.service.dryRun())[0];
  assert.equal(dry.reasonCode, "draft_in_progress");
  assert.equal(dry.wouldDo, "nothing");
  assert.deepEqual((await w.drafts.read(BOT)).files, draft);
  assert.equal((await w.service.apply(BOT, { mode: "request", user: OWNER })).reasonCode, "draft_in_progress");
  await w.save(BOT, w.files);
  assert.equal((await w.service.sweep())[0].status, "applied");
  assert.equal(await w.live(), 2);
});

test("a builder with the bot open or a busy worker makes it wait", options, async t => {
  let busy = true;
  const w = await rig(t, { config: { workers: { holds: async () => busy } } });
  await w.db.query("insert into builder_agents (owner, agent, setup, open_bot) values ($1, 'builder', '', $2)", [OWNER, BOT]);
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).reasonCode, "draft_in_progress");
  await w.db.query("update builder_agents set open_bot = null");
  await w.db.query("insert into bot_workers (bot, owner, agent, started_at) values ($1, $2, 'worker', now())", [BOT, OWNER]);
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).reasonCode, "draft_in_progress");
  busy = false;
  assert.equal((await w.service.sweep())[0].status, "applied");
});

test("an edit that starts after publication leaves both the saved code and draft alone", options, async t => {
  const w = await rig(t);
  const release = w.bots.releaseSources.bind(w.bots);
  w.bots.releaseSources = async (...args) => {
    const result = await release(...args);
    await w.volume.write("NOTES.md", "Started editing during the release");
    return result;
  };
  const saved = await w.drafts.saved(BOT);
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).status, "applied");
  assert.equal(await w.live(), 2);
  assert.deepEqual(await w.drafts.saved(BOT), saved);
  assert.equal((await w.drafts.read(BOT)).files["NOTES.md"], "Started editing during the release");
  assert.equal((await w.rows())[0].detail.draftLeftAlone, true);
});

test("data fixes cannot be applied automatically or on request", options, async t => {
  const { files } = await assembleTemplate([]);
  const w = await rig(t, { files, config: synthetic({ [PANEL]: `${files[PANEL]}\n// Data fix\n` }, "safety", true) });
  assert.equal((await w.service.plan(BOT)).state, "manual_data");
  for (const mode of ["auto", "request"] as const) assert.equal((await w.service.apply(BOT, { mode, user: OWNER })).reasonCode, "manual_data");
  assert.equal(await w.live(), 1);
  assert.deepEqual((await w.drafts.read(BOT)).files, files);
});

test("a mixed bot moves its old core and newer module together", options, async t => {
  const files = await v1(["character"]);
  Object.assign(files, templateFiles("character"));
  const w = await rig(t, { files });
  assert.deepEqual((await w.service.plan(BOT)).pending.map(fix => fix.version), readChangelog().entries.filter(fix => fix.files.some(path => path.startsWith("lib/core/"))).map(fix => fix.version));
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).status, "applied");
  assert.deepEqual(await w.liveFiles(), (await assembleTemplate(["character"])).files);
});

test("two concurrent sweeps make one release", options, async t => {
  const w = await rig(t);
  const other = w.makeService();
  await Promise.all([w.service.sweep(), other.sweep()]);
  assert.equal(await w.live(), 2);
  assert.equal((await w.rows()).length, 1);
  assert.equal((await w.rows())[0].notified_at, null);
});

test("a release during the check aborts the update as changed meanwhile", options, async t => {
  const w = await rig(t);
  const bundle = w.bots.bundle.bind(w.bots);
  w.bots.bundle = async (...args) => {
    const result = await bundle(...args);
    const prior = (await w.versions.get(BOT, 1))!;
    const newer = await w.versions.create(BOT, prior.script, prior.manifest);
    await w.versions.release(BOT, newer.version);
    return result;
  };
  const result = await w.service.apply(BOT, { mode: "auto" });
  assert.equal(result.status, "skipped");
  assert.equal(result.reasonCode, "changed_meanwhile");
  assert.equal(await w.live(), 2);
  assert.deepEqual((await w.drafts.saved(BOT)).files, w.files);
});

test("dryRun lists every released bot, including unreadable sources, without writes or locks", options, async t => {
  const w = await rig(t);
  await w.add("plain", { "bot.ts": "export const manifest = {}; export default { async message() {} };" });
  await w.add("current", (await assembleTemplate([])).files);
  await w.add("missing", w.files);
  await w.db.query("update bot_versions set snapshot = null where bot = 'missing'");
  await w.add("unreadable", w.files);
  const original = w.drafts.version.bind(w.drafts);
  w.drafts.version = async (bot, version) => { if (bot === "unreadable") throw new Error("Snapshot could not be read"); return original(bot, version); };
  const prior = (await w.versions.get(BOT, 1))!;
  await w.versions.create("without-app-row", prior.script, prior.manifest);
  await w.versions.release("without-app-row", 1);
  const counts = await w.counts();
  const calls = w.camel.calls.length;
  const query = w.db.query.bind(w.db);
  const statements: string[] = [];
  w.db.query = ((...args: unknown[]) => { statements.push(String(args[0])); return (query as (...args: unknown[]) => unknown)(...args); }) as typeof w.db.query;
  const dry = await w.service.dryRun({ concurrency: 4 });
  w.db.query = query;
  assert.equal(dry.length, 6);
  assert.equal(dry.find(row => row.bot === "without-app-row")?.state, "no_source");
  assert.equal(dry.find(row => row.bot === BOT)?.wouldDo, "apply");
  assert.equal(dry.find(row => row.bot === "plain")?.state, "not_template_bot");
  assert.equal(dry.find(row => row.bot === "current")?.state, "current");
  assert.equal(dry.find(row => row.bot === "missing")?.state, "no_source");
  assert.equal(dry.find(row => row.bot === "unreadable")?.reasonCode, "unreadable");
  assert.match(dry.find(row => row.bot === "unreadable")!.reason, /Snapshot could not be read/);
  assert.deepEqual(await w.counts(), counts);
  assert.ok(statements.every(statement => !/\b(insert|update|delete|lock|pg_advisory)\b/i.test(statement)));
  assert.ok(w.camel.calls.slice(calls).every(call => call.method === "GET"));

  w.env.TEMPLATE_AUTO_UPDATES = "off";
  assert.equal((await w.service.dryRun()).find(row => row.bot === "unreadable")?.reasonCode, "unreadable");
  assert.deepEqual(await w.service.sweep(), []);
  const off = (await w.service.dryRun({ bot: BOT }))[0];
  assert.equal(off.reasonCode, "auto_off");
  const assumed = await w.service.dryRun({ assumeEnabled: true, bot: BOT });
  assert.equal(assumed.length, 1);
  assert.equal(assumed[0].wouldDo, "apply");
  assert.equal(w.service.enabled, false);
  assert.deepEqual(await w.counts(), counts);
});

test("the real 1 MB bundled-script limit fails before a snapshot, version, or publish", options, async t => {
  const { files } = await assembleTemplate([]);
  // Each file is legal and the sources fit 2 MB, but the live bundle exceeds 1 MB.
  const parts: Record<string, string> = {};
  for (let n = 0; n < 5; n++) parts[`lib/core/large${n}.ts`] = `export const large${n} = '${"x".repeat(220_000)}';\n`;
  const imports = Object.keys(parts).map((_, n) => `import { large${n} } from './large${n}.ts';`).join("\n");
  parts[PANEL] = `${imports}\n${files[PANEL]}\nconsole.log(${Object.keys(parts).filter(path => path !== PANEL).map((_, n) => `large${n}`).join(", ")});\n`;
  assert.ok(Object.values(parts).every(text => Buffer.byteLength(text) < BUNDLE_LIMITS.fileBytes));
  const w = await rig(t, { files, config: synthetic(parts) });
  const calls = w.camel.calls.length;
  const result = await w.service.apply(BOT, { mode: "auto" });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /1048576|1024|script|large/i);
  assert.equal(await w.live(), 1);
  assert.equal((await w.counts()).versions, "1");
  assert.ok(w.camel.calls.slice(calls).every(call => call.method === "GET"));
});


test("a failure after the live pointer moves is recorded as applied with a warning and can be undone", options, async t => {
  const w = await rig(t);
  w.publication.after = async () => { throw new Error("Discord synchronization failed"); };
  const result = await w.service.apply(BOT, { mode: "auto" });
  assert.equal(result.status, "applied");
  assert.equal(result.row?.detail.publishWarning, "Discord synchronization failed");
  assert.equal(await w.live(), 2);
  await w.service.sweep();
  assert.equal(await w.live(), 2);
  assert.equal((await w.service.undo(BOT, OWNER)).version, 3);
  assert.equal((await w.rows())[0].status, "undone");
  assert.deepEqual(await w.liveFiles(), w.files);
});

test("a draft edit during the check stops publication and remains retryable", options, async t => {
  const w = await rig(t);
  const bundle = w.bots.bundle.bind(w.bots);
  w.bots.bundle = async (...args) => {
    const result = await bundle(...args);
    await w.volume.write("NOTES.md", "Edited during the check");
    return result;
  };
  const result = await w.service.apply(BOT, { mode: "auto" });
  assert.equal(result.reasonCode, "draft_in_progress");
  assert.equal(await w.live(), 1);
  assert.equal((await w.drafts.read(BOT)).files["NOTES.md"], "Edited during the check");
  w.bots.bundle = bundle;
  await w.save(BOT, w.files);
  assert.equal((await w.service.sweep())[0].status, "applied");
});

test("the sweep limit rotates past waiting bots and leaves notifications to the owner-notices poll", options, async t => {
  const w = await rig(t);
  await w.add("waiting", w.files);
  const volume = await w.drafts.volume("waiting");
  await volume.write("NOTES.md", "Owner is editing");
  await w.add("later", w.files);
  const service = w.makeService();
  for (let n = 0; n < 3; n++) assert.equal((await service.sweep({ limit: 1 })).length, 1);
  assert.equal(await w.live(), 2);
  assert.equal((await w.versions.releasedMetadata("later"))?.version, 2);
  assert.equal((await w.versions.releasedMetadata("waiting"))?.version, 1);
  assert.equal((await w.rows())[0].status, "applied");
  assert.equal((await w.rows())[0].notified_at, null);
});

test("a later template target is eligible after an undo", options, async t => {
  const w = await rig(t, { recorded: true });
  await w.service.apply(BOT, { mode: "auto" });
  await w.service.undo(BOT, OWNER);
  const dir = tempDir();
  cpSync(TEMPLATES, dir, { recursive: true });
  const panel = `${templateFiles("core")[PANEL]}\n// Next safety fix\n`;
  writeFileSync(join(dir, PANEL), panel);
  const released = readReleased();
  const changelog = readChangelog();
  const next = (changelog.entries.at(-1)?.version ?? changelog.baseline) + 1;
  released.versions[next] = { ...latestOf(released), [PANEL]: fileHash(panel) };
  changelog.entries.push({ version: next, kind: "safety", data: false, files: [PANEL], summary: "Apply the next safety fix." });
  const newer = w.makeService({ dir, released, changelog });
  assert.equal((await newer.plan(BOT)).alreadyTried, false);
  assert.equal((await newer.sweep())[0].status, "applied");
  assert.equal(await w.live(), 4);
  assert.equal((await w.liveFiles())[PANEL], panel);
  assert.deepEqual((await w.rows()).map(row => row.status), ["undone", "applied"]);
  assert.deepEqual((await w.rows()).map(row => row.to_templates), [next - 1, next]);
});

test("requests and undo enforce ownership", options, async t => {
  const w = await rig(t);
  await assert.rejects(w.service.apply(BOT, { mode: "request", user: "another owner" }), /No bot/);
  assert.equal((await w.rows()).length, 0);
  await w.service.apply(BOT, { mode: "auto" });
  await assert.rejects(w.service.undo(BOT, "another owner"), /No bot/);
  assert.equal(await w.live(), 2);
});
