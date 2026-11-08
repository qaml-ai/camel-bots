import { describe, expect, it } from "vitest";
import { durationText, formatPageValue, imageUrl, keyPath, pageDate } from "./format";

const NOW = Date.UTC(2026, 10, 8, 12, 0, 0);

describe("formatPageValue", () => {
  it("formats numbers and percents for the locale", () => {
    expect(formatPageValue(1234567, "number", "en")).toBe("1,234,567");
    expect(formatPageValue(1234567, "number", "de")).toBe("1.234.567");
    expect(formatPageValue("42", "number", "en")).toBe("42");
    expect(formatPageValue(0.256, "percent", "en")).toBe("25.6%");
  });
  it("shows what it can't format as it came, and — for a missing field", () => {
    expect(formatPageValue("n/a", "number", "en")).toBe("n/a");
    expect(formatPageValue(undefined, "number", "en")).toBe("—");
    expect(formatPageValue(null, "number", "en")).toBe("");
    expect(formatPageValue({ a: "<b>" }, undefined, "en")).toBe('{"a":"<b>"}');
  });
  it("formats ISO strings and epoch ms as dates", () => {
    expect(formatPageValue("2026-11-08T12:00:00Z", "date", "en")).toMatch(/Nov (7|8|9), 2026/);
    expect(formatPageValue(NOW, "datetime", "en")).toMatch(/2026/);
    expect(formatPageValue(String(NOW), "date", "en")).toMatch(/2026/);
    expect(formatPageValue("not a date", "date", "en")).toBe("not a date");
  });
  it("says how long ago, in the locale", () => {
    expect(formatPageValue(NOW - 25 * 60_000, "relative", "en", NOW)).toBe("25 minutes ago");
    expect(formatPageValue(NOW - 3 * 3600_000, "relative", "en", NOW)).toBe("3 hours ago");
    expect(formatPageValue(NOW + 2 * 86400_000, "relative", "en", NOW)).toBe("in 2 days");
    expect(formatPageValue(NOW - 3 * 3600_000, "relative", "es", NOW)).toBe("hace 3 horas");
  });
  it("formats milliseconds as a duration", () => {
    expect(durationText(300)).toBe("300ms");
    expect(durationText(12_000)).toBe("12s");
    expect(durationText(47 * 60_000)).toBe("47m");
    expect(durationText(2 * 3600_000 + 5 * 60_000 + 9000)).toBe("2h 5m");
    expect(formatPageValue(90_000, "duration", "en")).toBe("1m 30s");
  });
  it("shows a user as the server sent it", () => {
    expect(formatPageValue("@mika", "user", "en")).toBe("@mika");
    expect(formatPageValue("123456789012345678", "user", "en")).toBe("123456789012345678");
  });
});

describe("pageDate and keyPath", () => {
  it("only reads strings and numbers as dates", () => {
    expect(pageDate(null)).toBeNull();
    expect(pageDate("")).toBeNull();
    expect(pageDate({})).toBeNull();
    expect(pageDate(NOW)?.getTime()).toBe(NOW);
  });
  it("splits a dotted key, numbers as indexes", () => {
    expect(keyPath("a.b.0")).toEqual(["a", "b", 0]);
    expect(keyPath("user_id")).toEqual(["user_id"]);
  });
});

describe("imageUrl", () => {
  it("allows https on Discord's image hosts, through our proxy", () => {
    expect(imageUrl("https://media.discordapp.net/a/b.png?size=64")).toBe("/api/pages/img?u=" + encodeURIComponent("https://media.discordapp.net/a/b.png?size=64"));
  });
  it.each(["https://cdn.discordapp.com.evil.example/a.png", "https://cdn.discordapp.com:8443/a.png", "https://user:pw@cdn.discordapp.com/a.png", "ftp://cdn.discordapp.com/a", "", null, undefined, {}])("refuses %s", src => {
    expect(imageUrl(src)).toBeNull();
  });
});


it("accepts the image host from the running server", () => {
  expect(imageUrl("https://runtime.example.test/a.png", "runtime.example.test")).toContain("/api/pages/img?u=");
  expect(imageUrl("https://runtime.example.test.evil/a.png", "runtime.example.test")).toBeNull();
});
