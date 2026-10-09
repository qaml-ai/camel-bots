// Bots' source moved from Postgres into camelRun (src/api/drafts.ts, scripts/migrate-source.ts): each recorded version
// a pinned snapshot of exactly its files, the saved code the matching version's snapshot or one of its own, every
// snapshot read back and checked before its id is recorded. A dry run changes nothing; a run again moves nothing twice;
// a snapshot that doesn't read back as written records nothing. camelRun faked at its API (tests/camelrun.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Agents } from "@camelai/run";
import { Drafts } from "../src/api/drafts.ts";
import { sourceHash, TEMPLATE } from "../src/api/bots.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";

const camelRun = await fakeCamelRun();
after(() => camelRun.close());
const { pool } = await testDatabase();
const db = pool();
// Reads of a snapshot's contents can be made to come back wrong (`corrupt`), as a bad copy would.
let corrupt = false;
const fetchVia = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const response = await camelRun.fetch(input, init);
  if (!corrupt || !String(input).includes("content=true&snapshot=")) return response;
  const body = await response.json() as { files: Array<{ sha256: string }> };
  body.files[0].sha256 = "0".repeat(64);
  return new Response(JSON.stringify(body), { status: response.status, headers: response.headers });
}) as typeof fetch;
const drafts = new Drafts(db, new Agents({ apiKey: camelRun.apiKey, url: camelRun.url, fetch: fetchVia }).runtime, bot => `bot-${bot}`);

const v1 = { "bot.ts": "export default {}; // v1", "NOTES.md": "first" };
const v2 = { "bot.ts": "export default {}; // v2 é 🎉", "lib/a.ts": "export const a = 1;" };
await db.query("insert into users (id, name) values ('u1', 'Ana')");
async function legacyBot(bot: string, saved: Record<string, string> | null, versions: Array<Record<string, string>>) {
  await db.query("insert into app_bots (bot, owner) values ($1, 'u1')", [bot]);
  for (const [path, content] of Object.entries(saved ?? {})) await db.query("insert into bot_files (bot, path, content) values ($1, $2, $3)", [bot, path, content]);
  for (const [index, files] of versions.entries()) {
    await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, $2, 'x', '{}')", [bot, index + 1]);
    for (const [path, content] of Object.entries(files)) await db.query("insert into bot_version_files (bot, version, path, content) values ($1, $2, $3, $4)", [bot, index + 1, path, content]);
  }
}
const recorded = async (bot: string) => ({
  saved: (await db.query("select saved_snapshot, saved_hash from app_bots where bot = $1", [bot])).rows[0],
  versions: (await db.query("select version, snapshot from bot_versions where bot = $1 order by version", [bot])).rows,
});
const volumeOf = async (bot: string) => camelRun.volumes.get((await db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0].draft_volume)!;
const filesOf = (snapshot: { files: Map<string, { content: Buffer }> }) => Object.fromEntries([...snapshot.files].map(([path, file]) => [path.slice(1), file.content.toString()]));

test("a dry run says what it would do, and changes nothing", async () => {
  await legacyBot("bdry", v2, [v1, v2]);
  assert.deepEqual(await drafts.migrate("bdry", { apply: false }), { bot: "bdry", project: "new", versions: [1, 2], saved: "version 2" });
  assert.equal(camelRun.volumes.size, 0);
  assert.deepEqual(await recorded("bdry"), { saved: { saved_snapshot: null, saved_hash: null }, versions: [{ version: 1, snapshot: null }, { version: 2, snapshot: null }] });
});

