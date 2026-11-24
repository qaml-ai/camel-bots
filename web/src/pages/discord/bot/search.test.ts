import { expect, it } from "vitest";
import { BOT_PAGE_PLACE_IDS, BOT_PAGE_PLACES, botPagePlaceOf } from "@shared/bot-page-places";
import { SAFETY_KINDS } from "@shared/safety-limits";
import { botSearch, finishedPlaceSearch, linkedPlaceOf } from "./search";

it("accepts every place and preserves Discord server IDs as strings", () => {
  for (const open of BOT_PAGE_PLACE_IDS) expect(botSearch.parse({ open }).open).toBe(open);
  for (const length of [15, 18, 21]) {
    const server = "9".repeat(length);
    expect(botSearch.parse({ server }).server).toBe(server);
  }
  for (const server of ["9".repeat(14), "9".repeat(22), "abc", 123]) {
    expect(botSearch.parse({ open: "typo", server, tab: "settings" })).toMatchObject({ open: undefined, server: undefined, tab: "settings" });
  }
});

it("accepts only the stops in the Safety limits window", () => {
  for (const stop of SAFETY_KINDS) expect(botSearch.parse({ open: "safety", stop }).stop).toBe(stop);
  expect(botSearch.parse({ open: "safety", stop: "moderationPerMinute" })).toEqual({ open: "safety", stop: undefined });
});

it("selects the requested place before the tab, including the old Dashboard address", () => {
  expect(linkedPlaceOf({ tab: "activity", open: "history" })).toBe("history");
  expect(linkedPlaceOf({ tab: "share" })).toBe("share");
  expect(linkedPlaceOf({ tab: "page" })).toBe("dashboard");
  expect(linkedPlaceOf({})).toBeUndefined();
});

it("leaves focus to a secret request, token fix, install picker or setup sheet", () => {
  expect(botSearch.parse({ tab: "settings", secret: "MY_KEY", hosts: "example.com", inBody: "true" })).toEqual({ tab: "settings", secret: "MY_KEY" });
  expect(linkedPlaceOf({ tab: "settings", secret: "MY_KEY" })).toBeUndefined();
  expect(linkedPlaceOf({ tab: "settings", fix: "token" })).toBeUndefined();
  expect(linkedPlaceOf({ tab: "channels", pick: "1" })).toBeUndefined();
  expect(botPagePlaceOf({ tab: "activity", setup: "discord" })).toBe("dashboard");
  expect(linkedPlaceOf({ tab: "dashboard", setup: "discord" })).toBeUndefined();
});

it("finishes a link on its own tab and preserves unrelated search fields", () => {
  const fields = { secret: "MY_KEY" };
  for (const open of BOT_PAGE_PLACE_IDS) {
    const result = finishedPlaceSearch({ tab: "activity", open, server: "123456789012345678", stop: "members", ...fields });
    expect(result).toEqual({ ...fields, tab: BOT_PAGE_PLACES[open].tab, open: undefined, server: undefined, stop: undefined });
    expect(linkedPlaceOf(result, true)).toBeUndefined();
  }
  const plain = { tab: "channels" } as const;
  expect(finishedPlaceSearch(plain)).toBe(plain);
  expect(linkedPlaceOf(plain, true)).toBeUndefined();
});
