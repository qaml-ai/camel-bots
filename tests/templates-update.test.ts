// Real release and rollback checks, with Postgres and camelRun's source API faked at its HTTP boundary.
import { test, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Agents } from "@camelai/run";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import { Drafts } from "../src/api/drafts.ts";
import { ApiError } from "../src/api/http.ts";
import { Versions } from "../src/app/versions.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { builds, BUNDLE_LIMITS } from "../src/runtime/build.ts";
import { assembleTemplate, botTs, TEMPLATES, templateFiles } from "../src/templates/assemble.ts";
import { readChangelog, templatesVersion, type Changelog } from "../src/templates/changelog.ts";
import { latestOf, readReleased, type Released } from "../src/templates/released.ts";
import { fileHash, readCopies, recordCopies } from "../src/templates/record.ts";
import { UPDATE_WAITS } from "../src/templates/fit.ts";
import { SHARED_SKIP, TemplateUpdates, type TemplateUpdatesOptions } from "../src/templates/update.ts";
import { opsHandler } from "../src/ops/api.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { IDS, lastMessage, TemplateRig, textOf } from "./template-harness.ts";
import { formsModule, PLAIN } from "./templates-pages-rig.ts";
import { currentRelease } from "../scripts/templates-released.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const pool = new LocalWorkerdExec();
after(async () => { pool.close(); await builds.close(); });
const options = { skip, timeout: 120_000 };
const PANEL = "lib/core/panel.ts";
const OWNER = "template-update-owner";
const BOT = "template-update-bot";
const V1_FIXTURES = new URL("./fixtures/templates-v1/", import.meta.url);
const v1Paths = readdirSync(V1_FIXTURES, { recursive: true, encoding: "utf8" }).filter(path => path.endsWith(".txt")).map(path => path.slice(0, -4)).sort();

async function v1(modules: string[] = []) {
  const { files, modules: order } = await assembleTemplate(modules);
  // A file a module gained since v1 (character's page and dashboard code) wasn't in a v1 bot: an update adds it.
  const released1 = readReleased().versions[1]!;
  for (const path of Object.keys(files)) {
    const module = path.startsWith("ui/") ? path.slice(3, -4) : path.startsWith("lib/") ? path.split("/")[1] : undefined;
    if (module && module !== "core" && !Object.hasOwn(released1, path)) delete files[path];
  }
  for (const path of v1Paths) {
    // A v1 snapshot can hold a file the templates have removed since (character's crisis.ts): it belongs to a module
    // this bot has, so it goes in even when the current set has no such file.
    const module = path.split("/")[1]!;
    if (!Object.hasOwn(files, path) && module !== "core" && !modules.includes(module)) continue;
    files[path] = readFileSync(new URL(`${path}.txt`, V1_FIXTURES), "utf8");
  }
  // A historical bot must use the historical composer signature and module types, and had no page to export.
  files["bot.ts"] = botTs(order, false, "bot");
  return files;
}

