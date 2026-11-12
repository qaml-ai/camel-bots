// Template originals stay in Postgres, outside the builder's source. Drive use_template with a fake draft and mounts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tool, ToolContext } from "@camelai/run";
import type { Drafts } from "../src/api/drafts.ts";
import type { Db } from "../src/db.ts";
import { templateFiles } from "../src/templates/assemble.ts";
import { readChangelog, templatesVersion, type Changelog } from "../src/templates/changelog.ts";
import { fileHash, readCopies, recordCopies } from "../src/templates/record.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const OWNER = "template-owner", AGENT = "template-builder";
let database: Promise<Db> | undefined;
let nextBot = 0;
const testDb = () => database ??= testDatabase().then(({ pool }) => pool());
const sha256 = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");
const originals = (files: Record<string, string>, version = templatesVersion()) =>
  Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([path, content]) => ({ path, hash: sha256(content), version }));
const withoutTime = (copies: Awaited<ReturnType<typeof readCopies>>) =>
  copies.map(({ copied_at, ...copy }) => copy).sort((a, b) => a.path.localeCompare(b.path));

async function rig(existing: Record<string, string> = {}) {
  const db = await testDb();
  const { Builder } = await import("../src/api/builder.ts");
  const { TEMPLATE } = await import("../src/api/bots.ts");
  const bot = `template-${++nextBot}`, volume = `volume-${bot}`;
  await db.query("insert into users (id, name) values ($1, 'Owner') on conflict do nothing", [OWNER]);
  await db.query("insert into discord_bots (bot, name) values ($1, $1)", [bot]);
  await db.query("insert into app_bots (bot, owner, draft_volume) values ($1, $2, $3)", [bot, OWNER, volume]);
  await db.query(`
    insert into builder_agents (owner, agent, setup, open_bot) values ($1, $2, '', $3)
    on conflict (owner) do update set open_bot = excluded.open_bot`, [OWNER, AGENT, bot]);
  const files: Record<string, string> = { "bot.ts": TEMPLATE, ...existing };
  const changed = new Set<string>();
  const drafts = {
    readVersions: async () => ({
      draft: { files: { ...files }, problems: [], ignored: [] },
      versions: Object.fromEntries(Object.keys(files).map(path => [path, 1])),
    }),
    write: async (_bot: string, writes: Parameters<Drafts["write"]>[1]) => {
      const written: string[] = [];
      for (const { path, content } of writes) {
        if (changed.has(path)) continue;
        files[path] = content;
        written.push(path);
      }
      return { written, changed: writes.map(file => file.path).filter(path => changed.has(path)) };
    },
  };
  const builder = new Builder({
    db, bots: null as never, auth: null as never, credits: null as never, drafts: drafts as unknown as Drafts,
    publicUrl: "https://bots.example",
    camelRun: { url: "https://camelrun.example", apiKey: "test-key", fetch: async (input) => {
      assert.equal(new URL(String(input)).pathname, `/v1/agents/${AGENT}/mounts`);
      return Response.json([{ path: "/bot", volumeId: volume, mode: "rw" }]);
    } },
  });
  // This fixture exercises template writes as the bot's manager, with a runtime brief identity.
  await db.query("insert into bot_managers (bot, agent) values ($1, $2)", [bot, AGENT]);
  await db.query(`insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt, state)
    values ($1,$1,$2,$3,$2,$1,$1 || '-answer','Template test','Template test','sent')`, [bot, AGENT, OWNER]);
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected user input"); };
  const context: ToolContext = {
    identity: { user: OWNER, subject: OWNER, tenant: "test", agent: AGENT, requestId: bot, context: { builder: "manager", bot } },
    signal: new AbortController().signal, idempotencyKey: bot, callId: bot, progress: () => {},
    confirm: unexpected, ask: unexpected, requireUrl: unexpected,
  };
  const tools = builder.toolset() as Record<string, Tool>;
  const use = async (templates = ["dice"]) => await tools.use_template.execute({ bot, templates }, context) as { written: number };
  return { db, bot, files, changed, drafts, use };
}

