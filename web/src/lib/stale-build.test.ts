import { describe, expect, it, vi } from "vitest";
import { isStaleBuild, reloadForNewBuild, reloadOnStaleBuild, optionalImport } from "./stale-build";

describe("a page whose code is of another build", () => {
  it("is told from other errors", () => {
    expect(isStaleBuild(new TypeError("Failed to fetch dynamically imported module: https://bots.camelai.com/assets/add-to-discord-GcuD6IuH.js"))).toBe(true);
    expect(isStaleBuild(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isStaleBuild(new Error("Cannot read properties of undefined"))).toBe(false);
  });

  it("reloads once a minute at most", () => {
    const items = new Map<string, string>();
    const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) };
    let reloads = 0;
    const reload = () => void reloads++;
    expect(reloadForNewBuild(storage, reload, 1_000_000)).toBe(true);
    expect(reloadForNewBuild(storage, reload, 1_030_000)).toBe(false);
    expect(reloadForNewBuild(storage, reload, 1_061_000)).toBe(true);
    expect(reloads).toBe(2);
  });

  it("does not reload when storage cannot remember the attempt", () => {
    let reloads = 0;
    const reload = () => void reloads++;
    const denied = () => { throw new Error("Storage disabled"); };
    expect(reloadForNewBuild(null, reload)).toBe(false);
    expect(reloadForNewBuild({ getItem: denied, setItem() {} }, reload)).toBe(false);
    expect(reloadForNewBuild({ getItem: () => null, setItem: denied }, reload)).toBe(false);
    expect(reloads).toBe(0);
  });
});

it("leaves an optional dashboards chunk failure for its gate, without preventing the rejection or reloading", async () => {
  vi.useFakeTimers();
  const events = new EventTarget();
  const replace = vi.fn();
  const setItem = vi.fn();
  vi.stubGlobal("window", {
    addEventListener: events.addEventListener.bind(events),
    sessionStorage: { getItem: () => null, setItem },
    location: { href: "https://bots.example/", replace },
  });
  try {
    reloadOnStaleBuild();
    const failed = (chunk: string) => {
      const event = new Event("vite:preloadError", { cancelable: true });
      Object.assign(event, { payload: new TypeError(`Failed to fetch dynamically imported module: https://bots.example/assets/${chunk}-abc.js`) });
      events.dispatchEvent(event);
      return event;
    };
    expect(failed("dashboards-window").defaultPrevented).toBe(false);
    expect(replace).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    const generic = new TypeError("Importing a module script failed.");
    const missing = optionalImport(async () => {
      const event = new Event("vite:preloadError", { cancelable: true });
      Object.assign(event, { payload: generic });
      events.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      throw generic;
    });
    await expect(missing).rejects.toBe(generic);
    await vi.runAllTimersAsync();
    expect(replace).not.toHaveBeenCalled();
    expect(failed("chat-page").defaultPrevented).toBe(true);
    expect(replace).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("reloads a named required chunk immediately while the optional window loads; only unnamed failures wait", async () => {
  vi.useFakeTimers();
  const events = new EventTarget();
  const replace = vi.fn();
  vi.stubGlobal("window", {
    addEventListener: events.addEventListener.bind(events),
    sessionStorage: { getItem: () => null, setItem: vi.fn() },
    location: { href: "https://bots.example/", replace },
  });
  let release!: () => void;
  const pending = optionalImport(() => new Promise<void>(resolve => { release = resolve; }));
  try {
    reloadOnStaleBuild();
    const required = new Event("vite:preloadError", { cancelable: true });
    Object.assign(required, { payload: new TypeError("Failed to fetch dynamically imported module: https://bots.example/assets/chat-page-abc.js") });
    events.dispatchEvent(required);
    expect(required.defaultPrevented).toBe(true);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    const unnamed = new Event("vite:preloadError", { cancelable: true });
    Object.assign(unnamed, { payload: new TypeError("Importing a module script failed.") });
    events.dispatchEvent(unnamed);
    expect(unnamed.defaultPrevented).toBe(false);
    expect(replace).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    expect(replace).toHaveBeenCalledTimes(2);
  } finally {
    release();
    await pending;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
