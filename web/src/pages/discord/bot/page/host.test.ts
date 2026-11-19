import { describe, expect, it } from "vitest";
import type { PageDataFetch } from "@shared/pages";
import { errorHeadline, fetchArgs, refusalOf } from "./host";

const say = (source: string, values: Record<string, string | number> = {}) => source.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key]));
const cases: PageDataFetch = { name: "moderation_cases", args: { view: { lit: "all" }, what: { lit: "all" }, page: { lit: 1 }, limit: { lit: 10 } } };

describe("the args a fetch sends", () => {
  it("are the compiled ones when nothing was touched, so a list nobody touched is cached as it always was", () => {
    expect(JSON.stringify(fetchArgs(cases, { config: {} }))).toBe('{"view":"all","what":"all","page":1,"limit":10}');
  });
  it("take a list's controls in the compiler's places, and the search after them, only when there is one", () => {
    const at = { config: {} };
    expect(JSON.stringify(fetchArgs(cases, at, { what: "ban", page: 3, limit: 10 }))).toBe('{"view":"all","what":"ban","page":3,"limit":10}');
    expect(JSON.stringify(fetchArgs(cases, at, { what: "ban", page: 1, limit: 10, q: "mika" }))).toBe('{"view":"all","what":"ban","page":1,"limit":10,"q":"mika"}');
    expect(JSON.stringify(fetchArgs(cases, at, { what: "all", page: 1, limit: 10, q: undefined }))).toBe('{"view":"all","what":"all","page":1,"limit":10}');
  });
  it("read the Window's row, each row its own answer; a row field that is missing sends nothing", () => {
    const person: PageDataFetch = { name: "person", args: { member: { row: ["user_id"] } } };
    expect(fetchArgs(person, { config: {}, row: { user_id: "1" } })).toEqual({ member: "1" });
    expect(JSON.stringify(fetchArgs(person, { config: {}, row: { user_id: "2" } }))).not.toBe(JSON.stringify(fetchArgs(person, { config: {}, row: { user_id: "1" } })));
    expect(fetchArgs(person, { config: {}, row: { name: "mika" } })).toBeNull();
    expect(fetchArgs(person, { config: {} })).toBeNull();
  });
  it("read settings as before", () => {
    expect(fetchArgs({ name: "top", args: { limit: { config: "n" } } }, { config: { n: 5 } })).toEqual({ limit: 5 });
  });
});

describe("a refusal", () => {
  it("is told by its code alone and says the bot's words", () => {
    expect(refusalOf({ status: 400, code: "refused", message: "You need Ban Members" })).toBe("You need Ban Members");
    expect(errorHeadline({ status: 400, code: "refused", message: "You need Ban Members" }, say)).toBe("You need Ban Members");
    // Another 400, or the same words with another code, is a failure in our words.
    expect(refusalOf({ status: 400, code: "invalid_request", message: "You need Ban Members" })).toBeNull();
    expect(errorHeadline({ status: 400, code: "code", message: "boom" }, say, "do")).toBe("Couldn't do that. Try again.");
    // A refusal with no words is a failure like any other.
    expect(refusalOf({ status: 400, code: "refused", message: " " })).toBeNull();
  });
});

describe("a busy bot (429: its pages' share of its Discord actions used up, or too many calls waiting)", () => {
  it("is plain busy words for a method, which is never tried again by itself, and for a fetch, whose one more try has already failed: neither promises another", () => {
    const busy = { status: 429, code: "page_calls_queued", message: "Couldn't load this. Try again.", retryAfterMs: 7000 };
    expect(errorHeadline(busy, say, "do")).toBe("The bot is busy. Try again in a moment.");
    expect(errorHeadline({ ...busy, code: "page_rate_limited", retryAfterMs: 4200 }, say, "do")).toBe("The bot is busy. Try again in a moment.");
    // The share's own wait (7 s here), as the server said it: when the person may press Retry.
    expect(errorHeadline(busy, say)).toBe("Too many updates. Try again in 7 s.");
    expect(errorHeadline({ ...busy, retryAfterMs: undefined }, say, "load")).toBe("Too many updates. Try again in 1 s.");
    for (const failed of ["load", "do", "preview"] as const) expect(errorHeadline(busy, say, failed)).not.toMatch(/trying again/);
  });
});