type Config = Pick<TemplateUpdatesOptions, "dir" | "changelog" | "released">;
async function rig(t: TestContext, input: { files?: Record<string, string>; originals?: Record<string, string>; recorded?: boolean; config?: Config; real?: boolean } = {}) {
  const { pool: makePool } = await testDatabase();
  const db = makePool();
  const camel = await fakeCamelRun();
  t.after(async () => { await camel.close(); });
  const drafts = new Drafts(db, bot => `bot-${bot}`, camel.v2DraftsConfig);
  const versions = new Versions(db);
  const publication: { after?: () => Promise<void> } = {};
  const bots = new Bots({
    db, drafts, versions, pool, admin: {} as BotsDeps["admin"], dispatcher: {} as BotsDeps["dispatcher"], rest: {} as BotsDeps["rest"],
    release: async (bot, version, base) => { await versions.release(bot, version, db, base); await publication.after?.(); },
  });
  await db.query("insert into users (id, name) values ($1, 'Owner')", [OWNER]);
  const env = { TEMPLATE_AUTO_UPDATES: "on" };
  // Most tests treat every real fix as a safety fix, so a bot built at version 1 is ready for an automatic update: the real
  // changelog marks versions 6 and 7 normal, which holds such a bot for its owner's request (`real: true` keeps that).
  const safety = { ...readChangelog(), entries: readChangelog().entries.map(entry => ({ ...entry, kind: "safety" as const })) };
  const config = input.config?.changelog || input.real ? input.config ?? {} : { changelog: safety, ...input.config };
  const makeService = (extra: Partial<TemplateUpdatesOptions> = {}) => new TemplateUpdates({ db, bots, drafts, versions, env, ...config, ...extra });
  const repoHandle = (repoId: string) => ({
    id: repoId,
    write: async (path: string, content: string | Buffer) => {
      await drafts.repoClient.write(repoId, {
        puts: [Buffer.isBuffer(content) ? { path, base64: content.toString("base64") } : { path, content }],
      });
    },
    read: async (path: string, opts?: { snapshot?: string }) => {
      const res = await drafts.repoClient.readFile(repoId, path, opts?.snapshot ? { at: opts.snapshot } : undefined);
      return { data: res.base64 ? Buffer.from(res.base64, "base64") : Buffer.from(res.content ?? "") };
    },
    readAll: async (opts?: { snapshot?: string }) => {
      const res = await drafts.repoClient.readAll(repoId, opts?.snapshot ? { at: opts.snapshot } : undefined);
      return { files: res.files.map(file => ({ path: "/" + file.path.replace(/^\/+/, "") })) };
    },
    snapshot: async (_opts?: { name?: string }) => ({ id: await drafts.repoClient.headCommit(repoId), seq: 0 }),
    snapshots: async () => (await drafts.repoClient.history(repoId)).commits.map(c => ({ id: c.commit, pinned: true })),
  });
  async function save(bot: string, files: Record<string, string>) {
    const repoId = await drafts.ensureRepo(bot);
    const current = await drafts.repoClient.readAll(repoId);
    const deletes = current.files.map(f => f.path.replace(/^\/+/, "")).filter(p => !(p in files));
    const { commit } = await drafts.repoClient.write(repoId, {
      puts: Object.entries(files).map(([path, content]) => ({ path, content })),
      ...(deletes.length ? { deletes } : {}),
    });
    await bots.saveDraft(bot, files, { id: commit, seq: 0 });
    return repoHandle(repoId);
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

/**
 * A copy of the real tree with a test-only module of its own (`plain`, tests/templates-pages-rig.ts) and its catalog
 * entry: a module no release of the real templates has, so no catalog module is named here.
 */
function treeWithPlain(files: Record<string, string> = { "lib/plain/index.ts": PLAIN }): string {
  const dir = tempDir();
  cpSync(TEMPLATES, dir, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  writeFileSync(join(dir, "catalog", "plain.json"), `${JSON.stringify({ id: "plain", title: "Plain", summary: "Says hello.", needs: [], kind: "module", order: 10, offered: false }, null, 2)}\n`);
  return dir;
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
  // Asked for: the help desk's newer form (helpdesk-teach-private) changes the manifest, which holds an automatic update.
  assert.equal((await w.service.apply(BOT, { mode: "request", user: OWNER })).status, "applied");
  await runtime.update(await w.liveFiles());
  const settings = runtime.query("select * from core_settings");
  const after = await click();
  assert.equal(after.outcome.ok, true, after.outcome.error);
  assert.equal(textOf(lastMessage(after)), "Only people with Manage Server can change these settings.");
  assert.deepEqual(after.actions.map(action => action.type), ["reply"]);
  assert.deepEqual(runtime.query("select * from core_settings"), settings);
});

test("a shared bot's update is skipped with its reason, never written, and applied once it is unshared", options, async t => {
  // The core-only v1 bot: a help desk's update changes its manifest (a newer form), which holds an automatic update.
  const w = await rig(t);
  const before = await w.counts();
  const files = await w.liveFiles();
  // Shared (src/api/sharing.ts): its manager agent alone writes its draft, and an automatic update has nobody to brief it for.
  await w.db.query("insert into users (id, name) values ($1, 'Owner') on conflict do nothing", [OWNER]);
  await w.db.query("insert into bot_shares (bot) values ($1)", [BOT]);
  const skipped = await w.service.apply(BOT, { mode: "auto" });
  assert.deepEqual([skipped.status, skipped.reasonCode, skipped.reason], ["skipped", "shared_bot", SHARED_SKIP]);
  assert.deepEqual(await w.liveFiles(), files);
  assert.equal(Number((await w.counts()).versions), Number(before.versions));
  assert.deepEqual((await w.rows()).map(row => [row.status, row.detail.reasonCode]), [["skipped", "shared_bot"]]);
  // Again: the same row, no second one.
  await w.service.apply(BOT, { mode: "auto" });
  assert.equal((await w.rows()).length, 1);
  await w.db.query("delete from bot_shares where bot = $1", [BOT]);
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).status, "applied");
});

test("all v1 fixtures are recognized; the character normal fix holds the safety fixes until requested", options, async t => {
  const old = await v1(["helpdesk", "character"]);
  const current = (await assembleTemplate(["helpdesk", "character"])).files;
  const w = await rig(t, { files: old, real: true });
  const plan = await w.service.plan(BOT);
  // Code a module gained since v1 is added; its page isn't: a request adds a page only when it names it (pages).
  const added = Object.keys(current).filter(path => !Object.hasOwn(old, path) && !path.startsWith("ui/"));
  assert.deepEqual(plan.files.map(file => file.path), [...Object.keys(old).filter(path => path !== "bot.ts" && old[path] !== current[path]), ...added].sort());
  // Every file the templates still have is an update; the ones they removed since (crisis.ts) go from the bot.
  assert.deepEqual(plan.files.filter(file => file.action !== "update").map(file => [file.path, file.action]),
    [...added.map(path => [path, "add"]), ["lib/character/crisis.ts", "removed"], ["lib/helpdesk/crisis.ts", "removed"]].sort(([a], [b]) => (a! < b! ? -1 : 1)));
  // Which entries are pending is the product's arithmetic over what the bot has; the fixtures' own derivation broke as soon
  // as a later release touched core for a module this bot does not have. The state below is what this test is for.
  assert.ok(plan.pending.length > 0, "the v1 character is behind");
  assert.equal(plan.state, "held");
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).status, "held");
  assert.equal(await w.live(), 1);
  assert.equal((await w.rows())[0].notified_at, null);
  assert.equal((await w.service.apply(BOT, { mode: "request", user: OWNER })).status, "applied");
  const files = await w.liveFiles();
  assert.equal(files["bot.ts"], old["bot.ts"], "updating a legacy bot must preserve its storage mode");
  for (const fix of readChangelog().entries) for (const path of fix.files) if (Object.hasOwn(files, path)) assert.equal(files[path], readFileSync(join(TEMPLATES, path), "utf8"));
});

