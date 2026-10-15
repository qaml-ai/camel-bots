import { expect, it } from "vitest";
import { discordTokens, timeText } from "./discord-text";

const names = new Map([["200000000000000102", "Sam"], ["100000000000000011", "@Moderator"], ["100000000000000002", "#general"]]);

it("splits Discord's timestamps and mentions out of a bot's text, naming the test server's and keeping unknown ids (#239)", () => {
  expect(discordTokens("When: <t:1792015560:F> (<t:1792015560:R>), ping <@200000000000000102> and <@!200000000000000999>", names)).toEqual([
    { kind: "text", text: "When: " },
    { kind: "time", at: 1_792_015_560_000, style: "F", token: "<t:1792015560:F>" },
    { kind: "text", text: " (" },
    { kind: "time", at: 1_792_015_560_000, style: "R", token: "<t:1792015560:R>" },
    { kind: "text", text: "), ping " },
    { kind: "user", id: "200000000000000102", name: "Sam", token: "<@200000000000000102>" },
    { kind: "text", text: " and " },
    { kind: "user", id: "200000000000000999", name: null, token: "<@!200000000000000999>" },
  ]);
  expect(discordTokens("<@&100000000000000011> in <#100000000000000002>", names).map((token) => ("name" in token ? token.name : token.kind))).toEqual(["@Moderator", "text", "#general"]);
  // A timestamp with no style is f; one that isn't a timestamp, or out of Date's range, stays as written.
  expect(discordTokens("<t:0>")).toEqual([{ kind: "time", at: 0, style: "f", token: "<t:0>" }]);
  expect(discordTokens("<t:abc:F> <t:9999999999999:F> <@12>")).toEqual([{ kind: "text", text: "<t:abc:F> <t:9999999999999:F> <@12>" }]);
});

it("writes a timestamp in each of Discord's styles, in the reader's time zone", () => {
  const at = Date.UTC(2026, 9, 14, 21, 56);
  expect(timeText(at, "D", undefined, "UTC")).toContain("2026");
  expect(timeText(at, "t", undefined, "UTC")).toMatch(/9:56|21:56/);
  expect(timeText(at, "t", undefined, "America/Chicago")).toMatch(/4:56|16:56/);
  expect(timeText(at, "R", at - 2 * 3_600_000)).toMatch(/2 hours/);
  expect(timeText(at, "R", at + 3 * 86_400_000)).toMatch(/3 days ago/);
});
