import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { PagePictureLinks } from "@/api/pages";
import type { DataState } from "./host";
import { usePageHost } from "./host";

/**
 * Kit 5's pictures (spec-pictures.md): a page's picture field holds a picture's id (`pic_` and 26 letters or digits),
 * and the server signs a short-lived link for each id of this bot and this server in what a fetch answered (the
 * answer's `pictures`, as `mentions` names ids). A link loads straight from the tree's picture host, the bucket's,
 * and from nowhere else: not through the image proxy, and never a link the bot's data wrote for another host.
 */

/** A picture's id, as the server makes them (base32: 26 of a to z and 2 to 7) and as a picture field sends one. */
export const PICTURE_ID = /^pic_[a-z2-7]{26}$/;
export const isPictureId = (value: unknown): value is string => typeof value === "string" && PICTURE_ID.test(value);

/**
 * A signed link a picture may load from: https on the picture host itself (no port, no name and password in it).
 * null for anything else, or when the page has no picture host.
 */
export function pictureSrc(url: unknown, host: string | undefined): string | null {
  if (!host || typeof url !== "string") return null;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.hostname !== host) return null;
  return parsed.href;
}

const NONE: PagePictureLinks = {};
const LinksContext = createContext<PagePictureLinks>(NONE);
/** The signed links of the answers a part is drawn in: its own fetches' and those of every block around it. */
export const usePictureLinks = () => useContext(LinksContext);

/**
 * Kit 5, round 3 (code review): a row's window is drawn outside its list, so it gets the links its list was answered
 * with here, as it gets the list's names (render.tsx).
 */
export function PictureLinksScope({ links, children }: { links?: PagePictureLinks; children: ReactNode }) {
  return <LinksContext.Provider value={links ?? NONE}>{children}</LinksContext.Provider>;
}

/** The links of these fetches' answers, for what is drawn inside (merged as MentionsScope merges names). */
export function PicturesScope({ states, indexes, children }: { states: ReadonlyMap<number, DataState>; indexes: readonly number[]; children: ReactNode }) {
  const outer = useContext(LinksContext);
  const answered = indexes.map(index => { const state = states.get(index); return state?.status === "ready" ? state.pictures : undefined; });
  const merged = useMemo(() => answered.reduce<PagePictureLinks>((all, one) => (one && Object.keys(one).length ? { ...all, ...one } : all), outer), [outer, ...answered]); // eslint-disable-line react-hooks/exhaustive-deps
  return <LinksContext.Provider value={merged}>{children}</LinksContext.Provider>;
}

/**
 * Where a picture a page draws loads from, when it is one of the server's: a picture id the answers around it signed,
 * or a signed link itself, on the picture host. null for anything else, which then goes the image proxy's way.
 */
export function usePictureSrc(): (url: unknown) => string | null {
  const host = usePageHost().pictureHost;
  const links = usePictureLinks();
  return (url: unknown) => pictureSrc(isPictureId(url) ? links[url] : url, host);
}