test("a file the templates removed goes from the bot whole: untouched yes, edited blocks, and one the owner added stays", options, async t => {
  const old = await v1(["character"]);
  const removedPath = "lib/character/crisis.ts";
  assert.ok(Object.hasOwn(old, removedPath), "the v1 character had crisis.ts");
  // Untouched: the update takes it out, and the applied bot no longer has the file.
  const w = await rig(t, { files: old, real: true });
  const plan = await w.service.plan(BOT);
  assert.deepEqual(plan.files.filter(file => file.path === removedPath).map(file => file.action), ["removed"]);
  assert.equal((await w.service.apply(BOT, { mode: "request", user: OWNER })).status, "applied");
  assert.equal(Object.hasOwn(await w.liveFiles(), removedPath), false, "the removed file is gone from the bot's sources");
  // Edited: the owner changed that file, so nothing moves and the plan says why.
  const edited = { ...old, [removedPath]: `${old[removedPath]}\n// Owner's own words\n` };
  const blocked = await rig(t, { files: edited, originals: old, recorded: true });
  const blockedPlan = await blocked.service.plan(BOT);
  assert.deepEqual(blockedPlan.files.filter(file => file.path === removedPath).map(file => file.action), ["edited"]);
  assert.equal(blockedPlan.state, "blocked");
  assert.match(blockedPlan.reasons.join(" "), /crisis\.ts/);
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
  const logged = t.mock.method(console, "error", () => {});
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
  assert.deepEqual(logged.mock.calls.map(call => JSON.parse(call.arguments[0])), [{
    type: "template_update_failed", bot: BOT, kind: "failed", error: failed.reason,
  }]);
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
  const dry = (await w.service.dryRun()).bots[0];
  assert.equal(dry.reasonCode, "draft_in_progress");
  assert.equal(dry.wouldDo, "nothing");
  assert.deepEqual((await w.drafts.read(BOT)).files, draft);
  assert.equal((await w.service.apply(BOT, { mode: "request", user: OWNER })).reasonCode, "draft_in_progress");
  await w.save(BOT, w.files);
  assert.equal((await w.service.sweep())[0].status, "applied");
  assert.equal(await w.live(), 2);
});

test("a builder with the bot open makes it wait", options, async t => {
  const w = await rig(t);
  await w.db.query("insert into builder_agents (owner, agent, setup, open_bot) values ($1, 'builder', '', $2)", [OWNER, BOT]);
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).reasonCode, "draft_in_progress");
  await w.db.query("update builder_agents set open_bot = null");
  assert.equal((await w.service.sweep())[0].status, "applied");
});

for (const state of ["pending", "sent"]) test(`a private bot's ${state} manager brief blocks template updates`, options, async t => {
  const w = await rig(t);
  await w.db.query(`insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt, state)
    values ('brief',$1,'manager',$2,'builder','brief','answer','Update','Update',$3)`, [BOT, OWNER, state]);
  assert.equal((await w.service.plan(BOT)).draftInProgress, true);
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).reasonCode, "draft_in_progress");
  assert.equal((await w.service.apply(BOT, { mode: "request", user: OWNER })).reasonCode, "draft_in_progress");
  await w.db.query("update manager_briefs set state = 'delivered' where id = 'brief'");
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
  assert.equal((await w.db.query("select saved_snapshot from app_bots where bot = $1", [BOT])).rows[0].saved_snapshot, saved.snapshot);
  assert.equal((await w.drafts.read(BOT)).files["NOTES.md"], "Started editing during the release");
  assert.equal((await w.rows())[0].detail.draftLeftAlone, true);
  assert.equal((await w.rows())[0].detail.draftStale, true);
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
  // Version 1's core and a module whose files are current: a test-only module, released with the newest real release.
  const dir = treeWithPlain();
  const real = readReleased();
  const newest = Math.max(...Object.keys(real.versions).map(Number));
  const released: Released = { versions: { ...real.versions, [newest]: { ...real.versions[newest]!, "lib/plain/index.ts": fileHash(PLAIN) } } };
  const files = { ...await v1(), "lib/plain/index.ts": PLAIN, "bot.ts": botTs(["plain"], false, "bot") };
  const w = await rig(t, { files, config: { dir, released } });
  // What the test is for: the old core and the newer module move in one go. Which changelog entries are pending is the
  // product's arithmetic, and a new module's entry (one that adds a core event for its own bus, as streams does) need not
  // be pending for a bot that has neither the module nor an older copy of that file.
  const plan = await w.service.plan(BOT);
  assert.ok(plan.files.some(file => file.path.startsWith("lib/core/")), "the core moves");
  assert.ok(!plan.files.some(file => file.path.startsWith("lib/plain/")), "the module's files are current already");
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).status, "applied");
  assert.deepEqual(await w.liveFiles(), { ...(await assembleTemplate([])).files, "lib/plain/index.ts": PLAIN, "bot.ts": files["bot.ts"] });
});

