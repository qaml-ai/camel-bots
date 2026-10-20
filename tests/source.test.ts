// Bots' source in camelRun (src/api/drafts.ts): a bot never saved has the template as its saved code, and camelRun not
// answering is a 503 the web app and the builder show, not a crash. camelRun faked at its API (tests/camelrun.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Agents } from "@camelai/run";
import { Drafts } from "../src/api/drafts.ts";
import { TEMPLATE } from "../src/api/bots.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";

const camelRun = await fakeCamelRun();
after(() => camelRun.close());
const { pool } = await testDatabase();
const db = pool();
const drafts = new Drafts(db, new Agents({ apiKey: camelRun.apiKey, url: camelRun.url, fetch: camelRun.fetch }).runtime, bot => `bot-${bot}`);
await db.query("insert into users (id, name) values ('u1', 'Ana')");
await db.query("insert into app_bots (bot, owner) values ('bnew', 'u1')");

test("a bot never saved has the template as its saved code; camelRun not answering is a 503, not a crash", async () => {
  assert.deepEqual(await drafts.saved("bnew"), { files: { "bot.ts": TEMPLATE }, snapshot: null });
  const volume = await drafts.volume("bnew");
  const snapshot = camelRun.snapshot(volume.id, { "bot.ts": "export default {};" });
  await db.query("update app_bots set saved_snapshot = $1 where bot = 'bnew'", [snapshot]);
  assert.deepEqual((await drafts.saved("bnew")).files, { "bot.ts": "export default {};" });
  camelRun.down("GET", /\/v1\/volumes\/vol_\w+\/files$/);
  await assert.rejects(drafts.saved("bnew"), (error: { status?: number; code?: string }) => error.status === 503 && error.code === "source_unavailable");
  camelRun.heal();
});

test("a release pins its saved snapshot without uploading large sources or reading the changed draft (#435)", async () => {
  await db.query("insert into app_bots (bot, owner) values ('blarge', 'u1')");
  const volume = await drafts.volume("blarge");
  // Legal bot files, but together larger than the SDK's 1,100,000-byte JSON transport limit.
  const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`part${i}.ts`, "//" + "x".repeat(200_000)]));
  const snapshot = camelRun.snapshot(volume.id, files);
  await db.query("update app_bots set saved_snapshot = $1 where bot = 'blarge'", [snapshot]);
  await volume.write("bot.ts", "export default { message() {} };");
  assert.equal(await drafts.pinRelease("blarge", 1, files, snapshot), snapshot);
  assert.deepEqual((await drafts.saved("blarge")).files, files);
  assert.equal((await volume.snapshots()).find(s => s.id === snapshot)?.pinned, true);
  assert.equal(Buffer.from((await volume.read("bot.ts")).data).toString("utf8"), "export default { message() {} };");
  // Several releases of the same saved code can share the immutable snapshot.
  assert.equal(await drafts.pinRelease("blarge", 2, files, snapshot), snapshot);
});
