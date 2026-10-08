import { afterEach, describe, expect, it, vi } from "vitest";
import { currentUi, readUi } from "./ui-flag";

function memory(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}
const broken = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
  removeItem: () => {
    throw new Error("SecurityError");
  },
};

const blockedWindow = (search: string) => ({
  location: { search },
  get localStorage(): Storage {
    throw new Error("SecurityError");
  },
});

describe("readUi", () => {
  it("is the current UI unless switched on", () => {
    expect(readUi("", memory())).toBe("classic");
    expect(readUi("?mock=seeded&ui=nope", memory())).toBe("classic");
  });
  it("turns on with ?ui=discord and remembers it", () => {
    const storage = memory();
    expect(readUi("?ui=discord&mock=seeded", storage)).toBe("discord");
    expect(readUi("?mock=seeded", storage)).toBe("discord");
    expect(readUi("", storage)).toBe("discord");
  });
  it("turns off with ?ui=classic, and stays off", () => {
    const storage = memory({ "camel-bots:ui": "discord" });
    expect(readUi("?ui=classic", storage)).toBe("classic");
    expect(storage.items.size).toBe(0);
    expect(readUi("", storage)).toBe("classic");
  });
  it("ignores an unknown value and keeps what was chosen", () => {
    expect(readUi("?ui=retro", memory({ "camel-bots:ui": "discord" }))).toBe("discord");
  });
  it("still follows the address when storage fails, without remembering", () => {
    expect(readUi("?ui=discord", broken)).toBe("discord");
    expect(readUi("?ui=classic", broken)).toBe("classic");
    expect(readUi("", broken)).toBe("classic");
    expect(readUi("?ui=discord", null)).toBe("discord");
    expect(readUi("", null)).toBe("classic");
  });
});

describe("currentUi", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads this page's address and the browser's storage", () => {
    const localStorage = memory();
    vi.stubGlobal("window", { location: { search: "?ui=discord" }, localStorage });
    expect(currentUi()).toBe("discord");
    expect(localStorage.items.get("camel-bots:ui")).toBe("discord");
    vi.stubGlobal("window", { location: { search: "" }, localStorage });
    expect(currentUi()).toBe("discord");
  });
  it("works when the browser blocks storage", () => {
    vi.stubGlobal("window", blockedWindow("?ui=discord"));
    expect(currentUi()).toBe("discord");
    vi.stubGlobal("window", blockedWindow(""));
    expect(currentUi()).toBe("classic");
  });
});

describe("pageUi", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("keeps this page's UI once a link drops ?ui= from the address, even without storage", async () => {
    const { pageUi } = await import("./ui-flag");
    vi.stubGlobal("window", blockedWindow("?ui=discord"));
    expect(pageUi()).toBe("discord");
    vi.stubGlobal("window", blockedWindow(""));
    expect(pageUi()).toBe("discord");
  });
});
