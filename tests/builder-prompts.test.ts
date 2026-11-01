// The two prompt scripts (scripts/builder-prompts.ts, scripts/builder-prompt-analysis.ts): the opening message taken
// from a page of camel-builder history (never a notice, never a reply), the graph's seed read from its migration, and a
// decision's answers turned into a row. No network: what they do with camelRun is asked and answered in argument form.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openingPrompt, messageText } from "../scripts/builder-prompts.ts";
import { startingIdeas, row } from "../scripts/builder-prompt-analysis.ts";
import { seedCategories } from "../src/ops/prompt-categories.ts";

const say = (role: string, text: string, timestamp = Date.UTC(2026, 10, 1, 12)) => ({ index: 0, message: { role, timestamp, content: [{ type: "text", text }] } });

test("the opening prompt is the first thing the person said, not a notice and not the reply", () => {
  const page = [
    say("system", "You are camel-builder."),
    say("user", "<sdk-changed>\nThe bot SDK changed since your conversation last read it."),
    say("user", "make me a moderation bot with warns and a mod log"),
    say("assistant", "Built it."),
    say("user", "also add a timeout command"),
  ];
  const opening = openingPrompt(page);
  assert.equal(opening?.prompt, "make me a moderation bot with warns and a mod log");
  assert.equal(opening?.agentTurnsBefore, 0);
  assert.equal(opening?.at, new Date(Date.UTC(2026, 10, 1, 12)).toISOString());
});

test("a conversation already under way says so: the assistants before the person's first message are counted", () => {
  const page = [say("assistant", "What should it do?"), say("user", "a dice bot for our D&D group")];
  assert.deepEqual(openingPrompt(page), { prompt: "a dice bot for our D&D group", at: new Date(Date.UTC(2026, 10, 1, 12)).toISOString(), agentTurnsBefore: 1 });
  // Nothing the person wrote: no opening (a page of only notices, or only replies).
  assert.equal(openingPrompt([say("user", "<preview-news>\nThe person tried a bot"), say("assistant", "ok")]), null);
  assert.equal(openingPrompt([]), null);
  // A very long opening is cut to what an idea may be (2,000 characters), never kept whole in the export.
  assert.equal(openingPrompt([say("user", "x".repeat(5_000))])?.prompt.length, 2_000);
});

test("a message's text is read in every shape camelRun sends it", () => {
  assert.equal(messageText({ content: "plain" }), "plain");
  assert.equal(messageText({ content: [{ type: "text", text: "one" }, { type: "image", url: "x" }, { type: "text", text: "two" }] }), "one\ntwo");
  assert.equal(messageText({ content: [{ type: "text" }] }), "");
  assert.equal(messageText({}), "");
});

test("the graph's options are the migration's own rows: 27 of them, apostrophes and all", () => {
  const nodes = seedCategories(readFileSync("migrations/202611011928_prompt_categories.sql", "utf8"));
  assert.equal(nodes.length, 27);
  assert.deepEqual(nodes[0], { slug: "moderation", label: "Moderation", parent: null, description: nodes[0]!.description });
  const community = nodes.find(node => node.slug === "community_welcome")!;
  assert.equal(community.parent, "community");
  // A description with a SQL-escaped apostrophe comes back as one word, not two.
  const staff = nodes.find(node => node.slug === "staff_applications")!;
  assert.match(staff.description, /^A form or form flow to apply for a position, reviewed by staff\.$/);
  // Every slug the model may choose is an option's name.
  for (const node of nodes) assert.match(node.slug, /^[a-z0-9_]{1,64}$/);
});

test("the starting ideas come from the web app's own screens, with the prompts they fill in", () => {
  const ideas = startingIdeas("web/src/lib/start-screens.ts");
  assert.ok(ideas.length >= 10, `read ${ideas.length}`);
  assert.ok(ideas.some(idea => /voice chat bot/i.test(idea)));
  assert.ok(ideas.some(idea => /trivia/i.test(idea)));
  // A missing file is no ideas, not a crash: the coverage question then only sees the taxonomy.
  assert.deepEqual(startingIdeas("/nonexistent/start-screens.ts"), []);
});

test("a decision's answers become a row: a node the graph has, how covered, how detailed, and the prompt", () => {
  const prompt = { agent: "camel-builder-abc", at: "2026-11-01T12:00:00.000Z", turns: 0, prompt: "a moderation bot" };
  const slugs = new Set(["moderation", "support_tickets", "other"]);
  assert.deepEqual(row(prompt, {
    category: { type: "choice", choice: "moderation", confidence: 0.9, probabilities: { moderation: 0.9 } },
    covered: { type: "noul", noul: 0.2 },
    specificity: { type: "score", score: 1.4, confidence: 0.6, probabilities: [0.1, 0.7, 0.2] },
  }, slugs), { agent: "camel-builder-abc", at: "2026-11-01T12:00:00.000Z", chars: 16, slug: "moderation", confidence: 0.9, covered: 0.2, specificity: 1.4, prompt: "a moderation bot" });
  // A node the graph does not have is `other`; a missing answer is null, never 0 (0 would read as "no idea covers it").
  assert.equal(row(prompt, { category: { choice: "made_up" }, covered: {}, specificity: {} }, slugs).slug, "other");
  const missing = row(prompt, { category: { choice: "moderation" } }, slugs);
  assert.equal(missing.covered, null);
  assert.equal(missing.specificity, null);
  assert.equal(missing.confidence, null);
});
