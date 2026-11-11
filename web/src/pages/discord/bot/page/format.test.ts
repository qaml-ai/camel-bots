import { describe, expect, it } from "vitest";
import { avatarUrl, discordUrl, durationText, formatPageValue, imageUrl, initialOf, isDiscordId, keyPath, pageDate } from "./format";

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

describe("avatarUrl (a person's picture, spec 4.5)", () => {
  const HASH = "0123456789abcdef0123456789abcdef";
  const proxied = (path: string) => `/api/pages/img?u=${encodeURIComponent(`https://cdn.discordapp.com${path}?size=64`)}`;
  it("takes Discord's three avatar addresses, through the proxy, at 64px, the query thrown away", () => {
    expect(avatarUrl(`https://cdn.discordapp.com/avatars/218340561972840448/${HASH}.png`)).toBe(proxied(`/avatars/218340561972840448/${HASH}.png`));
    expect(avatarUrl(`https://cdn.discordapp.com/avatars/218340561972840448/a_${HASH}.gif?size=4096`)).toBe(proxied(`/avatars/218340561972840448/a_${HASH}.gif`));
    expect(avatarUrl(`https://cdn.discordapp.com/guilds/900000000000000001/users/218340561972840448/avatars/${HASH}.webp`)).toBe(proxied(`/guilds/900000000000000001/users/218340561972840448/avatars/${HASH}.webp`));
    expect(avatarUrl("https://cdn.discordapp.com/embed/avatars/3.png")).toBe(proxied("/embed/avatars/3.png"));
  });
  it.each([
    ["another host", `https://media.discordapp.net/avatars/218340561972840448/${HASH}.png`],
    ["http", `http://cdn.discordapp.com/avatars/218340561972840448/${HASH}.png`],
    ["a port", `https://cdn.discordapp.com:8443/avatars/218340561972840448/${HASH}.png`],
    ["the default port written out", `https://cdn.discordapp.com:443/avatars/218340561972840448/${HASH}.png`],
    ["a user in the address", `https://x@cdn.discordapp.com/avatars/218340561972840448/${HASH}.png`],
    ["a path with ..", `https://cdn.discordapp.com/avatars/218340561972840448/../../attachments/1/2/x.png`],
    ["an escaped ..", `https://cdn.discordapp.com/avatars/218340561972840448/%2e%2e/${HASH}.png`],
    ["an svg", `https://cdn.discordapp.com/avatars/218340561972840448/${HASH}.svg`],
    ["another path", "https://cdn.discordapp.com/attachments/1/2/x.png"],
    ["a data URL", "data:image/png;base64,AAAA"],
    ["a proxy URL", `/api/pages/img?u=${encodeURIComponent("https://cdn.discordapp.com/embed/avatars/1.png")}`],
    ["not text", 42],
  ])("refuses %s", (_, src) => {
    expect(avatarUrl(src)).toBeNull();
  });
});

describe("discordUrl (a link into Discord, spec 4.4)", () => {
  const GUILD = "900000000000000001", CHANNEL = "930000000000000001", MESSAGE = "1300000000000000099", USER = "218340561972840448";
  it("makes the address from ids, for the server the page is open in", () => {
    expect(discordUrl({ channel: CHANNEL }, GUILD)).toBe(`https://discord.com/channels/${GUILD}/${CHANNEL}`);
    expect(discordUrl({ channel: CHANNEL, message: MESSAGE }, GUILD)).toBe(`https://discord.com/channels/${GUILD}/${CHANNEL}/${MESSAGE}`);
    expect(discordUrl({ user: USER }, GUILD)).toBe(`https://discord.com/users/${USER}`);
    // A message that is missing or empty goes to its channel.
    expect(discordUrl({ channel: CHANNEL, message: "" }, GUILD)).toBe(`https://discord.com/channels/${GUILD}/${CHANNEL}`);
    expect(discordUrl({ channel: CHANNEL, message: null }, GUILD)).toBe(`https://discord.com/channels/${GUILD}/${CHANNEL}`);
  });
  it("gives no link for an id that is not 17 to 20 digits, or with no server in scope (the preview)", () => {
    for (const bad of ["12345", "123456789012345678901", "93000000000000000x", 930000000000000001, "javascript:alert(1)"]) {
      expect(discordUrl({ channel: bad }, GUILD)).toBeNull();
      expect(discordUrl({ user: bad }, GUILD)).toBeNull();
    }
    expect(discordUrl({ channel: CHANNEL, message: "nope" }, GUILD)).toBeNull();
    expect(discordUrl({ channel: CHANNEL }, null)).toBeNull();
    expect(isDiscordId("12345678901234567")).toBe(true);
  });
});

describe("a person with no picture", () => {
  it("gets the first letter of their name", () => {
    expect(initialOf("mika")).toBe("M");
    expect(initialOf("@kai")).toBe("K");
    expect(initialOf("  ")).toBe("?");
  });
});
