import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PageNode } from "@shared/pages";
import { useShown } from "./shown";
import { html, lit, ready, treeOf } from "./test-host";

/**
 * A fold's title can come from data and turn empty or back (code review, kit 3): the Section must call the same hooks
 * either way, so it never draws with fewer hooks than the time before. Its own `useShown` is the hook a return before
 * it would skip; this file watches it (a mock for the whole file, so it sits apart from kit3-parts.test.tsx).
 */
vi.mock("./shown", async importOriginal => {
  const real = await importOriginal<typeof import("./shown")>();
  return { ...real, useShown: vi.fn(real.useShown) };
});

const node = (t: string, p: Record<string, unknown> = {}, c?: unknown[]) => ({ t, p, ...(c ? { c } : {}) }) as unknown as PageNode;
const fold = node("Section", { title: { data: 0, path: ["title"] }, fold: lit(true) }, [node("Text", {}, [lit("the answer inside")])]);
const page = (title: string) => html({ tree: treeOf([fold], [{ name: "d", args: {} }]), data: { 0: ready({ title }) } });
const calls = () => vi.mocked(useShown).mock.calls.map(([nodes]) => nodes);

describe("a fold whose title comes from data", () => {
  beforeEach(() => vi.mocked(useShown).mockClear());
  it("is a closed fold with words, its parts unread, the Section's hook called before it returns", () => {
    const out = page("Can I trade?");
    expect(out).toContain('class="dash-fold-title">Can I trade?<');
    expect(out).toContain('aria-expanded="false"');
    expect(out).not.toContain("the answer inside");
    // The page's own call over its parts, then the Section's, over none: a closed fold reads nothing yet.
    expect(calls()).toContainEqual([]);
    expect(calls().filter(nodes => nodes.includes(fold.c![0] as PageNode))).toHaveLength(0);
  });
  it("is a plain Section with no words, its parts drawn and read, by the same hook", () => {
    const out = page("");
    expect(out).not.toContain("dash-fold");
    expect(out).toContain("the answer inside");
    expect(calls().some(nodes => nodes.includes(fold.c![0] as PageNode))).toBe(true);
  });
  it("draws either way, back and forth, without a throw", () => {
    for (const title of ["FAQ", "", "FAQ", ""]) expect(() => page(title)).not.toThrow();
  });
});
