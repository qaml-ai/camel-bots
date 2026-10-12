import { useEffect } from "react";

/** What a page shows in its browser tab instead of the app's: a title, and the icon as SVG and as a 32 px PNG. */
export type TabIdentity = { title: string; svg: string; png: string };

type Icon = Pick<Element, "getAttribute" | "setAttribute" | "removeAttribute">;
type Tab = { title: string; querySelectorAll(selectors: string): ArrayLike<Icon> };

/**
 * Shows `identity` in the tab: the title, and index.html's `link[rel=icon]` elements pointed at its files. Returns what
 * puts back the title and hrefs that were there (the dev server's staging icons too, vite.config.ts).
 */
export function showTabIdentity(identity: TabIdentity, tab: Tab = document): () => void {
  const title = tab.title;
  const icons = Array.from(tab.querySelectorAll('link[rel="icon"]'), (link) => ({ link, href: link.getAttribute("href") }));
  tab.title = identity.title;
  for (const { link } of icons) link.setAttribute("href", link.getAttribute("type") === "image/svg+xml" ? identity.svg : identity.png);
  return () => {
    tab.title = title;
    for (const { link, href } of icons) {
      if (href === null) link.removeAttribute("href");
      else link.setAttribute("href", href);
    }
  };
}

/** `identity` in the browser tab while the component is mounted; `null`: the app's own. Pass a constant, not a new object. */
export function useTabIdentity(identity: TabIdentity | null) {
  useEffect(() => (identity ? showTabIdentity(identity) : undefined), [identity]);
}
