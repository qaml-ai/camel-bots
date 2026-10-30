import { describe, expect, it } from "vitest";
import { SAFETY_DEFAULTS, raisedText, safetyChoices, safetyLimitsProblem, safetyRateChoices } from "@shared/safety-limits";
import { currentLimits, raises, sameLimits } from "./safety-limits";

const defaults = currentLimits({ app: null });

describe("safety limits", () => {
  it("a bot without its own is on the defaults", () => {
    expect(defaults).toEqual(SAFETY_DEFAULTS);
    expect(sameLimits(defaults, currentLimits({ app: null }))).toBe(true);
  });

  it("offers each breaker limit from its default to 5 times it", () => {
    expect(safetyChoices(5)).toEqual([5, 10, 15, 20, 25]);
    expect(safetyLimitsProblem({ ...defaults, breaker: { ...defaults.breaker, channels: 4 } }, false)).toMatch(/breaker.channels: a whole number from 5 to 25/);
  });

  it("offers the rate up to its app's ceiling", () => {
    expect(safetyRateChoices(false)).toEqual([120, 300]);
    expect(safetyRateChoices(true)).toEqual([120, 300, 600, 1000]);
    expect(safetyRateChoices(false, 150)).toEqual([120, 150, 300]);
    expect(safetyLimitsProblem({ ...defaults, moderationPerMinute: 300 }, false)).toBeNull();
    expect(safetyLimitsProblem({ ...defaults, moderationPerMinute: 301 }, false)).toMatch(/moderationPerMinute: a whole number from 120 to 300 on the camel app/);
    expect(safetyLimitsProblem({ ...defaults, moderationPerMinute: 1000 }, true)).toBeNull();
    expect(safetyLimitsProblem({ ...defaults, moderationPerMinute: 1001 }, true)).toMatch(/from 120 to 1000 on its own Discord app/);
    expect(safetyLimitsProblem({ ...defaults, moderationPerMinute: 119 }, true)).toMatch(/from 120/);
  });

  it("shows a rate past its app's ceiling at the ceiling", () => {
    const own = { ...defaults, moderationPerMinute: 1000, setBy: "u", setAt: "2026-10-30T00:00:00Z" };
    expect(currentLimits({ safetyLimits: own, app: null }).moderationPerMinute).toBe(300);
    expect(currentLimits({ safetyLimits: own, app: { id: "1" } as never }).moderationPerMinute).toBe(1000);
  });

  it("warns before raising, not before going back down or for the switch", () => {
    const raised = { ...defaults, moderationPerMinute: 300, breaker: { ...defaults.breaker, channels: 25 } };
    expect(raises(defaults, raised)).toBe(true);
    expect(raises({ ...defaults, queue: false }, defaults)).toBe(false);
    expect(raises(defaults, { ...defaults, queue: false })).toBe(false);
    expect(raises(raised, defaults)).toBe(false);
    expect(raises(raised, { ...raised, moderationPerMinute: 120 })).toBe(false);
    expect(raisedText(raised)).toBe("300 moderation and role actions a minute, 25 channels deleted in 10 minutes");
    expect(raisedText({ ...defaults, queue: false })).toBe("120 moderation and role actions a minute (failing past it)");
  });
});
