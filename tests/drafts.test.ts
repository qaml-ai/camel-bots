// Reading a builder's draft from its camelRun volume (src/api/drafts.ts): one change number's files, read again when
// the agent changes them meanwhile; files that cannot be a bot's left out, and limits reported. The volume is faked at
// the SDK's handle.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Drafts } from "../src/api/drafts.ts";
import { BUNDLE_LIMITS } from "../src/runtime/index.ts";

function fakeVolume(files: Record<string, string>) {
  let seq = 1;
  const reads: string[] = [];
  const handle = {
    id: "vol_000000000000000000000001",
    onRead: (_path: string) => {},
    info: async () => ({ seq }),
    list: async () => ({ files: Object.keys(files).sort().map(path => ({ path: `/${path}`, version: 1, size: Buffer.byteLength(files[path]), updatedAt: 0, contentType: "text/plain" })) }),
    readText: async (path: string) => { reads.push(path); handle.onRead(path); return files[path]; },
  };
  const drafts = new Drafts(
    { query: async () => ({ rows: [{ draft_volume: handle.id }] }) } as never,
    { volume: () => handle } as never,
  );
  return { drafts, handle, reads, files, change: () => { seq++; } };
}

test("a draft is read at one change number: a read the agent changed under starts over", async () => {
  const fake = fakeVolume({ "bot.ts": "export default {};", "lib/a.ts": "export const a = 1;" });
  let changed = false;
  fake.handle.onRead = path => {
    if (path === "lib/a.ts" && !changed) { changed = true; fake.files["lib/a.ts"] = "export const a = 2;"; fake.change(); }
  };
  const draft = await fake.drafts.read("b1");
  assert.deepEqual(draft, { seq: 2, files: { "bot.ts": "export default {};", "lib/a.ts": "export const a = 2;" }, problems: [], ignored: [] });
  assert.equal(fake.reads.length, 4, "read twice");
});

test("a draft that never settles is refused", async () => {
  const fake = fakeVolume({ "bot.ts": "x" });
  fake.handle.onRead = () => fake.change();
  await assert.rejects(fake.drafts.read("b1"), /kept changing/);
});

test("files that cannot be a bot's are left out; too large a file is a problem, not read", async () => {
  const fake = fakeVolume({ "bot.ts": "x", "notes.txt": "scratch", "NOTES.md": "ideas", "big.ts": "x".repeat(BUNDLE_LIMITS.fileBytes + 1) });
  const draft = await fake.drafts.read("b1");
  assert.deepEqual(Object.keys(draft.files).sort(), ["NOTES.md", "bot.ts"]);
  assert.deepEqual(draft.ignored, ["notes.txt"]);
  assert.deepEqual(draft.problems, [{ file: "big.ts", message: `A file is at most ${BUNDLE_LIMITS.fileBytes} bytes` }]);
  assert.ok(!fake.reads.includes("big.ts"));
});
