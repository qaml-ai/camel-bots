// Answers to camel-builder's cards that don't come from their buttons (src/shared/card-answers.ts), and secrets hidden
// from what goes to it (src/shared/secrets.ts): the web app and Discord DMs use both.
import { test } from "node:test";
import assert from "node:assert/strict";
import { typedApproval, unknownBotReason, UNKNOWN_BOT } from "../src/shared/card-answers.ts";
import { maskSecrets, secretKinds, secretsHiddenNotice } from "../src/shared/secrets.ts";

test("a clear yes approves the waiting card; a question, a no, or another action's words don't", () => {
  const yes = (text: string, tool = "delete_bot") => typedApproval(text, tool, ["protect-bot"]);
  for (const text of ["yes", "Yes!", "y", "ok", "do it", "go ahead", "confirm", "yes please", "delete it", "delete @protect-bot", "Delete my bot", "👍", "tak"]) assert.ok(yes(text), text);
  for (const text of ["no", "yes?", "yes but rename it first", "don't delete it", "wait", "delete all my bots", "make it blue", "it", "", "publish it"]) assert.ok(!yes(text), text);
  // Its own action's words, versions and the bot__ prefix.
  assert.ok(typedApproval("publish v5", "bot__publish_bot"));
  assert.ok(typedApproval("roll back", "rollback_bot"));
  assert.ok(!typedApproval("delete it", "publish_bot"));
  assert.ok(!typedApproval("yes", "switch_app"));
  assert.ok(!typedApproval(`yes ${"please ".repeat(20)}`, "publish_bot"));
});

test("an approval about a bot the person doesn't have is declined with why, which the chat recognizes", () => {
  assert.ok(unknownBotReason("b00000000000000ff").startsWith(`${UNKNOWN_BOT} "b00000000000000ff"`));
});

test("keys and tokens are hidden by their shapes, and words that only look alike are left", () => {
  const discord = `${Buffer.from("123456789012345678").toString("base64url")}.GhIjKl.${"a1B".repeat(10)}`;
  const cases: Array<[string, string]> = [
    [`AIza${"x1".repeat(17)}y`, "Google API key"],
    [`sk-proj-${"aB3".repeat(20)}`, "API key"],
    [`sk-ant-api03-${"x9Y".repeat(30)}`, "Anthropic API key"],
    [`ghp_${"A1b".repeat(12)}`, "GitHub token"],
    [`12345678:AA${"b".repeat(33)}`, "Telegram bot token"],
    [`https://discord.com/api/webhooks/123456789012345678/${"Ab1_".repeat(17)}`, "Discord webhook URL"],
    ["AKIAABCDEFGHIJKLMNOP", "AWS access key"],
    [discord, "Discord bot token"],
  ];
  for (const [secret, kind] of cases) assert.deepEqual(maskSecrets(`use ${secret} now`), { text: `use [hidden: ${kind}] now`, hidden: [kind] }, kind);
  for (const text of ["use sk-learn-tutorial-for-beginners-and-more please", "hf_abcdefghijabcdefghijabcdefghijabcdefghij", "no secret, just AKIA words", "x.y.z"]) assert.deepEqual(maskSecrets(text), { text, hidden: [] });
  // A path that refuses Discord tokens itself leaves them.
  assert.deepEqual(maskSecrets(discord, { discordTokens: false }).hidden, []);
  assert.equal(secretKinds(["Google API key", "API key"]), "a Google API key and an API key");
  assert.match(secretsHiddenNotice(["Google API key"], "your Discord message"), /^I hid a Google API key in your message, so camel-builder never saw it\. It's still in your Discord message, so treat it as leaked: reset it/);
  assert.match(secretsHiddenNotice(["GitHub token", "API key"]), /^Hid a GitHub token and an API key from your message, so camel-builder never saw them\./);
});
