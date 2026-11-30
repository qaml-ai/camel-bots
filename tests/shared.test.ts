import { CREATORS, CREATOR_PLATFORMS, creatorProfile, videoAccount, type CreatorPlatform } from "../src/shared/creators.ts";
import { normalizePublicText } from "../src/shared/bot-legal.ts";
// src/shared: the files the server and the web app share (web/vite.config.ts and web/tsconfig.json, "@shared/*"). The
// Dockerfile's web stage copies only that folder, so imports must stay inside that folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";

test("public text keeps joiners only between two emoji, so they cannot bypass the mark cap", () => {
  assert.equal(normalizePublicText("👩‍💻 👨‍👩‍👧"), "👩‍💻 👨‍👩‍👧");
  for (const text of ["a\u200db", "a\u200d💻", "👩\u200db", "\u200d👩", "👩\u200d", "👩\u200d\u200d💻"]) {
    assert.equal(normalizePublicText(text), text.replaceAll("\u200d", ""));
  }
  for (const mark of ["\u030d", "\ufe0e", "\ufe0f"]) {
    const cleaned = normalizePublicText(`a${(mark.repeat(3) + "\u200d").repeat(30)}`);
    assert.equal(cleaned, `a${mark.repeat(3)}`);
    assert.equal(normalizePublicText(cleaned), cleaned);
  }
});

test("public text removes default ignorables and treats invisible-only lines as empty", () => {
  const invisible = "\u034f\u115f\u1160\u3164\uffa0\u17b4\u17b5\u180b\u180c\u180d\ufe00\ufe0d\u{e0100}\u{e01ef}\u2065\ufff0\ufff8\u{e0080}\u{e0fff}";
  assert.equal(normalizePublicText(`disc${invisible}ord`), "discord");
  assert.equal(normalizePublicText("✈\ufe0e ✈\ufe0f"), "✈\ufe0e ✈\ufe0f");
  assert.equal(normalizePublicText(`before\n${`${invisible}\u2800\t\u00a0\n`.repeat(17)}after`), "before\n\nafter");
  for (const text of ["\u2800", " \u2800\t", invisible, "\ufe0e\ufe0f", `\n\u2800\n${invisible}\n`]) {
    assert.equal(normalizePublicText(text), "");
  }
  assert.equal(normalizePublicText("before\n\u2800\n\u2800\nafter"), "before\n\nafter");
});

