// src/shared: the files the server and the web app share (web/vite.config.ts and web/tsconfig.json, "@shared/*"). The
// Dockerfile's web stage copies only that folder, so none of them may import anything, not even each other.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

test("every file in src/shared has no imports: the web app's Docker stage copies only that folder", () => {
  const folder = new URL("../src/shared/", import.meta.url);
  const files = readdirSync(folder).filter(name => name.endsWith(".ts"));
  assert.deepEqual(files.sort(), ["announcements.ts", "app-start.ts", "attached.ts", "card-answers.ts", "create-flow-steps.ts", "dictation.ts", "front-door.ts", "hello.ts", "known-names.ts", "lead-block.ts", "legal.ts", "made-with.ts", "next-steps.ts", "no-server.ts", "paywall.ts", "referral-copy.ts", "safety-limits.ts", "secrets.ts", "version-label.ts", "voices.ts"]);
  for (const name of files) {
    const source = readFileSync(new URL(name, folder), "utf8");
    // An export-from names its module before any quote; a string that says "from" (legal.ts's TERMS_CHANGES) isn't one.
    assert.doesNotMatch(source, /^\s*(import|export\s+\*|export\s+[^;"'`]*\sfrom)\s/m, name);
    assert.doesNotMatch(source, /\bimport\s*\(|\brequire\s*\(/, name);
  }
});
