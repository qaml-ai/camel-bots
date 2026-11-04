import { test } from "node:test";
import assert from "node:assert/strict";
import { creditsLowNotice } from "../src/ops/owner-notices.ts";

test("the low-credit DM groups numbers and switches rounded-up 60 minutes to hours", () => {
  const now = Date.parse("2026-11-04T18:00:00Z"), reset = Date.parse("2026-11-05T00:00:00Z"), HOUR = 3_600_000;
  assert.equal(creditsLowNotice(1_200, new Date(now + 2.3 * HOUR).toISOString(), new Date(reset).toISOString(), now),
    "Your credits are running low. You have 1,200 left, and at today's pace they run out in about 2 hours. Free AI resets in 6 hours.\nTurn these DMs off in Settings > Notifications.");
  for (const [ms, words] of [[1, "1 minute"], [39.1 * 60_000, "40 minutes"], [59 * 60_000, "59 minutes"], [59.5 * 60_000, "1 hour"], [HOUR, "1 hour"], [1.6 * HOUR, "2 hours"]] as const) {
    assert.ok(creditsLowNotice(120, new Date(now + ms).toISOString(), new Date(now + ms).toISOString(), now).includes(`about ${words}. Free AI resets in ${words}.`));
  }
});
