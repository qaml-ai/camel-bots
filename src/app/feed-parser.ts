import { createHash } from "node:crypto";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { FeedItem } from "../types.ts";
import { HostError } from "../discord/index.ts";

export const FEED_LIMITS = Object.freeze({
  perBot: 20, perOwner: 100, distinct: 5000, bytes: 1024 * 1024, items: 50, summary: 4000, cacheMs: 300_000, readsPerMinute: 30,
  /** Other people's servers and DMs share half of one bot's watches. */
  othersPerBot: 10,
  /** Other people's servers and DMs share half across one owner's bots. */
  othersPerOwner: 50,
  /** New items a poll sends each bot at most (the newest): a feed renumbering its items sends these, not all 50. */
  eventsPerPoll: 10,
  /** Seen item IDs a feed remembers, and for how long: an item older than both may come again. */
  seen: 1000, seenMs: 30 * 86400_000,
});

export function feedUrl(input: string): string {
  let url: URL;
  try { url = new URL(input); } catch { throw new HostError("A feed needs a valid HTTPS URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.href.length > 2048) throw new HostError("A feed needs a public HTTPS URL without credentials, at most 2048 characters");
  url.hash = "";
  return url.href;
}

const array = (x: any): any[] => x === undefined ? [] : Array.isArray(x) ? x : [x];
const text = (x: any): string => x == null ? "" : Array.isArray(x) ? x.map(text).join(" ") : typeof x === "object"
  ? Object.entries(x).filter(([key]) => !key.startsWith("@_")).map(([, value]) => text(value)).join(" ") : String(x);
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/** Text of HTML a feed escaped or wrapped in CDATA: without its tags, its entities decoded. */
const plain = (x: any, limit: number) => text(x).replace(/<(br|\/p|\/li|\/h\d)\b[^>]*>/gi, "\n").replace(/<[^>]*>/g, "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, name: string) => {
  const code = name[0] === "#" ? (name[1]?.toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1))) : undefined;
  return code === undefined ? ENTITIES[name.toLowerCase()] ?? all : code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
}).replace(/[ \t\r\f\v]+/g, " ").replace(/ ?\n[\s]*\n\s*/g, "\n\n").trim().slice(0, limit);
const link = (x: any, base: string): string => {
  if (!text(x)) return "";
  try { const url = new URL(text(x), base); return ["https:", "http:"].includes(url.protocol) ? url.href.slice(0, 2048) : ""; } catch { return ""; }
};

/**
 * RSS 2.0 or Atom (YouTube's channel feeds: Atom with media:group) as at most 50 items, newest first. No DTDs or
 * entities beyond XML's own; the parser refuses deep nesting and prototype keys. Namespace prefixes are dropped.
 */
export function parseFeed(xml: string, url: string): FeedItem[] {
  if (Buffer.byteLength(xml) > FEED_LIMITS.bytes) throw new HostError("Feed exceeds 1 MiB");
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new HostError("Feed DTDs and entities are not supported");
  if (XMLValidator.validate(xml) !== true) throw new HostError("Feed is not valid XML");
  const doc = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, parseTagValue: false, parseAttributeValue: false, trimValues: true, maxNestedTags: 100 }).parse(xml);
  const atom = doc.feed !== undefined;
  const root = atom ? doc.feed : doc.rss?.channel;
  if (root === undefined) throw new HostError("Expected an RSS 2.0 or Atom feed (the site may have returned HTML)");
  const items = array(atom ? root.entry : root.item).map((entry): FeedItem => {
    const media = entry["group"] ?? entry;
    // RSS's <link> is text; Atom's (and an atom:link inside RSS) an element whose href is the page when it has no rel or rel="alternate".
    const links = array(entry.link);
    const href = links.find(l => typeof l === "string") ?? links.find(l => !l["@_rel"] || l["@_rel"] === "alternate")?.["@_href"];
    const itemLink = link(href, url);
    const title = plain(entry.title ?? media["title"], 512);
    const date = text(entry.published ?? entry.pubDate ?? entry.updated);
    const thumbnail = array(media["thumbnail"])[0]?.["@_url"] ?? array(entry.enclosure).find(e => text(e["@_type"]).startsWith("image/"))?.["@_url"];
    const image = thumbnail ? link(thumbnail, url) : "";
    const id = text(entry.id ?? entry.guid) || itemLink || createHash("sha256").update(`${title}\n${date}`).digest("hex");
    return { id: id.length > 1024 ? createHash("sha256").update(id).digest("hex") : id, title, link: itemLink, published: Number.isNaN(Date.parse(date)) ? null : new Date(date).toISOString(),
      author: plain(atom ? array(entry.author)[0]?.name ?? array(root.author)[0]?.name : entry.author ?? entry["creator"], 256) || null,
      summary: plain(entry.summary ?? entry.description ?? media["description"] ?? entry.content ?? entry["encoded"], FEED_LIMITS.summary), ...(image ? { image } : {}) };
  });
  return [...new Map(items.map(item => [item.id, item])).values()].sort((a, b) => (Date.parse(b.published ?? "") || 0) - (Date.parse(a.published ?? "") || 0)).slice(0, FEED_LIMITS.items);
}
