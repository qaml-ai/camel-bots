// camel-builder's answer as shown (src/app/reply-text.ts, and its web twin web/src/lib/reply-text.ts): blank runs closed
// up, tables as lists, and no closing "publish it?" where the Publish card follows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dmReply } from "../src/app/builder-dm.ts";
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

test("DM replies mark website links once and suppress their previews", () => {
  const publicUrl = "https://bots.example";
  const url = publicUrl + "/bots/mochi?tab=settings&open=safety";
  const external = `[Discord](https://discord.com) [Other](${publicUrl}.elsewhere.example) [Port](${publicUrl}:8443)\`[Code](${url})\``;
  const wanted = `[Safety limits ↗](<${url}>) and [Settings ↗](<${url}>) ${external}`;
  const shown = dmReply(`[Safety limits](${url}) and [Settings](<${url}>) ${external}`, publicUrl + "/home");
  assert.equal(shown, wanted);
  assert.equal(dmReply(shown, publicUrl), wanted);
  const relative = "[Settings](/bots/mochi) [Settings](</bots/mochi>) [Settings](//bots.example/bots/mochi) [Discord](//discord.com)";
  assert.equal(dmReply(relative, publicUrl), relative);
  assert.equal(dmReply(`[A link](${publicUrl}@elsewhere.example) ![Picture](${url})`, publicUrl), `[A link](${publicUrl}@elsewhere.example) ![Picture](${url})`);
});

test("DM bot page and dashboard links keep only the places web chat links can open", () => {
  const site = "https://bots.example";
  const kept = "tab=settings&open=config&server=123&stop=members&fix=token&pick=1&installed=1&guildId=456";
  const query = `secret=SCORE_KEY&hosts=private.example&inBody=true&ask=hello&page=score+board&${kept}&tab=share#fragment`;
  for (const [path, search] of [["/bots/mochi/", kept], ["/Bots/mochi", kept], ["/BOTS/mochi/Dashboard", "page=score+board"]]) {
    const bare = `HTTPS://BOTS.EXAMPLE${path}?${query}`;
    const safe = `${site}${path}?${search}`;
    assert.equal(dmReply(bare, site), safe);
    assert.equal(dmReply(`See <${bare}> or (${bare}).`, site), `See <${safe}> or (${safe}).`);
    assert.equal(dmReply(`[Open](<${site}${path}?${query}>)`, site), `[Open ↗](<${site}${path}?${search}>)`);
  }
  const add = `${site}/bots/mochi/add?guildId=123&other=1`;
  assert.equal(dmReply(`[Add](${add})`, site), `[Add ↗](<${add}>)`);
});
