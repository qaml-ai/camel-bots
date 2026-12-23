import assert from "node:assert/strict";
import test from "node:test";
import { activeModel } from "../src/app/model-selection.ts";

test("retired model aliases keep the provider and routing options", () => {
  for (const [id, expected] of [
    ["azure/gpt-5-nano-2025-08-07", "azure/gpt-6-luna"],
    ["openai/gpt-4.1-mini", "openai/gpt-6-luna"],
    ["openrouter/openai/gpt-5-mini:nitro", "openrouter/openai/gpt-6.1-terra:nitro"],
    ["anthropic/claude-sonnet-4-5-20250929", "anthropic/claude-sonnet-5-6"],
    ["anthropic/claude-opus-4-5-20251101", "anthropic/claude-opus-5-6"],
    ["google/gemini-2.5-pro", "google/gemini-3.8-flash"],
    ["openrouter/google/gemini-3-pro-image-preview", "openrouter/google/gemini-3.8-flash"],
    ["openrouter/anthropic/claude-sonnet-4.5:nitro", "openrouter/anthropic/claude-sonnet-5.6:nitro"],
    ["openai/gpt-realtime-mini-2025-12-15", "openai/gpt-6-luna"],
    ["openai/gpt-4o-mini-transcribe-2025-03-20", "openai/gpt-6-luna"],
    ["xai/grok-2-vision-latest", "xai/grok-4.7"],
    ["deepseek/deepseek-reasoner", "deepseek/deepseek-v4-flash"],
  ]) {
    assert.equal(activeModel(id), expected);
    assert.equal(activeModel(expected), expected);
  }
});

test("matching does not change neighboring IDs or custom models", () => {
  for (const id of ["openai/gpt-5.4", "azure/gpt-6-luna", "openai/gpt-4o-mini-transcribe", "openai/gpt-4o-mini-transcribe-2025-12-15", "google/gemini-2.5-flash-image",
    "anthropic/claude-haiku-4-5-20251001", "openrouter/vendor/my-gpt-5:free", "custom", ""]) assert.equal(activeModel(id), id);
});