test("use_template records every new lib/ file's exact hash and templates version, without bot.ts or NOTES.md", async () => {
  const { db, bot, files, use } = await rig();
  await use();
  assert.match(files["bot.ts"], /compose\(\[dice\], \{ storage: "server" \}\)/);
  assert.ok(files["NOTES.md"]);
  const copies = await readCopies(db, bot);
  assert.deepEqual(withoutTime(copies), originals({ ...templateFiles("core"), ...templateFiles("dice") }));
  assert.ok(copies.every(copy => copy.copied_at instanceof Date));
});

test("a second use_template records the new module and keeps older rows unchanged", async () => {
  const { db, bot, use } = await rig();
  await use();
  // Simulate copies from the baseline release, before the current fix.
  await db.query("update bot_template_files set version = 1, copied_at = '2026-01-01' where bot = $1", [bot]);
  const before = await readCopies(db, bot);
  await use(["welcome"]);
  const after = await readCopies(db, bot);
  assert.deepEqual(after.filter(copy => before.some(old => old.path === copy.path)), before);
  assert.deepEqual(withoutTime(after.filter(copy => !before.some(old => old.path === copy.path))), originals(templateFiles("welcome")));
});

test("use_template records neither existing files nor conflicts nor files changed during the write", async () => {
  const panel = "lib/core/panel.ts", conflict = "lib/core/text.ts", raced = "lib/dice/notation.ts";
  const { db, bot, files, changed, use } = await rig({ [conflict]: "// Mine.\n", [panel]: templateFiles("core")[panel]! });
  changed.add(raced);
  await use();
  assert.equal(files[conflict], "// Mine.\n");
  assert.equal(files[raced], undefined);
  const expected = { ...templateFiles("core"), ...templateFiles("dice") };
  for (const path of [panel, conflict, raced]) delete expected[path];
  assert.deepEqual(withoutTime(await readCopies(db, bot)), originals(expected));
});

test("later builder edits never change the recorded original", async () => {
  const { db, bot, files, use } = await rig();
  await use();
  const before = await readCopies(db, bot);
  files["lib/core/text.ts"] = "// The builder's edit.\r\n";
  await use();
  assert.deepEqual(await readCopies(db, bot), before);
  assert.notEqual(before.find(copy => copy.path === "lib/core/text.ts")!.hash, sha256(files["lib/core/text.ts"]));
});

test("a partial DraftWriteError records only its written files and rethrows the same error", async t => {
  const { db, bot, files, drafts, use } = await rig();
  const { DraftWriteError } = await import("../src/api/drafts.ts");
  const written = ["lib/core/text.ts", "lib/dice/notation.ts"];
  const failure = new DraftWriteError("lib/dice/copy.ts", "Source unavailable", written, ["lib/dice/copy.ts", "bot.ts", "NOTES.md"]);
  t.mock.method(drafts, "write", async (_bot: string, writes: Parameters<Drafts["write"]>[1]) => {
    for (const file of writes.filter(file => written.includes(file.path))) files[file.path] = file.content;
    throw failure;
  });
  await assert.rejects(use, error => error === failure);
  assert.deepEqual(withoutTime(await readCopies(db, bot)), originals(Object.fromEntries(written.map(path => [path, files[path]!]))));
});

test("re-copying a file replaces its hash, version and copy time", async () => {
  const { db, bot } = await rig();
  const path = "lib/core/text.ts";
  await recordCopies(db, bot, { [path]: "Old.\n" }, [path], 1);
  await db.query("update bot_template_files set copied_at = '2026-01-01' where bot = $1", [bot]);
  const before = await readCopies(db, bot);
  await recordCopies(db, bot, { [path]: "New.\r\n", "bot.ts": "Generated", "NOTES.md": "Merged" }, [path, path, "bot.ts", "NOTES.md", "lib/absent.ts"], 2);
  const after = await readCopies(db, bot);
  assert.deepEqual(withoutTime(after), [{ path, hash: sha256("New.\r\n"), version: 2 }]);
  assert.ok(after[0].copied_at > before[0].copied_at);
});

