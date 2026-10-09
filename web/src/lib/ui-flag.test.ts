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
  it("is the Discord-style UI by default", () => {
    expect(readUi("", memory())).toBe("discord");
    expect(readUi("?mock=seeded&ui=nope", memory())).toBe("discord");
  });
  it("switches to the classic UI with ?ui=classic, and remembers it", () => {
    const storage = memory();
    expect(readUi("?ui=classic&mock=seeded", storage)).toBe("classic");
    expect(storage.items.get("camel-bots:ui")).toBe("classic");
    expect(readUi("?mock=seeded", storage)).toBe("classic");
    expect(readUi("", storage)).toBe("classic");
  });
  it("comes back with ?ui=discord, and stays back", () => {
    const storage = memory({ "camel-bots:ui": "classic" });
    expect(readUi("?ui=discord", storage)).toBe("discord");
    expect(storage.items.size).toBe(0);
    expect(readUi("", storage)).toBe("discord");
  });
  it("ignores an unknown value and keeps what was chosen", () => {
    expect(readUi("?ui=retro", memory({ "camel-bots:ui": "classic" }))).toBe("classic");
  });
  it("treats an older remembered ?ui=discord as the default", () => {
    expect(readUi("", memory({ "camel-bots:ui": "discord" }))).toBe("discord");
  });
  it("still follows the address when storage fails, without remembering", () => {
    expect(readUi("?ui=classic", broken)).toBe("classic");
    expect(readUi("?ui=discord", broken)).toBe("discord");
    expect(readUi("", broken)).toBe("discord");
    expect(readUi("?ui=classic", null)).toBe("classic");
    expect(readUi("", null)).toBe("discord");
  });
});

describe("currentUi", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads this page's address and the browser's storage", () => {
    const localStorage = memory();
    vi.stubGlobal("window", { location: { search: "?ui=classic" }, localStorage });
    expect(currentUi()).toBe("classic");
    expect(localStorage.items.get("camel-bots:ui")).toBe("classic");
    vi.stubGlobal("window", { location: { search: "" }, localStorage });
    expect(currentUi()).toBe("classic");
  });
  it("works when the browser blocks storage", () => {
    vi.stubGlobal("window", blockedWindow("?ui=classic"));
    expect(currentUi()).toBe("classic");
    vi.stubGlobal("window", blockedWindow(""));
    expect(currentUi()).toBe("discord");
  });
});

describe("pageUi", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("keeps this page's UI once a link drops ?ui= from the address, even without storage", async () => {
    const { pageUi } = await import("./ui-flag");
    vi.stubGlobal("window", blockedWindow("?ui=classic"));
    expect(pageUi()).toBe("classic");
    vi.stubGlobal("window", blockedWindow(""));
    expect(pageUi()).toBe("classic");
  });
});
