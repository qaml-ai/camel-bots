import { afterEach, describe, expect, it, vi } from "vitest";
import { useTabIdentity, type TabIdentity } from "./use-tab-identity";

// The tests run in Node, with no React renderer: the hook's effect runs as mounting it would, its cleanup as unmounting.
const effects = vi.hoisted(() => [] as Array<() => void | (() => void)>);
vi.mock("react", () => ({ useEffect: (effect: () => void | (() => void)) => void effects.push(effect) }));

function mount(identity: TabIdentity | null) {
  effects.length = 0;
  useTabIdentity(identity);
  const cleanup = effects.map((effect) => effect());
  return { unmount: () => cleanup.forEach((undo) => undo?.()) };
}

// A browser's document, in memory: index.html's title and icon links.
function page(svg: string, png: string) {
  const link = (attributes: Record<string, string>) => {
    const values = new Map(Object.entries(attributes));
    return {
      values,
      getAttribute: (name: string) => values.get(name) ?? null,
      setAttribute: (name: string, value: string) => void values.set(name, value),
      removeAttribute: (name: string) => void values.delete(name),
    };
  };
  const icons = [link({ rel: "icon", href: png, sizes: "32x32" }), link({ rel: "icon", href: svg, type: "image/svg+xml" })];
  const doc = { title: "Camel", querySelectorAll: (selectors: string) => (selectors === 'link[rel="icon"]' ? icons : []) };
  vi.stubGlobal("document", doc);
  return { doc, hrefs: () => icons.map((icon) => icon.values.get("href")) };
}

const OPS: TabIdentity = { title: "Ops · Camel", svg: "/favicon-ops.svg", png: "/favicon-32-ops.png" };

describe("useTabIdentity", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows the title and icons while mounted, and puts the app's back on unmount", () => {
    const { doc, hrefs } = page("/favicon.svg", "/favicon-32.png");
    const { unmount } = mount(OPS);
    expect(doc.title).toBe("Ops · Camel");
    expect(hrefs()).toEqual(["/favicon-32-ops.png", "/favicon-ops.svg"]);
    unmount();
    expect(doc.title).toBe("Camel");
    expect(hrefs()).toEqual(["/favicon-32.png", "/favicon.svg"]);
  });

  it("puts back what was there: the dev server's staging icons", () => {
    const { doc, hrefs } = page("/favicon-staging.svg", "/favicon-32-staging.png");
    const { unmount } = mount(OPS);
    expect(hrefs()).toEqual(["/favicon-32-ops.png", "/favicon-ops.svg"]);
    unmount();
    expect(doc.title).toBe("Camel");
    expect(hrefs()).toEqual(["/favicon-32-staging.png", "/favicon-staging.svg"]);
  });

  it("null: the app's own title and icons, untouched", () => {
    const { doc, hrefs } = page("/favicon.svg", "/favicon-32.png");
    const { unmount } = mount(null);
    expect(doc.title).toBe("Camel");
    expect(hrefs()).toEqual(["/favicon-32.png", "/favicon.svg"]);
    unmount();
    expect(hrefs()).toEqual(["/favicon-32.png", "/favicon.svg"]);
  });
});
