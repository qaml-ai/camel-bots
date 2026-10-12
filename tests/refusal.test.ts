// The model provider's safety refusals (src/app/refusal.ts): told apart from our own failures by their error, whatever
// the provider or pi made of them; anything else is a failure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { providerRefusal } from "../src/app/refusal.ts";

test("the provider's refusals are known by their words or stop reason", () => {
  for (const error of [
    "This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy. To request an adjustment, contact support.",
    "THIS REQUEST TRIGGERED RESTRICTIONS ON VIOLATIVE CONTENT",
    "The model refused to complete the request",
    "Provider stopped with: sensitive",
    "Provider stopped with: SAFETY",
    "Provider stopped with: PROHIBITED_CONTENT",
    "Provider finish_reason: content_filter",
    "Response incomplete: content_filter",
    "incomplete: content_filter",
    "Output blocked by content filtering policy",
    "400 {\"stop_reason\":\"refusal\"}",
  ]) assert.equal(providerRefusal(error), true, error);
  assert.equal(providerRefusal(undefined, "refusal"), true);
});

test("anything else is a failure", () => {
  for (const error of [
    "529 overloaded_error: Overloaded",
    "Provider stopped with: MAX_TOKENS",
    "Provider stopped with: MALFORMED_FUNCTION_CALL",
    "Response incomplete: max_output_tokens",
    "fetch failed",
    "TypeError: refusal is not defined",
    "",
  ]) assert.equal(providerRefusal(error), false, error);
  assert.equal(providerRefusal(undefined), false);
  assert.equal(providerRefusal(null, "error"), false);
  assert.equal(providerRefusal({ message: "violative content" }), false);
});
