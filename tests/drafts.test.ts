// A builder's draft as its camelRun project's files have it (src/api/drafts.ts): files that cannot be a bot's left out,
// and limits reported.
import { test } from "node:test";
import assert from "node:assert/strict";
import { draftOf } from "../src/api/drafts.ts";
import { draftKey } from "../src/api/builder.ts";
import { BUNDLE_LIMITS } from "../src/runtime/index.ts";

const file = (path: string, content: string | Buffer) => ({
  path: `/${path}`, version: 1, size: Buffer.byteLength(content), updatedAt: 0, contentType: "text/plain", sha256: "",
  ...(typeof content === "string" ? { text: content } : { data: content.toString("base64") }),
});

test("files that cannot be a bot's are left out; too large a file, or one not text, is a problem", () => {
  const draft = draftOf([
    file("bot.ts", "x"), file("notes.txt", "scratch"), file("NOTES.md", "ideas"), file("big.ts", "x".repeat(BUNDLE_LIMITS.fileBytes + 1)),
    file("lib/blob.ts", Buffer.from([0xff, 0xfe])),
  ]);
  assert.deepEqual(draft.files, { "bot.ts": "x", "NOTES.md": "ideas" });
  assert.deepEqual(draft.ignored, ["notes.txt"]);
  assert.deepEqual(draft.problems, [
    { file: "big.ts", message: `A file is at most ${BUNDLE_LIMITS.fileBytes} bytes` },
    { file: "lib/blob.ts", message: "Not UTF-8 text" },
  ]);
});

test("too many files is a problem, and none of them are the bot's", () => {
  const draft = draftOf(Array.from({ length: BUNDLE_LIMITS.files + 1 }, (_, index) => file(`lib/f${index}.ts`, "x")));
  assert.deepEqual(draft, { files: {}, problems: [{ message: `A bot has at most ${BUNDLE_LIMITS.files} files` }], ignored: [] });
});

test("a draft's project key is the bot's in production, and names the environment elsewhere", () => {
  assert.equal(draftKey("https://bots.camelai.com", "b1"), "bot-b1");
  assert.match(draftKey("https://dev.example", "b1"), /^bot-[0-9a-f]{8}-b1$/);
  assert.notEqual(draftKey("https://dev.example", "b1"), draftKey("https://other.example", "b1"));
});
