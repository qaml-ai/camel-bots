// The ChatGPT app's package (plugins/chatgpt): it passes build.ts's checks, and the checks catch what the directory's
// review rejects (an AI platform's name in the listing or the review cases, a review case naming no real tool).
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PLUGIN_ROOT, validate } from "../plugins/chatgpt/build.ts";
import { tempDir } from "./storage-helpers.ts";

test("the ChatGPT app's package passes its checks", () => {
  const { errors, name } = validate();
  assert.deepEqual(errors, []);
  assert.equal(name, "camelbots");
});

test("the package checks reject AI platform names, model ids, unknown tools and tokens", () => {
  const copy = (edit: (manifest: any) => void) => {
    const root = join(tempDir(), "plugin");
    cpSync(PLUGIN_ROOT, root, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(root, "plugin.json"), "utf8"));
    edit(manifest);
    writeFileSync(join(root, "plugin.json"), JSON.stringify(manifest, null, 2));
    return validate(root).errors.join("\n");
  };
  const ui = (manifest: any) => manifest.extensions["com.openai"].interface;
  const cases = (manifest: any) => manifest.extensions["com.openai"].review.test_cases;
  assert.match(copy(manifest => { ui(manifest).shortDescription = "Discord bots in ChatGPT"; }), /names an AI assistant, model or platform \(ChatGPT\)/);
  assert.match(copy(manifest => { cases(manifest).negative[0].expected_behavior = "OpenAI's assistant answers"; }), /names an AI assistant/);
  assert.match(copy(manifest => { cases(manifest).positive[0].prompt = "Build it with openrouter/some-model"; }), /names a model or provider/);
  assert.match(copy(manifest => { cases(manifest).positive[0].tools_triggered = "make_bot"; }), /no tool named make_bot/);
  assert.match(copy(manifest => { cases(manifest).positive[3].expected_behavior = "The reviewer is asked to confirm, then it publishes."; }), /don't assume a confirmation prompt/);
  assert.match(copy(manifest => { manifest.description = `Token cbo_${"x".repeat(40)}`; }), /holds a token/);
});
