import { describe, expect, it } from "vitest";
import { isStaleBuild, reloadForNewBuild } from "./stale-build";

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