test("a bot of a module that gets a page later: an automatic update moves the module's code and adds no page", options, async t => {
  // Release 1: today's tree with a test-only module that has no page. Release 2 changes its code (page handlers, which
  // its bot.ts doesn't export) and gives it a page, as a release gives a module its dashboard.
  const dir = treeWithPlain();
  const one = currentRelease(dir);
  const LATER = PLAIN.replace("  async command(event, ctx) {", '  ui: { data: { hello: { needs: ["manageServer"], empty: { said: "" }, run() { return { said: "Hello." }; } } } },\n  async command(event, ctx) {');
  const PAGE = 'import { Page, Section, Text, bot } from "@camel/ui";\n\nexport default (\n  <Page title="Plain" access="guildAdmin">\n    <Section title="Hello">\n      <Text>{bot.data("plain_hello").said}</Text>\n    </Section>\n  </Page>\n);\n';
  writeFileSync(join(dir, "lib", "plain", "index.ts"), LATER);
  writeFileSync(join(dir, "lib", "plain", "page.tsx"), PAGE);
  const two = currentRelease(dir);
  assert.deepEqual(Object.keys(two).filter(path => !Object.hasOwn(one, path)), ["ui/plain.tsx"]);
  const changelog: Changelog = { baseline: 1, entries: [{ version: 2, kind: "safety", data: false, files: ["lib/plain/index.ts", "ui/plain.tsx"], summary: "Plain gets a dashboard." }] };
  const files = { ...(await assembleTemplate([])).files, "lib/plain/index.ts": PLAIN, "bot.ts": botTs(["plain"]) };
  const w = await rig(t, { files, config: { dir, changelog, released: { versions: { 1: one, 2: two } } } });

  const plan = await w.service.plan(BOT);
  assert.deepEqual(plan.files.map(file => [file.path, file.action]), [["lib/plain/index.ts", "update"]], "the page isn't in the move");
  assert.deepEqual(plan.pending.map(entry => entry.version), [2]);
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).status, "applied");
  assert.equal(await w.live(), 2);
  const live = await w.liveFiles();
  assert.equal(live["lib/plain/index.ts"], LATER);
  assert.equal(live["ui/plain.tsx"], undefined, "no page: bot.ts would need the ui export, and an update doesn't change bot.ts");
  assert.deepEqual(live, { ...files, "lib/plain/index.ts": LATER });
});

/**
 * A tree whose test-only module (`plain`, tests/templates-pages-rig.ts's formsModule) has `before` forms (named modals)
 * in release 1 and `after` in release 2, by a changelog entry of `kind`; and a bot of lib/core and that module at release
 * 1. Its forms are the test's own, whatever the catalog's modules have.
 */
async function formsRelease(before: number, after: number, kind: "safety" | "normal") {
  const dir = treeWithPlain({ "lib/plain/index.ts": formsModule("plain", before) });
  const one = currentRelease(dir);
  writeFileSync(join(dir, "lib", "plain", "index.ts"), formsModule("plain", after));
  const changelog: Changelog = { baseline: 1, entries: [{ version: 2, kind, data: false, files: ["lib/plain/index.ts"], summary: "Plain gets one more form." }] };
  const files = { ...(await assembleTemplate([])).files, "lib/plain/index.ts": formsModule("plain", before), "bot.ts": botTs(["plain"]) };
  return { files, config: { dir, changelog, released: { versions: { 1: one, 2: currentRelease(dir) } } } satisfies Config };
}

test("an update that would take a bot past 25 forms waits whole, held: its safety fix stays pending, its row is recorded, and the sweep isn't done with it", options, async t => {
  // A bot at 25 forms, the most a bot may have, and a safety release that adds one more: applied, the bot would fail its
  // check, so the update waits whole (src/templates/fit.ts).
  const { files, config } = await formsRelease(25, 26, "safety");
  const w = await rig(t, { files, config });
  assert.equal(Object.keys((await w.db.query("select manifest from bot_versions where bot = $1", [BOT])).rows[0].manifest.modals).length, 25);

  const preview = await w.service.preview(BOT);
  assert.equal(preview.tooBig, "forms");
  assert.equal(preview.reason, UPDATE_WAITS.forms);
  assert.equal(UPDATE_WAITS.forms, "This update would give the bot too many forms, so it's waiting. Ask camel-builder to drop a module you don't use, then update.");
  assert.deepEqual(preview.pending.map(fix => [fix.version, fix.kind]), [[2, "safety"]]);
  // The ops dry run says what the sweep will do: hold it and tell the owner, not apply it.
  const [dry] = (await w.service.dryRun({ bot: BOT })).bots;
  assert.deepEqual([dry!.wouldDo, dry!.reasonCode, dry!.why], ["notice", "too_big", UPDATE_WAITS.forms]);

  const [swept] = await w.service.sweep();
  assert.equal(swept!.status, "held");
  assert.equal(swept!.reasonCode, "too_big");
  assert.equal(await w.live(), 1, "nothing moved");
  assert.equal((await w.liveFiles())["lib/plain/index.ts"], files["lib/plain/index.ts"]);
  const [row] = await w.rows();
  assert.deepEqual([row.mode, row.status, row.fixes, row.reason, row.detail.reasonCode, row.detail.limit], ["auto", "held", [2], UPDATE_WAITS.forms, "too_big", "forms"]);
  assert.ok(row.files.includes("lib/plain/index.ts"));
  // What owner-notices tells from (tests/templates-update-notices.test.ts): an automatic held row with a safety fix.
  assert.equal(row.notified_at, null);
  // The sweep marks it waiting, not current, and the fix is still pending for the owner's request.
  const { rows: [check] } = await w.db.query("select state from template_update_checks where bot = $1", [BOT]);
  assert.equal(check.state, "too_big");
  assert.deepEqual((await w.service.plan(BOT)).pending.map(fix => fix.version), [2]);
  assert.deepEqual(await w.service.sweep(), [], "decided: the sweep doesn't apply it again");
  // On request, the same: held, in words, and the bot stays as it is.
  const asked = await w.service.apply(BOT, { mode: "request", user: OWNER });
  assert.deepEqual([asked.status, asked.reasonCode, asked.reason], ["held", "too_big", UPDATE_WAITS.forms]);
  assert.equal(await w.live(), 1);
});