test("each version becomes a pinned snapshot of exactly its files; the saved code reuses the matching one", async () => {
  await drafts.migrate("bdry");
  const volume = await volumeOf("bdry");
  const { saved, versions } = await recorded("bdry");
  assert.deepEqual(versions.map(row => filesOf(volume.snapshots.get(row.snapshot)!)), [v1, v2]);
  assert.deepEqual(versions.map(row => [volume.snapshots.get(row.snapshot)!.pinned, volume.snapshots.get(row.snapshot)!.labels]),
    [[true, { release: "v1", migrated: "1" }], [true, { release: "v2", migrated: "1" }]]);
  assert.deepEqual(saved, { saved_snapshot: versions[1].snapshot, saved_hash: sourceHash(v2) });
  // The draft itself is left as it was (here, made now from the saved code).
  assert.deepEqual(Object.fromEntries([...volume.files].map(([path, file]) => [path.slice(1), file.content.toString()])), v2);
  assert.deepEqual(await drafts.verify("bdry"), []);
  // Read through the node's paths: the saved code and each version.
  assert.deepEqual(await drafts.saved("bdry"), { files: v2, snapshot: versions[1].snapshot });
  assert.deepEqual(await drafts.version("bdry", 1), v1);
  // Again: nothing more is made.
  const snapshots = volume.snapshots.size;
  assert.deepEqual((await drafts.migrate("bdry")).versions, []);
  assert.equal(volume.snapshots.size, snapshots);
});

test("saved code that matches no version gets a snapshot of its own, on the draft volume the bot has, which stays as it is", async () => {
  await legacyBot("bown", { "bot.ts": "export default {}; // saved, unreleased" }, [v1]);
  const draft = (await camelRun.fetch(new URL("/v1/volumes", camelRun.url), { method: "POST", headers: { authorization: `Bearer ${camelRun.apiKey}`, "content-type": "application/json" }, body: "{}" }).then(response => response.json())).id as string;
  camelRun.volumes.get(draft)!.files.set("/bot.ts", { content: Buffer.from("// the builder's unsaved work"), version: ++camelRun.volumes.get(draft)!.seq });
  await db.query("update app_bots set draft_volume = $1 where bot = 'bown'", [draft]);
  assert.equal((await drafts.migrate("bown", { apply: false })).saved, "own");
  // The node moves a bot the first time its source is needed.
  assert.deepEqual((await drafts.saved("bown")).files, { "bot.ts": "export default {}; // saved, unreleased" });
  const volume = camelRun.volumes.get(draft)!;
  const { saved } = await recorded("bown");
  assert.equal(volume.snapshots.get(saved.saved_snapshot)!.name, "published:migrated");
  assert.equal(volume.files.get("/bot.ts")!.content.toString(), "// the builder's unsaved work");
  assert.deepEqual(await drafts.verify("bown"), []);
});

test("a snapshot that doesn't read back as written is deleted and nothing is recorded; a later run moves it", async () => {
  await legacyBot("bbad", null, [v1]);
  corrupt = true;
  await assert.rejects(drafts.migrate("bbad"), /does not read back as written/);
  corrupt = false;
  const volume = await volumeOf("bbad");
  assert.equal(volume.snapshots.size, 0);
  assert.deepEqual((await recorded("bbad")).versions, [{ version: 1, snapshot: null }]);
  assert.deepEqual(await drafts.verify("bbad"), ["v1: no snapshot"]);
  await drafts.migrate("bbad");
  assert.deepEqual(await drafts.verify("bbad"), []);
  // verify notices a snapshot that is gone or differs.
  const [{ snapshot }] = (await recorded("bbad")).versions;
  volume.snapshots.get(snapshot)!.files.set("/bot.ts", { content: Buffer.from("changed"), version: 1 });
  assert.match((await drafts.verify("bbad"))[0], /^v1: snapshot snap_\w+ differs from bot_version_files$/);
});

test("a bot never saved has the template as its saved code; camelRun not answering is a 503, not a crash", async () => {
  await legacyBot("bnew", null, []);
  assert.deepEqual(await drafts.saved("bnew"), { files: { "bot.ts": TEMPLATE }, snapshot: null });
  camelRun.down("GET", /\/v1\/volumes\/vol_\w+\/files$/);
  await assert.rejects(drafts.version("bdry", 1), (error: { status?: number; code?: string }) => error.status === 503 && error.code === "source_unavailable");
  camelRun.heal();
});
