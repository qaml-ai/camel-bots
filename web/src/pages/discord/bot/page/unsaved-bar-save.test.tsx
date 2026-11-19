import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hidesSave, UnsavedBar } from "./unsaved-bar";
import { UnsavedGuarded, unsavedGuard, watchSave } from "./unsaved-guard";

vi.mock("@/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

/** An IntersectionObserver the test drives: `see(on)` is what the browser would report. */
function fakeObserver() {
  const live: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
  const options: unknown[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(run: (entries: Array<{ isIntersecting: boolean }>) => void, init: unknown) { live.push(run); options.push(init); }
    observe() {}
    disconnect() {}
  });
  return { see: (on: boolean) => live.forEach(run => run([{ isIntersecting: on }])), options };
}

/** A Form with unsaved changes, watching its own Save the way FormBlock does. */
function changedForm(guard: ReturnType<typeof unsavedGuard>) {
  const who = {};
  guard.report(who, true);
  return { who, stop: watchSave({} as Element, on => guard.sight(who, on)) };
}

const bar = (guard: ReturnType<typeof unsavedGuard>) => renderToStaticMarkup(
  <UnsavedGuarded guard={guard}><UnsavedBar form="f" onReset={() => {}} /></UnsavedGuarded>,
);
const saveHidden = (html: string) => /<button[^>]*invisible[^>]*aria-hidden="true"[^>]*>/.test(html) && html.includes("Save changes");

afterEach(() => vi.unstubAllGlobals());

describe("the bar's Save changes beside a Form's own Save", () => {
  it("leaves it out of sight (keeping its place) while the one changed Form's Save is on screen", () => {
    const seen = fakeObserver(), guard = unsavedGuard();
    changedForm(guard);
    seen.see(true);
    expect(saveHidden(bar(guard))).toBe(true);
    expect(bar(guard)).toContain(">Reset<");
    expect(bar(guard)).toContain("You have unsaved changes.");
  });
  it("shows it once that Save is scrolled out", () => {
    const seen = fakeObserver(), guard = unsavedGuard();
    changedForm(guard);
    seen.see(true);
    seen.see(false);
    expect(saveHidden(bar(guard))).toBe(false);
    expect(bar(guard)).toContain("Save changes");
  });
  it("shows it when one of two changed Forms has its Save off screen", () => {
    const guard = unsavedGuard();
    const first = fakeObserver();
    changedForm(guard);
    first.see(true);
    const second = fakeObserver();
    changedForm(guard);
    second.see(false);
    expect(saveHidden(bar(guard))).toBe(false);
  });
  it("shows it where there is no IntersectionObserver", () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    const guard = unsavedGuard();
    changedForm(guard);
    expect(saveHidden(bar(guard))).toBe(false);
  });
  it("keeps the room under the bar out of what counts as on screen, and lets go on unmount", () => {
    const seen = fakeObserver(), guard = unsavedGuard();
    const { who, stop } = changedForm(guard);
    expect(seen.options).toEqual([{ rootMargin: "0px 0px -0px 0px", threshold: 1 }]);
    seen.see(true);
    expect(guard.covered()).toBe(true);
    stop();
    expect(guard.covered()).toBe(false);
    guard.report(who, false);
  });
  it("counts a Save cut by the page edge as off screen (the whole button must be in view)", () => {
    const seen = fakeObserver(), guard = unsavedGuard();
    changedForm(guard);
    expect((seen.options[0] as { threshold: number }).threshold).toBe(1);
    seen.see(false); // the browser reports a partly visible button as not intersecting at threshold 1
    expect(saveHidden(bar(guard))).toBe(false);
  });
  it("never hides the bar's Save while it has the keyboard focus", () => {
    expect(hidesSave(true, false)).toBe(true);
    expect(hidesSave(true, true)).toBe(false);
    expect(hidesSave(false, false)).toBe(false);
  });
});