test("an automatic update that won't fit is held, never failed: normal fixes alone stay held for the owner, and a request says why", options, async t => {
  // The same 26th form, in a normal release: the automatic sweep holds it for the owner as any normal fix, before the
  // size of it is looked at, and the owner's request is held as too big, in the same words.
  const { files, config } = await formsRelease(25, 26, "normal");
  const w = await rig(t, { files, config });
  const auto = await w.service.apply(BOT, { mode: "auto" });
  assert.deepEqual([auto.status, auto.reasonCode], ["held", "normal_fix"]);
  const asked = await w.service.apply(BOT, { mode: "request", user: OWNER });
  assert.deepEqual([asked.status, asked.reasonCode, asked.reason], ["held", "too_big", UPDATE_WAITS.forms]);
  assert.equal(await w.live(), 1);
  assert.ok((await w.rows()).every(row => row.status !== "failed"), JSON.stringify((await w.rows()).map(row => row.status)));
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
  await w.db.query("update bot_versions set snapshot = null, commit_sha = null where bot = 'missing'");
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
  const { bots: dry, next } = await w.service.dryRun({ concurrency: 4 });
  assert.equal(next, null);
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
  assert.equal((await w.service.dryRun()).bots.find(row => row.bot === "unreadable")?.reasonCode, "unreadable");
  assert.deepEqual(await w.service.sweep(), []);
  const off = (await w.service.dryRun({ bot: BOT })).bots[0];
  assert.equal(off.reasonCode, "auto_off");
  const { bots: assumed } = await w.service.dryRun({ assumeEnabled: true, bot: BOT });
  assert.equal(assumed.length, 1);
  assert.equal(assumed[0].wouldDo, "apply");
  assert.equal(w.service.enabled, false);
  assert.deepEqual(await w.counts(), counts);
});

test("dryRun and the ops route page three bots two at a time without writes or locks", options, async t => {
  const w = await rig(t);
  await w.add("a-page", (await assembleTemplate([])).files);
  await w.add("z-page", { "bot.ts": "export const manifest = {}; export default { async message() {} };" });
  const counts = await w.counts(), calls = w.camel.calls.length;
  const query = w.db.query.bind(w.db), statements: string[] = [];
  w.db.query = ((...args: unknown[]) => { statements.push(String(args[0])); return (query as (...args: unknown[]) => unknown)(...args); }) as typeof w.db.query;
  t.after(() => { w.db.query = query; });
  // The dry run reads each bot as apply does (load, then fit's bundle for one that would move).
  const plans = t.mock.method(w.service as unknown as { load(bot: string, mode: string): Promise<unknown> }, "load");
  const handler = opsHandler({ db: w.db, token: "test-ops", operator: tokenOperator("test-ops"), templateUpdates: w.service });
  const page = async (params: string) => {
    const response = await handler(new Request(`https://bots.example/ops/template-updates?${params}`, { headers: { authorization: "Bearer test-ops" } }));
    assert.equal(response!.status, 200);
    return response!.json() as Promise<any>;
  };
  const first = await page("limit=2");
  assert.deepEqual(first.bots.map((row: any) => row.bot), ["a-page", BOT]);
  assert.equal(first.next, BOT);
  assert.deepEqual(first.totals, { byWouldDo: { apply: 1, notice: 0, nothing: 1 }, byReason: { current: 1, ready: 1 }, byPages: {} });
  assert.deepEqual(plans.mock.calls.map(call => call.arguments[0]).sort(), ["a-page", BOT], "the lookahead bot's snapshots are not read");
  const last = await page(`limit=2&after=${first.next}`);
  assert.deepEqual(last.bots.map((row: any) => row.bot), ["z-page"]);
  assert.equal(last.next, null);
  assert.deepEqual(last.totals, { byWouldDo: { apply: 0, notice: 0, nothing: 1 }, byReason: { not_template_bot: 1 }, byPages: {} });
  const empty = await page("limit=2&after=z-page");
  assert.deepEqual(empty.bots, []);
  assert.equal(empty.next, null);
  assert.deepEqual(empty.totals, { byWouldDo: { apply: 0, notice: 0, nothing: 0 }, byReason: {}, byPages: {} });
  const single = await w.service.dryRun({ bot: BOT, limit: 2 });
  assert.deepEqual(single.bots.map(row => row.bot), [BOT]);
  assert.equal(single.next, null);
  assert.deepEqual(await w.counts(), counts);
  assert.ok(statements.every(statement => !/\b(insert|update|delete|lock|pg_advisory)\b/i.test(statement)));
  assert.ok(w.camel.calls.slice(calls).every(call => call.method === "GET"));
});

