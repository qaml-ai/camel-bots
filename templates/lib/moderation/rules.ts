// Automod's cheap checks: plain code with no AI, no query and no Discord call, so they run on every message first. Each
// takes a message's text (and what its settings allow) and says what it found, or null. Their lists and patterns are
// in config.ts.
import { BAIT_WORDS, BRANDS, CAPS_MIN_LETTERS, DISCORD_SITES, SCAM_PHRASES } from "./config.ts";

/** A link's site and the rest, lowercase, without its scheme or "www.": { host: "youtube.com", path: "/watch?v=1" }. */
export type Link = { host: string; path: string };

/** A comma- or line-separated list as typed in /settings, trimmed, without empty entries. */
export function listOf(text: string): string[] {
  return text.split(/[,\n]/).map(entry => entry.trim()).filter(Boolean);
}

/** The links Discord shows as links in a message: http(s):// and www. ones. */
export function linksIn(text: string): Link[] {
  return [...text.matchAll(/(?:https?:\/\/|www\.)[^\s<>"'`)\]]+/gi)].map(match => toLink(match[0]));
}

/** "https://www.YouTube.com/watch?v=1" → { host: "youtube.com", path: "/watch?v=1" }. A typed site ("youtube.com") too. */
export function toLink(url: string): Link {
  const bare = url.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^www\./, "");
  const cut = bare.search(/[/?#]/);
  const authority = cut < 0 ? bare : bare.slice(0, cut);
  // "discord.com@evil.example/…" goes to evil.example: what is before an @ is a user name.
  const host = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d+$/, "").replace(/\.+$/, "");
  return { host, path: cut < 0 ? "" : bare.slice(cut).replace(/\/+$/, "") };
}

/** Whether a list of sites covers a link: "youtube.com" covers m.youtube.com; "discord.gg/abc" covers that path only. */
export function allowedBy(sites: readonly string[], link: Link): boolean {
  return sites.some(site => {
    const allowed = toLink(site);
    if (!allowed.host) return false;
    if (allowed.path) return link.host === allowed.host && (link.path === allowed.path || link.path.startsWith(`${allowed.path}/`));
    return link.host === allowed.host || link.host.endsWith(`.${allowed.host}`);
  });
}

function onSites(host: string, sites: readonly string[]): boolean {
  return sites.some(site => host === site || host.endsWith(`.${site}`));
}

/** An invite to a Discord server (discord.gg/abc, discord.com/invite/abc, with or without https://), unless allowed. */
export function findInvite(text: string, allowed: readonly string[]): string | null {
  for (const match of text.matchAll(/(?:discord(?:app)?\.com\/invite|discord\.gg|dsc\.gg|discord\.me|invite\.gg)\/[\w-]+/gi)) {
    if (!allowedBy(allowed, toLink(match[0]))) return match[0];
  }
  return null;
}

/** A link to a site the allowed list doesn't cover. Discord's own sites (and so its invites, the invites rule's) are fine. */
export function findLink(text: string, allowed: readonly string[]): string | null {
  for (const link of linksIn(text)) {
    if (!onSites(link.host, DISCORD_SITES) && !allowedBy(allowed, link)) return link.host;
  }
  return null;
}

/** A site's name with lookalike letters undone (0 → o, 1 and l → i, rn → m, cl → d), letters only. */
function undoLookalikes(host: string): string {
  return host.replace(/rn/g, "m").replace(/cl/g, "d").replace(/vv/g, "w").replace(/[1l!|]/g, "i").replace(/0/g, "o")
    .replace(/3/g, "e").replace(/5/g, "s").replace(/[^a-z]/g, "");
}

/** Whether a site pretends to be Discord's or Steam's (BRANDS in config.ts): dlscord.com, discord-gift.ru, steamcommunlty.com. */
export function looksFake(host: string): boolean {
  if (BRANDS.some(brand => onSites(host, brand.sites))) return false;
  const letters = host.replace(/[^a-z0-9]/g, "");
  const undone = undoLookalikes(host);
  return BRANDS.some(brand => letters.includes(brand.name)
    ? brand.nameIsEnough || BAIT_WORDS.some(word => letters.includes(word))
    : undone.includes(brand.name));
}

/** A scam: a link dressed up as Discord's or Steam's, or a fake-gift line ("free nitro") with a link to anywhere else. */
export function findScam(text: string): string | null {
  const links = linksIn(text);
  const fake = links.find(link => looksFake(link.host));
  if (fake) return fake.host;
  if (!links.some(link => !BRANDS.some(brand => onSites(link.host, brand.sites)))) return null;
  const lower = text.toLowerCase();
  for (const phrase of SCAM_PHRASES) {
    const found = phrase.exec(lower);
    if (found) return found[0];
  }
  return null;
}

/** Text as words are compared: lowercase, accents and fancy letters folded ("Ｈéck" → "heck"). */
export function fold(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
}

/** Lookalikes each letter may be written as. */
const LEET: Readonly<Record<string, string>> = { a: "a4@", b: "b8", e: "e3", g: "g9", i: "i1!|", l: "l1|", o: "o0", s: "s5$", t: "t7" };

/**
 * A blocked word as a pattern: the whole word, any case, each letter as itself or a lookalike and maybe stretched
 * ("heeeck", "h3ck"), maybe ending in "s"; spaces in a phrase match any spacing or punctuation ("free-nitro").
 */
export function wordPattern(word: string): RegExp | null {
  const letters = fold(word).trim();
  if (!letters) return null;
  const body = [...letters].map(char => {
    if (/\s/.test(char)) return "[\\s\\p{P}_]*";
    const options = (LEET[char] ?? char).replace(/[\\\]^-]/g, "\\$&");
    return `[${options}]+`;
  }).join("");
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?:e?s)?(?![\\p{L}\\p{N}])`, "u");
}

/** The first of `words` the text has (wordPattern), or null. */
export function findWord(text: string, words: readonly string[]): string | null {
  const plain = fold(text);
  for (const word of words) {
    if (wordPattern(word)?.test(plain)) return word;
  }
  return null;
}

/** People and roles mentioned (each once), and @everyone or @here. */
export function countMentions(text: string): number {
  const named = new Set([...text.matchAll(/<@[!&]?(\d{17,20})>/g)].map(match => match[0].replace("!", "")));
  return named.size + (text.match(/@(everyone|here)\b/g) ?? []).length;
}

/** The share (0 to 1) of a message's letters in capitals, mentions, emoji and links left out; null under CAPS_MIN_LETTERS. */
export function capsShare(text: string): number | null {
  const words = text.replace(/<[@#:at][^>]*>/g, "").replace(/(?:https?:\/\/|www\.)\S+/gi, "");
  const upper = (words.match(/\p{Lu}/gu) ?? []).length;
  const lower = (words.match(/\p{Ll}/gu) ?? []).length;
  return upper + lower < CAPS_MIN_LETTERS ? null : upper / (upper + lower);
}

/** What repeats are compared by: the text folded (case, accents, spacing), as a short hash. */
export function textKey(text: string): string {
  const folded = fold(text).replace(/\s+/g, " ").trim();
  let hash = 0x811c9dc5;
  for (let i = 0; i < folded.length; i++) {
    hash ^= folded.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${folded.length}:${(hash >>> 0).toString(16)}`;
}