test("deleting a bot cascades to its template records", async () => {
  const { db, bot, use } = await rig();
  await use();
  assert.ok((await readCopies(db, bot)).length);
  await db.query("delete from app_bots where bot = $1", [bot]);
  assert.deepEqual(await readCopies(db, bot), []);
});

test("a record failure logs the error and does not fail use_template", async t => {
  const { db, bot, drafts, use } = await rig();
  const { DraftWriteError } = await import("../src/api/drafts.ts");
  const log = t.mock.method(console, "log", () => {});
  await db.query("alter table bot_template_files rename to bot_template_files_unavailable");
  try {
    assert.ok((await use()).written > 0);
    const failure = new DraftWriteError("bot.ts", "Source unavailable", ["lib/welcome/settings.ts"], ["bot.ts"]);
    t.mock.method(drafts, "write", async () => { throw failure; });
    await assert.rejects(() => use(["welcome"]), error => error === failure);
    const failures = log.mock.calls.map(call => JSON.parse(String(call.arguments[0]))).filter(line => line.type === "template_record_failed");
    assert.equal(failures.length, 2);
    assert.ok(failures.every(line => line.bot === bot && /bot_template_files.*does not exist/.test(line.error)));
  } finally {
    await db.query("alter table bot_template_files_unavailable rename to bot_template_files");
  }
  assert.deepEqual(await readCopies(db, bot), []);
});

test("fileHash preserves UTF-8 content, line endings and trailing whitespace", () => {
  assert.equal(fileHash("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(fileHash("Camel 🐪\r\n \n"), sha256("Camel 🐪\r\n \n"));
  assert.notEqual(fileHash("Camel\r\n"), fileHash("Camel\n"));
  assert.notEqual(fileHash("Camel\n "), fileHash("Camel\n"));
});

test("the real changelog validates and templatesVersion is its last entry", () => {
  const changelog = readChangelog();
  assert.equal(changelog.baseline, 1);
  assert.equal(templatesVersion(), changelog.entries.at(-1)!.version);
  assert.deepEqual(changelog.entries.find(entry => entry.files.includes("lib/core/panel.ts")), {
    version: 4, kind: "safety", files: ["lib/core/panel.ts"], data: false,
    summary: "The /settings buttons, menus and forms now only work for people who can manage the server.",
  });
});

test("changelog rejects invalid entries and uses the baseline when there are no fixes", async t => {
  const dir = tempDir();
  mkdirSync(join(dir, "lib", "core"), { recursive: true });
  writeFileSync(join(dir, "lib", "core", "panel.ts"), "// Fixture.\n");
  const write = (value: unknown) => writeFileSync(join(dir, "changelog.json"), JSON.stringify(value));
  write({ baseline: 1, entries: [] });
  assert.equal(templatesVersion(dir), 1);
  const valid: Changelog = { baseline: 1, entries: [{ version: 2, kind: "normal", files: ["lib/core/panel.ts"], data: true, summary: "The settings now work." }] };
  write(valid);
  assert.deepEqual(readChangelog(dir), valid);
  assert.equal(templatesVersion(dir), 2);
  const invalid = [
    { name: "gap", patch: { version: 3 }, error: /expected version 2, got 3/ },
    { name: "kind", patch: { kind: "urgent" }, error: /kind must be/ },
    { name: "missing file", patch: { files: ["lib/core/missing.ts"] }, error: /file does not exist: lib\/core\/missing.ts/ },
    { name: "empty summary", patch: { summary: "  " }, error: /summary must be one non-empty sentence/ },
    { name: "multiple sentences", patch: { summary: "The settings work. Buttons do too." }, error: /summary must be one non-empty sentence/ },
    { name: "data flag", patch: { data: "false" }, error: /data must be a boolean/ },
    { name: "outside lib", patch: { files: ["bot.ts"] }, error: /bot-relative lib\/ path/ },
  ];
  for (const { name, patch, error } of invalid) await t.test(name, () => {
    write({ ...valid, entries: [{ ...valid.entries[0], ...patch }] });
    assert.throws(() => readChangelog(dir), error);
  });
  write({ ...valid, entries: [valid.entries[0], valid.entries[0]] });
  assert.throws(() => readChangelog(dir), /expected version 3, got 2/);
});
