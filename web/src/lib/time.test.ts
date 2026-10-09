import { expect, it } from "vitest";
import { discordTime } from "./time";

it("says when, as Discord does", () => {
  const now = new Date(2026, 9, 8, 12, 0).getTime();
  expect(discordTime(new Date(2026, 9, 8, 9, 11).getTime(), now)).toBe("Today at 9:11 AM");
  expect(discordTime(new Date(2026, 9, 7, 21, 5).getTime(), now)).toBe("Yesterday at 9:05 PM");
  expect(discordTime(new Date(2026, 9, 1, 8, 0).getTime(), now)).toBe("10/1/2026 8:00 AM");
});
