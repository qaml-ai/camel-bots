import { describe, expect, it } from "vitest";
import { SAFETY_DEFAULTS, raisedText, safetyChoices, safetyLimitsProblem } from "@shared/safety-limits";
import { currentLimits, raises, sameLimits } from "./safety-limits";

const defaults = currentLimits({});

describe("safety limits", () => {
  it("a bot without its own is on the defaults", () => {
    expect(defaults).toEqual(SAFETY_DEFAULTS);
    expect(sameLimits(defaults, currentLimits({}))).toBe(true);
  });

  it("offers each limit from its default to 5 times it", () => {
    expect(safetyChoices(30)).toEqual([30, 60, 90, 120, 150]);
    expect(safetyLimitsProblem({ ...defaults, moderationPerMinute: 150 })).toBeNull();
    expect(safetyLimitsProblem({ ...defaults, moderationPerMinute: 151 })).toMatch(/moderationPerMinute: a whole number from 30 to 150/);
    expect(safetyLimitsProblem({ ...defaults, breaker: { ...defaults.breaker, channels: 4 } })).toMatch(/breaker.channels: a whole number from 5 to 25/);
  });

  it("warns before raising, not before going back down", () => {
    const raised = { ...defaults, moderationPerMinute: 90, breaker: { ...defaults.breaker, channels: 25 } };
    expect(raises(defaults, raised)).toBe(true);
    expect(raises(defaults, { ...defaults, queue: true })).toBe(true);
    expect(raises(raised, defaults)).toBe(false);
    expect(raises(raised, { ...raised, moderationPerMinute: 60 })).toBe(false);
    expect(raisedText(raised)).toBe("90 moderation and role actions a minute, 25 channels deleted in 10 minutes");
  });
});
