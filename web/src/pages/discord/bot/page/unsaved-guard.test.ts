import { describe, expect, it, vi } from "vitest";
import { unsavedGuard } from "./unsaved-guard";

describe("the guard for unsaved settings", () => {
  it("runs a press while nothing is unsaved, and holds nothing back", () => {
    const guard = unsavedGuard();
    const go = vi.fn();
    guard.leave(go);
    expect(go).toHaveBeenCalledTimes(1);
    expect(guard.unsaved()).toBe(false);
    expect(guard.asked()).toBe(0);
  });
  it("holds a press back while a block is unsaved, and tells the bar each time", () => {
    const guard = unsavedGuard();
    const block = {}, go = vi.fn(), bar = vi.fn();
    const stop = guard.subscribe(bar);
    guard.report(block, true);
    expect(guard.unsaved()).toBe(true);
    guard.leave(go);
    expect([go.mock.calls.length, guard.asked(), bar.mock.calls.length]).toEqual([0, 1, 1]);
    guard.leave(go);
    expect([go.mock.calls.length, guard.asked(), bar.mock.calls.length]).toEqual([0, 2, 2]);
    // After Save or Reset the block has nothing unsaved, and everything works again.
    guard.report(block, false);
    guard.leave(go);
    expect([go.mock.calls.length, guard.asked(), bar.mock.calls.length]).toEqual([1, 2, 2]);
    // A bar that is gone hears nothing more.
    stop();
    guard.report(block, true);
    guard.leave(go);
    expect([go.mock.calls.length, guard.asked(), bar.mock.calls.length]).toEqual([1, 3, 2]);
  });
  it("is held by each unsaved block: one that is saved does not open the way for another", () => {
    const guard = unsavedGuard();
    const first = {}, second = {}, go = vi.fn();
    guard.report(first, true);
    guard.report(second, true);
    guard.report(first, false);
    guard.leave(go);
    expect(go).not.toHaveBeenCalled();
    guard.report(second, false);
    guard.leave(go);
    expect(go).toHaveBeenCalledTimes(1);
  });
  it("forgets a block that goes away, which says so as it leaves: a block that is gone never holds a press back", () => {
    const guard = unsavedGuard();
    const block = {}, go = vi.fn();
    guard.report(block, true);
    // What SettingsRows says when it is taken off the page, whatever it said before.
    guard.report(block, false);
    guard.report({}, false);
    expect(guard.unsaved()).toBe(false);
    guard.leave(go);
    expect(go).toHaveBeenCalledTimes(1);
    expect(guard.asked()).toBe(0);
  });
  it("under another guard (a row of tabs on a page) holds back only for its own blocks, and the one above for them too", () => {
    const surface = unsavedGuard();
    const tabs = unsavedGuard(surface);
    const outside = {}, inside = {}, go = vi.fn(), bar = vi.fn();
    surface.subscribe(bar);
    // A Settings block beside the tabs: the tabs still move, the page does not.
    surface.report(outside, true);
    tabs.leave(go);
    expect(go).toHaveBeenCalledTimes(1);
    surface.leave(go);
    expect([go.mock.calls.length, surface.asked(), bar.mock.calls.length]).toEqual([1, 1, 1]);
    surface.report(outside, false);
    // A block in the shown tab: neither moves, and the press held back at the tabs is counted where the bar listens.
    tabs.report(inside, true);
    expect([tabs.unsaved(), surface.unsaved()]).toEqual([true, true]);
    tabs.leave(go);
    expect([go.mock.calls.length, surface.asked(), tabs.asked(), bar.mock.calls.length]).toEqual([1, 2, 2, 2]);
    surface.leave(go);
    expect([go.mock.calls.length, surface.asked()]).toEqual([1, 3]);
    tabs.report(inside, false);
    expect([tabs.unsaved(), surface.unsaved()]).toEqual([false, false]);
    tabs.leave(go);
    surface.leave(go);
    expect(go).toHaveBeenCalledTimes(3);
  });
});