test("a bot's files past their total, or its bundle past the script limit, fail before a snapshot, version, or publish", options, async t => {
  const { files } = await assembleTemplate([]);
  // Each file is legal, and the sources are past the 2.5 MiB they may add up to: no bundle of a bot that big is possible.
  const parts: Record<string, string> = {};
  for (let n = 0; n < 11; n++) parts[`lib/core/large${n}.ts`] = `export const large${n} = '${"x".repeat(250_000)}';\n`;
  const imports = Object.keys(parts).map((_, n) => `import { large${n} } from './large${n}.ts';`).join("\n");
  parts[PANEL] = `${imports}\n${files[PANEL]}\nconsole.log([${Object.keys(parts).filter(path => path !== PANEL).map((_, n) => `large${n}`).join(", ")}].join("").length);\n`;
  assert.ok(Object.values(parts).reduce((sum, text) => sum + Buffer.byteLength(text), 0) > BUNDLE_LIMITS.totalBytes);
  const w = await rig(t, { files, config: synthetic(parts) });
  const calls = w.camel.calls.length;
  const result = await w.service.apply(BOT, { mode: "auto" });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /The bot's files are too big\. They're \d+ KB over the 2\.5 MB a bot's files can be\. The biggest are lib\/core\//);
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
  const volume = await w.add("waiting", w.files);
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
  const changelog = { ...readChangelog(), entries: readChangelog().entries.map(entry => ({ ...entry, kind: "safety" as const })) };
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

test("an automatic update preserves all live snapshot files, including scratch, binary and large files", options, async t => {
  const w = await rig(t);
  const extras = {
    "scratch.txt": Buffer.from("Owner's scratch notes"),
    "data/export.csv": Buffer.from("name,count\nAda,3\n"),
    "images/avatar.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]),
    "LARGE.md": Buffer.alloc(600 * 1024, 0x61),
    "binary.md": Buffer.from([0xff, 0x00, 0xfe]),
    "NOTES.md": Buffer.from(`\uFEFF${w.files["NOTES.md"]}`),
    ["__proto__"]: Buffer.from("A scratch file with an unusual name"),
  };
  for (const [path, content] of Object.entries(extras)) await w.volume.write(path, content);
  const saved = await w.volume.snapshot({ name: "saved:with-extras" });
  await w.bots.saveDraft(BOT, w.files, { id: saved.id, seq: saved.seq });
  await w.bots.release(BOT, undefined, OWNER);
  assert.equal(await w.live(), 2);
  const result = await w.service.apply(BOT, { mode: "auto" });
  assert.equal(result.status, "applied");
  const { rows: [version] } = await w.db.query("select snapshot from bot_versions where bot = $1 and version = $2", [BOT, await w.live()]);
  assert.notEqual(version.snapshot, saved.id);
  assert.equal((await w.volume.snapshots()).find(snapshot => snapshot.id === version.snapshot)?.pinned, true);
  const savedAfter = await w.drafts.saved(BOT);
  assert.equal(savedAfter.snapshot, version.snapshot);
  for (const snapshot of [version.snapshot, savedAfter.snapshot, undefined]) {
    const read = await w.volume.readAll(snapshot ? { snapshot } : {});
    const expected = { ...w.files, ...templateFiles("core"), ...extras };
    assert.deepEqual(read.files.map(file => file.path.slice(1)).sort(), Object.keys(expected).sort());
    for (const [path, content] of Object.entries(expected)) {
      assert.deepEqual(Buffer.from((await w.volume.read(path, snapshot ? { snapshot } : {})).data), Buffer.from(content), path);
    }
  }
  assert.equal(await w.drafts.unsaved(BOT), false);
});

for (const restore of ["false", "throw"] as const) test(`a restore returning ${restore} permits a second automatic update after the old draft is published`, options, async t => {
  const w = await rig(t, { recorded: true });
  const original = w.bots.restoreReleased.bind(w.bots);
  w.bots.restoreReleased = async () => {
    if (restore === "throw") throw new Error("Restore unavailable");
    return false;
  };
  const applied = (await w.service.sweep())[0];
  assert.equal(applied.status, "applied");
  assert.equal(applied.row?.detail.draftStale, true);
  assert.equal((await w.rows())[0].detail.draftStale, true);
  assert.equal((await w.service.plan(BOT)).alreadyTried, false);
  w.bots.restoreReleased = original;
  // A check while live is current must keep watching the stale draft for a later regression.
  await w.db.query("update template_update_checks set checked_at = now() - interval '7 hours'");
  assert.equal((await w.service.sweep())[0].reasonCode, "current");
  assert.equal((await w.db.query("select state from template_update_checks")).rows[0].state, "draft_stale");
  await w.bots.release(BOT, undefined, OWNER);
  assert.deepEqual(await w.liveFiles(), w.files);
  await w.db.query("update template_update_checks set checked_at = now() - interval '7 hours'");
  assert.equal((await w.makeService().sweep())[0].status, "applied");
  assert.equal(await w.live(), 4);
  assert.deepEqual((await w.rows()).map(row => row.status), ["applied", "applied"]);
  assert.equal((await w.rows())[1].detail.draftStale, undefined);
  assert.equal((await w.service.plan(BOT)).alreadyTried, true);
});

test("a non-stale applied decision blocks automatic reapplication after a versions-list rollback", options, async t => {
  const w = await rig(t, { recorded: true });
  await w.service.apply(BOT, { mode: "auto" });
  await w.bots.rollback(BOT, 1, OWNER);
  assert.equal((await w.service.plan(BOT)).state, "ready", "released matches remain untouched despite newer recorded hashes");
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).reasonCode, "already_tried");
  assert.deepEqual(await w.service.sweep(), []);
  assert.equal(await w.live(), 3);
  assert.equal((await w.rows()).length, 1);
});