test("shared imports stay in src/shared: the web app's Docker stage copies only that folder", () => {
  const folder = new URL("../src/shared/", import.meta.url);
  const files = (readdirSync(folder, { recursive: true }) as string[]).filter(name => name.endsWith(".ts"))
    .map(name => name.split("\\").join("/")).sort();
  assert.deepEqual(files, ["activity.ts", "announcements.ts", "app-start.ts", "attached.ts", "bot-config.ts", "bot-legal.ts", "bot-page-places.ts", "bot-ui.ts", "camel-app-rules.ts", "capacity.ts", "card-answers.ts", "create-flow-steps.ts", "creators.ts", "credits-forecast.ts", "dictation.ts", "free-tier.ts", "front-door.ts", "hello.ts", "known-names.ts", "lead-block.ts", "legal.ts", "made-with.ts", "manager-answer.ts", "next-steps.ts", "no-server.ts", "pages/compile.ts", "pages/field-values.ts", "pages/index.ts", "pages/name-paths.ts", "pages/tree.ts", "paywall.ts", "referral-copy.ts", "rewards.ts", "safety-limits.ts", "secret-hosts.ts", "secrets.ts", "template-starts.ts", "tier-limit-words.ts", "tiers.ts", "time-windows.ts", "url.ts", "version-label.ts", "voices.ts"]);

  for (const name of files) {
    const source = readFileSync(new URL(name, folder), "utf8");
    // An export-from names its module before any quote; a string that says "from" (legal.ts's TERMS_CHANGES) isn't one.
    for (const statement of source.matchAll(/^\s*(?:import|export\s+\*|export\s+[^;"'`]*\sfrom)\s[^;]*;/gm)) {
      const specifier = /["']([^"']+)["']/.exec(statement[0])?.[1];
      // The pages compiler imports `typescript`; only the server loads it (the web imports @shared/pages, whose index
      // re-exports tree.ts alone), so the module never reaches the web app's build.
      if (specifier && !specifier.startsWith(".")) {
        assert.equal(`${name}: ${specifier}`, "pages/compile.ts: typescript", `${name}: ${statement[0]}`);
        continue;
      }
      // "./x.ts" or "../x.ts" from a subfolder: it must land on a file in src/shared.
      const target = /["'](\.\.?\/[^"']+\.ts)["']/.exec(statement[0])?.[1];
      const resolved = target && posix.normalize((name.includes("/") ? name.slice(0, name.lastIndexOf("/") + 1) : "") + target);
      assert.ok(resolved && files.includes(resolved), `${name}: ${statement[0]}`);
    }
    assert.doesNotMatch(source, /\bimport\s*\(|\brequire\s*\(/, name);
  }
});

test("referral words use the current amount for new claims and the saved amount for old rewards", async () => {
  const { REFERRAL_COPY: copy, REFERRAL_CREDITS } = await import("../src/shared/referral-copy.ts");
  assert.equal(REFERRAL_CREDITS, 25);
  assert.match(copy.reward("Alex", 1, 500), /500 credits added/);
  assert.match(copy.tenth("Alex", "December 1", 500), /500 credits added.*still get their 25 credits/);
  assert.equal(copy.statuses(500).granted, "Earned you 500 credits");
  assert.equal(copy.statuses(100).granted, "Earned you 100 credits");
});

test("creator profiles normalize handles, select pasted hosts and keep canonical claim keys", () => {
  const cases: Array<[CreatorPlatform, string, CreatorPlatform, string, string]> = [
    ["tiktok", " @Sky.Name ", "tiktok", "Sky.Name", "https://www.tiktok.com/@Sky.Name"],
    ["youtube", "sky", "youtube", "sky", "https://www.youtube.com/@sky"],
    ["instagram", "@sky", "instagram", "sky", "https://www.instagram.com/sky"],
    ["x", "sky", "x", "sky", "https://x.com/sky"],
    ["other", "tiktok.com/@sky/?tracking=1#bio", "tiktok", "sky", "https://www.tiktok.com/@sky"],
    ["tiktok", "https://m.youtube.com/@Sky", "youtube", "Sky", "https://www.youtube.com/@Sky"],
    ["other", "youtube.com/c/Sky", "youtube", "c/Sky", "https://www.youtube.com/c/Sky"],
    ["other", "youtube.com/user/Sky", "youtube", "user/Sky", "https://www.youtube.com/user/Sky"],
    ["other", "youtube.com/channel/UCabc", "youtube", "channel/UCabc", "https://www.youtube.com/channel/UCabc"],
    ["x", "www.instagram.com/Sky/", "instagram", "Sky", "https://www.instagram.com/Sky"],
    ["instagram", "http://m.twitter.com/Sky/?s=1", "x", "Sky", "https://x.com/Sky"],
    ["tiktok", "https://EXAMPLE.org/People/Sky/?x=1#bio", "other", "example.org/People/Sky", "https://example.org/People/Sky"],
    ["other", "https://example.org", "other", "example.org", "https://example.org"],
  ];
  for (const [chosen, input, platform, handle, url] of cases) {
    assert.deepEqual(creatorProfile(chosen, input), { platform, handle, url, key: `${platform}:${handle.toLowerCase()}` }, input);
  }
  assert.equal(CREATORS.maxProfiles, 3);
  assert.deepEqual(CREATOR_PLATFORMS, ["tiktok", "youtube", "instagram", "x", "other"]);
});

test("creator profiles refuse reserved paths, incomplete links and junk", () => {
  const bad: Array<[CreatorPlatform, string]> = [
    ...["p", "reel", "reels", "explore"].map(path => ["instagram", `instagram.com/${path}`] as [CreatorPlatform, string]),
    ...["home", "i", "search"].map(path => ["x", `twitter.com/${path}`] as [CreatorPlatform, string]),
    ["tiktok", "tiktok.com/sky"], ["tiktok", "tiktok.com"], ["youtube", "youtube.com/watch?v=123"],
    ["youtube", "youtube.com/shorts/123"], ["youtube", "channel/UCabc"], ["other", "@sky"], ["other", "sky"],
    ["tiktok", ""], ["tiktok", "@@sky"], ["x", "two words"], ["x", "a".repeat(51)], ["instagram", "p"],
    ["other", "ftp://example.org/profile"], ["other", "http://localhost/profile"], ["other", "https://user:pass@example.org/profile"],
    ["youtube", "youtube.com/@sky/shorts/123"], ["x", "https://not a link/sky"],
  ];
  for (const [platform, input] of bad) assert.equal(creatorProfile(platform, input), null, input);
});

test("video accounts only trust a handle in a known platform's video path", () => {
  for (const [url, platform] of [
    ["tiktok.com/@Sky/video/123?tracking=1", "tiktok"], ["https://m.tiktok.com/@Sky/video/123/", "tiktok"],
    ["https://twitter.com/Sky/status/123", "x"], ["https://www.x.com/Sky/status/123", "x"], ["https://x.com/Sky/status/123/video/1", "x"],
    ["https://www.youtube.com/@Sky/shorts/123", "youtube"], ["https://instagram.com/Sky/reel/123", "instagram"],
    ["https://www.instagram.com/Sky/p/123/", "instagram"],
  ]) assert.deepEqual(videoAccount(url), { platform, handle: "Sky" }, url);
  for (const url of ["https://youtube.com/watch?v=123", "https://youtu.be/123", "https://youtube.com/shorts/123",
    "https://vm.tiktok.com/123", "https://vt.tiktok.com/123", "https://instagram.com/reel/123", "https://instagram.com/p/123",
    "https://example.org/@Sky/video/123", "https://tiktok.com.evil.org/@Sky/video/123", "https://x.com/i/status/123",
    "https://youtube.com/@Sky", "https://tiktok.com/@Sky/video/", "garbage"])
    assert.equal(videoAccount(url), null, url);
});
