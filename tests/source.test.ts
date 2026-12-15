// Bots' source in camelRun v2 CamelFS (src/api/drafts.ts): a bot never saved has the template as its saved code, and camelRun not
// answering is a 503 the web app and the builder show, not a crash. camelRun faked at its API (tests/camelrun.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Drafts } from "../src/api/drafts.ts";
import { TEMPLATE } from "../src/api/bots.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";

const camelRun = await fakeCamelRun();
after(() => camelRun.close());
const { pool } = await testDatabase();
const db = pool();
const drafts = new Drafts(db, bot => `bot-${bot}`, camelRun.v2DraftsConfig);
await db.query("insert into users (id, name) values ('u1', 'Ana')");
await db.query("insert into app_bots (bot, owner) values ('bnew', 'u1')");

test("a bot never saved has the template as its saved code; camelRun not answering is a 503, not a crash", async () => {
  assert.deepEqual(await drafts.saved("bnew"), { files: { "NOTES.md": "# Notes\n", "bot.ts": TEMPLATE }, snapshot: null, commit: null });
  const { commit } = await drafts.write("bnew", [{ path: "bot.ts", content: "export default {};" }], { message: "save" });
  assert.ok(commit);
  assert.deepEqual((await drafts.saved("bnew")).files, { "NOTES.md": "# Notes\n", "bot.ts": "export default {};" });
  camelRun.down("GET", /\/v2\/repos\/repo_\w+\/read-all$/);
  await assert.rejects(drafts.saved("bnew"), (error: { status?: number; code?: string }) => error.status === 503 && error.code === "source_unavailable");
  camelRun.heal();
});

test("a release pins its saved commit without uploading large sources or reading the changed draft (#435)", async () => {
  await db.query("insert into app_bots (bot, owner) values ('blarge', 'u1')");
  const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`part${i}.ts`, "//" + "x".repeat(200_000)]));
  const { commit: savedCommit } = await drafts.write("blarge", Object.entries(files).map(([path, content]) => ({ path, content })), { message: "initial" });
  assert.ok(savedCommit);
  await drafts.write("blarge", [{ path: "bot.ts", content: "export default { message() {} };" }], { message: "edit" });
  assert.equal(await drafts.pinRelease("blarge", 1, files, savedCommit), savedCommit);
  const repoId = (await drafts.repoIdOf("blarge"))!;
  const pinnedRead = await drafts.repoClient.readAll(repoId, { at: savedCommit });
  const pinnedFiles = Object.fromEntries(pinnedRead.files.map(f => [f.path.replace(/^\/+/, ""), f.content]));
  for (const [k, v] of Object.entries(files)) assert.equal(pinnedFiles[k], v);
  assert.equal((await drafts.readFile("blarge", "bot.ts"))?.content, "export default { message() {} };");
  // Several releases of the same saved code can share the immutable commit.
  assert.equal(await drafts.pinRelease("blarge", 2, files, savedCommit), savedCommit);
});