for (const flag of ["draftRestoreError", "draftLeftAlone"] as const) test(`older applied rows with ${flag} do not block a fresh automatic decision`, options, async t => {
  const w = await rig(t);
  await w.service.apply(BOT, { mode: "auto" });
  await w.db.query("update template_updates set detail = $1::jsonb", [JSON.stringify({ [flag]: flag === "draftRestoreError" ? "Restore unavailable" : true })]);
  await w.bots.rollback(BOT, 1, OWNER);
  assert.equal((await w.service.plan(BOT)).alreadyTried, false);
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).status, "applied");
  assert.equal((await w.rows()).length, 2);
});

test("infrastructure failures update one skipped row and retry after six hours, then apply", options, async t => {
  const w = await rig(t);
  const logged = t.mock.method(console, "error", () => {});
  const release = w.bots.releaseSources.bind(w.bots);
  const errors = [
    new ApiError(503, "source_unavailable", "camelRun unavailable"),
    new ApiError(503, "agent_limit", "Agent capacity unavailable"),
    new Error("Network disconnected"),
  ];
  const seen: string[] = [];
  let error = errors[0];
  w.bots.releaseSources = async () => { seen.push(error.message); throw error; };
  let rowId: string | undefined;
  for (error of errors) {
    if (rowId) await w.db.query("update template_update_checks set checked_at = now() - interval '7 hours'");
    const result = (await w.makeService().sweep())[0];
    assert.equal(result.status, "skipped");
    assert.equal(result.reasonCode, "error");
    assert.equal(result.reason, error.message);
    rowId ??= result.row!.id;
    assert.equal(result.row?.id, rowId);
    assert.equal((await w.rows()).length, 1);
    assert.equal((await w.rows())[0].reason, error.message);
    assert.equal((await w.rows())[0].detail.reasonCode, "error");
    assert.deepEqual(await w.service.sweep(), []);
  }
  assert.deepEqual(seen, errors.map(error => error.message));
  assert.deepEqual(logged.mock.calls.map(call => JSON.parse(call.arguments[0])), errors.map(error => ({
    type: "template_update_failed", bot: BOT, kind: "skipped", error: error.message,
  })));
  w.bots.releaseSources = release;
  await w.db.query("update template_update_checks set checked_at = now() - interval '7 hours'");
  assert.equal((await w.service.sweep())[0].status, "applied");
  assert.equal(await w.live(), 2);
});

test("a request returns infrastructure error text without recording an automatic failure", options, async t => {
  const w = await rig(t);
  const logged = t.mock.method(console, "error", () => {});
  w.bots.releaseSources = async () => { throw new ApiError(503, "source_unavailable", "camelRun unavailable"); };
  const result = await w.service.apply(BOT, { mode: "request", user: OWNER });
  assert.equal(result.reason, "camelRun unavailable");
  assert.equal(result.reasonCode, "error");
  assert.equal((await w.rows()).length, 0);
  assert.equal(logged.mock.callCount(), 1);
});

test("a safety fix adding a manifest command is held before pinning in auto mode and explained on request", options, async t => {
  const { files } = await assembleTemplate([]);
  const path = "lib/core/compose.ts";
  const command = { name: "safety-status", description: "Show safety status" };
  const target = files[path].replace("own.push(HELP_COMMAND);", `own.push(HELP_COMMAND);\n  own.push(${JSON.stringify(command)});`);
  assert.notEqual(target, files[path]);
  const w = await rig(t, { files, config: synthetic({ [path]: target }) });
  const snapshots = await w.volume.snapshots();
  const calls = w.camel.calls.length;
  const held = await w.service.apply(BOT, { mode: "auto" });
  assert.equal(held.status, "held");
  assert.equal(held.reasonCode, "manifest_changed");
  assert.equal(await w.live(), 1);
  assert.equal((await w.counts()).versions, "1");
  assert.ok(w.camel.calls.slice(calls).every(call => call.method === "GET"));
  assert.deepEqual(await w.volume.snapshots(), snapshots);
  const preview = await w.service.preview(BOT);
  assert.equal(preview.manifestChanges?.changed, true);
  assert.deepEqual(preview.manifestChanges?.added.commands, [command]);
  const applied = await w.service.apply(BOT, { mode: "request", user: OWNER });
  assert.equal(applied.status, "applied");
  assert.deepEqual(applied.manifestChanges?.added.commands, [command]);
  assert.ok((await w.versions.get(BOT, 2))!.manifest.commands?.some(entry => entry.name === command.name));
});

