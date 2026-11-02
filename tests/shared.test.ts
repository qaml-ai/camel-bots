// src/shared: the files the server and the web app share (web/vite.config.ts and web/tsconfig.json, "@shared/*"). The
// Dockerfile's web stage copies only that folder, so imports must stay inside that folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

test("shared imports stay in src/shared: the web app's Docker stage copies only that folder", () => {
  const folder = new URL("../src/shared/", import.meta.url);
  const files = readdirSync(folder).filter(name => name.endsWith(".ts"));
  assert.deepEqual(files.sort(), ["announcements.ts", "app-start.ts", "attached.ts", "card-answers.ts", "create-flow-steps.ts", "creators.ts", "dictation.ts", "front-door.ts", "hello.ts", "known-names.ts", "lead-block.ts", "legal.ts", "made-with.ts", "next-steps.ts", "no-server.ts", "paywall.ts", "referral-copy.ts", "rewards.ts", "safety-limits.ts", "secrets.ts", "version-label.ts", "voices.ts"]);
  for (const name of files) {
    const source = readFileSync(new URL(name, folder), "utf8");
    // An export-from names its module before any quote; a string that says "from" (legal.ts's TERMS_CHANGES) isn't one.
    for (const statement of source.matchAll(/^\s*(?:import|export\s+\*|export\s+[^;"'`]*\sfrom)\s[^;]*;/gm)) {
      const target = /["'](\.\/[^/"']+\.ts)["']/.exec(statement[0])?.[1];
      assert.ok(target && files.includes(target.slice(2)), `${name}: ${statement[0]}`);
    }
    assert.doesNotMatch(source, /\bimport\s*\(|\brequire\s*\(/, name);
  }
});

test("referral words use the current amount for new claims and the saved amount for old rewards", async () => {
  const { REFERRAL_COPY: copy, REFERRAL_CREDITS } = await import("../src/shared/referral-copy.ts");
  assert.equal(REFERRAL_CREDITS, 100);
  assert.match(copy.reward("Alex", 1, 500), /500 credits added/);
  assert.match(copy.tenth("Alex", "December 1", 500), /500 credits added.*still get their 100 credits/);
  assert.equal(copy.statuses(500).granted, "Earned you 500 credits");
  assert.equal(copy.statuses(100).granted, "Earned you 100 credits");
});
