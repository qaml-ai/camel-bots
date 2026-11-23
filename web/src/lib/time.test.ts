import { expect, it } from "vitest";
import { discordTime, fullTime } from "./time";

it("says when, as Discord does", () => {
  const now = new Date(2026, 9, 8, 12, 0).getTime();
  expect(discordTime(new Date(2026, 9, 8, 9, 11).getTime(), now)).toBe("Today at 9:11 AM");
  expect(discordTime(new Date(2026, 9, 7, 21, 5).getTime(), now)).toBe("Yesterday at 9:05 PM");
  expect(discordTime(new Date(2026, 9, 1, 8, 0).getTime(), now)).toBe("10/1/2026 8:00 AM");
});

it("writes the whole date and time for a time's tip, as Discord's tooltip does", () => {
  const at = new Date(2026, 10, 22, 15, 4, 5).getTime();
  expect(fullTime(at)).toBe("Sunday, November 22, 2026 at 3:04 PM");
  expect(fullTime(at, "en-US", true)).toBe("Sunday, November 22, 2026 at 3:04:05 PM");
});
