// camel-builder's answer as shown (src/app/reply-text.ts, and its web twin web/src/lib/reply-text.ts): blank runs closed
// up, tables as lists, and no closing "publish it?" where the Publish card follows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { shownReply } from "../src/app/reply-text.ts";

test("runs of blank lines close up; a table becomes a list, its first column in bold", () => {
  assert.equal(shownReply("Done.\n\n\n\n\nNext."), "Done.\n\nNext.");
  assert.equal(shownReply("Commands:\n\n| Command | What it does |\n|---|---|\n| /roll | Rolls a die |\n| **/flip** | Flips a coin |\n\nTry them."),
    "Commands:\n\n- **/roll**: Rolls a die\n- **/flip**: Flips a coin\n\nTry them.");
  // 3 columns or more: each cell says its column.
  assert.equal(shownReply("| Command | Who | What |\n| :-- | --- | ---: |\n| /ban | mods | bans |\n| /warn | | warns |"), "- **/ban**: Who: mods · What: bans\n- **/warn**: What: warns");
  // In a code block, and a line with pipes that isn't a table, stay.
  const code = "```\n| a | b |\n|---|---|\n```";
  assert.equal(shownReply(code), code);
  assert.equal(shownReply("Use `a | b` here."), "Use `a | b` here.");
});

test("with the Publish card after it, a closing question about publishing is left out, and nothing else", () => {
  const card = { publishCard: true };
  for (const [said, shown] of [
    ["Saved: /flip works.\n\nWant me to publish it so your server gets it? 🚀", "Saved: /flip works."],
    ["Done. Ready to publish?", "Done."],
    ["Saved. Shall I release version 4 now?", "Saved."],
    ["All set. Should it go live?", "All set."],
    // Not about publishing, not at the end, or the whole answer: kept.
    ["Saved. Which channel should the release notes go to?", "Saved. Which channel should the release notes go to?"],
    ["Want me to publish it? Then it's live.", "Want me to publish it? Then it's live."],
    ["Want me to publish it?", "Want me to publish it?"],
  ]) assert.equal(shownReply(said, card), shown, said);
  // Without the card the question is the only way to ask: kept.
  assert.equal(shownReply("Done. Ready to publish?"), "Done. Ready to publish?");
});

test("the web chat's twin is the same code", () => {
  const body = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/^\/\*\*[\s\S]*?\*\/\n/, "");
  assert.equal(body("../web/src/lib/reply-text.ts"), body("../src/app/reply-text.ts"));
});
