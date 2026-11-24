import { describe, expect, it, vi } from "vitest";
import { bestServer, classifySecret, firstStep, setupReady, stepStatuses, watchMappingReturn, type OwnApp } from "./logic";

const activity = (patch: Partial<NonNullable<OwnApp["activity"]>> = {}) => ({
  on: false, redirect: null, clientSecret: false, seen: false, ...patch,
});

describe("setup progress", () => {
  it("marks the mapping only after copying and returning to a visible tab", () => {
    const tab = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", tab);
    const mark = vi.fn();
    try {
      watchMappingReturn(false, mark);
      tab.dispatchEvent(new Event("visibilitychange"));
      const stop = watchMappingReturn(true, mark);
      tab.visibilityState = "hidden";
      tab.dispatchEvent(new Event("visibilitychange"));
      expect(mark).not.toHaveBeenCalled();
      tab.visibilityState = "visible";
      tab.dispatchEvent(new Event("visibilitychange"));
      expect(mark).toHaveBeenCalledOnce();
      stop?.();
      tab.dispatchEvent(new Event("visibilitychange"));
      expect(mark).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });
  it("opens the earliest unfinished step, including on an older bot response", () => {
    const todo = stepStatuses(undefined, false);
    expect(todo).toEqual(["todo", "todo", "todo", "todo"]);
    expect(firstStep(todo)).toBe(1);
    const marked = stepStatuses(activity(), true);
    expect(marked).toEqual(["marked", "todo", "todo", "todo"]);
    expect(firstStep(marked)).toBe(2);
    expect(firstStep(stepStatuses(activity({ on: true }), true))).toBe(3);
  });
  it("needs the secret and evidence of a redirect for step 3", () => {
    for (const redirect of [null, "none", "ours", "other"] as const) {
      expect(stepStatuses(activity({ redirect }), false)[2]).toBe("todo");
      const status = stepStatuses(activity({ on: true, clientSecret: true, redirect }), true);
      expect(firstStep(status)).toBe(redirect === "ours" || redirect === "other" ? 4 : 3);
    }
  });
  it("is ready to open in Discord with Activities on and the secret with a redirect (or an open that proves one)", () => {
    expect(setupReady(undefined)).toBe(false);
    expect(setupReady(activity({ on: true, clientSecret: true, redirect: "ours" }))).toBe(true);
    expect(setupReady(activity({ on: true, clientSecret: true, redirect: "other" }))).toBe(true);
    expect(setupReady(activity({ on: true, clientSecret: true, redirect: "none" }))).toBe(false);
    expect(setupReady(activity({ on: true, clientSecret: true, redirect: "none", seen: true }))).toBe(true);
    expect(setupReady(activity({ on: false, clientSecret: true, redirect: "ours" }))).toBe(false);
    expect(setupReady(activity({ on: true, redirect: "ours" }))).toBe(false);
  });
  it("an observed open checks the mapping, redirect evidence and launch independently of the local flag", () => {
    expect(stepStatuses(activity({ seen: true }), false)).toEqual(["checked", "todo", "todo", "checked"]);
    const checked = stepStatuses(activity({ on: true, seen: true, clientSecret: true }), false);
    expect(checked).toEqual(Array(4).fill("checked"));
    expect(firstStep(checked)).toBe(4);
  });
});

it.each([
  ["1300000000000000099", "client-id"], ["1".repeat(17), "client-id"], ["1".repeat(20), "client-id"],
  [`${"a".repeat(20)}.abcd.${"x".repeat(20)}`, "token"],
  ["garbage", "invalid"], ["a".repeat(129), "invalid"], ["embedded space in secret", "invalid"],
  ["example_only-0123456789", "secret"],
])("classifies paste %# in the browser", (input, kind) => expect(classifySecret(input)).toBe(kind));

it("picks the smallest eligible server, keeping the first tie and ignoring unknown counts", () => {
  const guild = (id: string, memberCount?: number) => ({ id, name: id, memberCount });
  expect(bestServer([guild("large", 25), guild("unknown"), guild("small", 24), guild("best", 2), guild("tie", 2)])?.id).toBe("best");
  expect(bestServer([guild("large", 25), guild("big", 340)])).toBeUndefined();
  expect(bestServer([guild("unknown")])).toBeUndefined();
  expect(bestServer([])).toBeUndefined();
});