test("an owner's request and preview ignore the builder's open-bot signal", options, async t => {
  const w = await rig(t);
  await w.db.query("insert into builder_agents (owner, agent, setup, open_bot) values ($1, 'builder', '', $2)", [OWNER, BOT]);
  assert.equal((await w.service.apply(BOT, { mode: "auto" })).reasonCode, "draft_in_progress");
  assert.equal((await w.service.preview(BOT)).draftInProgress, false);
  assert.equal((await w.service.apply(BOT, { mode: "request", user: OWNER })).status, "applied");
  assert.equal(await w.drafts.unsaved(BOT), false);
  assert.deepEqual((await w.drafts.saved(BOT)).files, await w.liveFiles());
  assert.equal((await w.db.query("select open_bot from builder_agents")).rows[0].open_bot, BOT);
});

test("saved scratch changes still block auto updates and requests with the bot open", options, async t => {
  const w = await rig(t);
  await w.volume.write("scratch.txt", "Saved work outside the code files");
  const snapshot = await w.volume.snapshot({ name: "saved:scratch" });
  await w.bots.saveDraft(BOT, w.files, { id: snapshot.id, seq: snapshot.seq });
  for (const mode of ["auto", "request"] as const) {
    if (mode === "request") await w.db.query("insert into builder_agents (owner, agent, setup, open_bot) values ($1, 'builder', '', $2)", [OWNER, BOT]);
    assert.equal((await w.service.apply(BOT, { mode, user: OWNER })).reasonCode, "draft_in_progress");
  }
  assert.equal(await w.live(), 1);
  assert.equal(Buffer.from((await w.volume.read("scratch.txt")).data).toString(), "Saved work outside the code files");
});

test("durable sweep checks cover five bots exactly once in three limited passes, across a restart", options, async t => {
  const { files } = await assembleTemplate([]);
  const w = await rig(t, { files });
  await w.add("a-current", files);
  await w.add("b-plain", { "bot.ts": "export const manifest = {}; export default { async message() {} };" });
  await w.add("c-missing", files);
  await w.db.query("update bot_versions set snapshot = null, commit_sha = null where bot = 'c-missing'");
  const waiting = await w.add("d-waiting", await v1());
  await waiting.write("NOTES.md", "Work in progress");
  const version = w.drafts.version.bind(w.drafts);
  const reads: string[] = [];
  w.drafts.version = async (...args) => { reads.push(args[0]); return version(...args); };
  assert.equal((await w.service.sweep({ limit: 2 })).length, 2);
  const restarted = w.makeService();
  assert.equal((await restarted.sweep({ limit: 2 })).length, 2);
  assert.equal((await restarted.sweep({ limit: 2 })).length, 1);
  assert.deepEqual(reads, ["a-current", "b-plain", "c-missing", "d-waiting", BOT]);
  assert.deepEqual(await restarted.sweep({ limit: 2 }), []);
  assert.equal((await w.db.query("select count(*) from template_update_checks")).rows[0].count, "5");
  await w.db.query("update template_update_checks set checked_at = now() - interval '7 hours'");
  await w.db.query("update template_update_checks set checked_at = now() - interval '8 hours' where bot = 'd-waiting'");
  assert.equal((await w.makeService().sweep({ limit: 2 })).length, 2);
  assert.deepEqual(reads.slice(5), ["d-waiting", "c-missing"], "oldest waits first; current and non-template bots are never re-read");
});

test("one throwing apply is logged and checked as an error without ending the sweep", options, async t => {
  const w = await rig(t);
  await w.add("a-throws", w.files);
  const logged = t.mock.method(console, "error", () => {});
  const apply = w.service.apply.bind(w.service);
  w.service.apply = async (bot, options) => {
    if (bot === "a-throws") throw new Error("Unexpected apply failure");
    return apply(bot, options);
  };
  const results = await w.service.sweep({ limit: 2 });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, "applied");
  assert.equal(await w.live(), 2);
  assert.deepEqual(logged.mock.calls.map(call => JSON.parse(call.arguments[0])), [{
    type: "template_update_sweep_error", bot: "a-throws", error: "Unexpected apply failure",
  }]);
  assert.equal((await w.db.query("select state from template_update_checks where bot = 'a-throws'")).rows[0].state, "error");
  assert.deepEqual(await w.makeService().sweep(), []);
  await w.db.query("update template_update_checks set checked_at = now() - interval '7 hours'");
  const retried = await w.makeService().sweep();
  assert.equal(retried[0].plan.bot.id, "a-throws");
  assert.equal(retried[0].status, "applied");
});
