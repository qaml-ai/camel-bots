import assert from "node:assert/strict";
import { test } from "node:test";
import { callEndedLine } from "../src/app/voice-v2/service.ts";

test("the call-ended line carries ids and numbers only, with cost per minute and the first-audio median", () => {
  const call = { session: "vc_fixture", bot: "bot_1", guild: "100000000000000001", options: { rejoined: true } };
  const line = callEndedLine(call, "openai", {
    reason: "channel_empty", startedAt: 1_000_000, endedAt: 1_000_000 + 4 * 60_000, turns: 6, asks: 2, audioSeconds: 41.5, costUsd: 0.12,
    text: "never copied", metadata: { secret: "never copied" },
  }, [900, 1200, 700]);
  assert.deepEqual(line, {
    call: "vc_fixture", provider: "openai", bot: "bot_1", guild: "100000000000000001", reason: "channel_empty", minutes: 4,
    turns: 6, asks: 2, audioSeconds: 41.5, costUsd: 0.12, costPerMinute: 0.03, firstAudioP50Ms: 900, responses: 3, rejoined: true,
  });
  assert.ok(!JSON.stringify(line).includes("never copied"));
  // Nothing measured, nothing to divide by: nulls, never NaN or Infinity.
  assert.deepEqual(callEndedLine({ ...call, options: {} }, "elevenlabs", { reason: "max_duration" }, []), {
    call: "vc_fixture", provider: "elevenlabs", bot: "bot_1", guild: "100000000000000001", reason: "max_duration", minutes: null,
    turns: null, asks: null, audioSeconds: null, costUsd: null, costPerMinute: null, firstAudioP50Ms: null, responses: 0, rejoined: false,
  });
});
