// The built-in checks: plain code with no AI, no query and no Discord call, so they run on every message first. Each
// takes what a message says (and what its server allows) and says what it found, or null. Their lists are in
// config.ts. `found` is shown to staff on the card ("Found dlscord-gift.com, which looks like Discord but isn't.").
import { BAIT_WORDS, BLOCKED_WORDS, BRANDS, CAPS, DISCORD_SITES, NEW_LINKS, REPORT_PHRASES, RISKY_FILES, SCAM_PHRASES } from "./config.ts";
import type { ModSettings } from "./settings.ts";

/** A link's site and the rest, lowercase, without its scheme or "www.": { host: "youtube.com", path: "/watch?v=1" }. */
export type Link = { host: string; path: string };

/** What a code check needs to know of a message besides its text. */
export interface Facts {
  mentionsEveryone?: true;
  text: string;
  files: string[];
  /** Their messages in the last 8 seconds, and the same text in the last 60, this one included. */
  recent: number;
  same: number;
  /** An account younger than 3 days, in one of its first 5 messages here. */
  brandNew: boolean;
}

/** What a check found: a short thing to show, and (scam) the site. */
export type Found = { found: string; site?: string };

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

const onSites = (host: string, sites: readonly string[]) => sites.some(site => host === site || host.endsWith(`.${site}`));

const INVITE = /(?:discord(?:app)?\.com\/invite|discord\.gg|dsc\.gg|discord\.me|invite\.gg)\/[\w-]+/gi;

/** An invite to a Discord server (discord.gg/abc, discord.com/invite/abc, with or without https://), unless allowed. */
export function findInvite(text: string, allowed: readonly string[]): string | null {
  for (const match of text.matchAll(INVITE)) if (!allowedBy(allowed, toLink(match[0]))) return match[0];
  return null;
}

/** A link to a site the allowed list doesn't cover. Discord's own sites (and so its invites, the invites check's) are fine. */
export function findLink(text: string, allowed: readonly string[]): string | null {
  for (const link of linksIn(text)) if (!onSites(link.host, DISCORD_SITES) && !allowedBy(allowed, link)) return link.host;
  return null;
}

/** A site's name with lookalike letters undone (0 → o, 1 and l → i, rn → m, cl → d), letters only. */
function undoLookalikes(host: string): string {
  return host.replace(/rn/g, "m").replace(/cl/g, "d").replace(/vv/g, "w").replace(/[1l!|]/g, "i").replace(/0/g, "o")
    .replace(/3/g, "e").replace(/5/g, "s").replace(/[^a-z]/g, "");
}

/** The brand a site pretends to be (BRANDS in config.ts), or null: dlscord.com, discord-gift.ru, steamcommunlty.com. */
export function fakeOf(host: string): string | null {
  if (BRANDS.some(brand => onSites(host, brand.sites))) return null;
  // Lookalike letters (a Cyrillic "о") are undone first: that is how the eye reads the site.
  const shown = fold(host);
  const letters = shown.replace(/[^a-z0-9]/g, "");
  const undone = undoLookalikes(shown);
  const brand = BRANDS.find(found => letters.includes(found.name)
    ? found.nameIsEnough || BAIT_WORDS.some(word => letters.includes(word))
    : undone.includes(found.name));
  return brand ? (brand.name === "discord" ? "Discord" : "Steam") : null;
}

/**
 * A scam link: `strong` for a link dressed up as Discord's or Steam's (a lookalike site) sent as bait, the "scam"
 * rule's (timeout, sweep). Weaker, the "scamline" rule's (the message only): a free-gift line with a link elsewhere,
 * or a lookalike link in a message that warns about it or asks about it. Sites on `allowed` are never touched.
 */
export function findScam(text: string, allowed: readonly string[] = []): (Found & { strong: boolean }) | null {
  const lower = text.toLowerCase();
  const links = linksIn(text).filter(link => !allowedBy(allowed, link));
  for (const link of links) {
    const brand = fakeOf(link.host);
    if (brand) return { found: link.host, site: brand, strong: !REPORT_PHRASES.some(phrase => phrase.test(lower)) };
  }
  const elsewhere = links.find(link => !BRANDS.some(brand => onSites(link.host, brand.sites)));
  return elsewhere && SCAM_PHRASES.some(phrase => phrase.test(lower)) ? { found: elsewhere.host, strong: false } : null;
}

/** Cyrillic and Greek letters that pass for Latin ones, and what they pass for. */
const FAKE = "аеорсухкіѕјһԁ", REAL = "aeopcyxkisjhd";

/** Text as words are compared: lowercase, accents, fancy letters, lookalike letters and zero-width characters folded ("Ｈéck" → "heck"). */
export function fold(text: string): string {
  return text.normalize("NFKD").replace(/[\u00ad\u200b-\u200f\u2060-\u2064\ufeff]|\p{M}+/gu, "").toLowerCase().replace(/[\u0370-\u052f]/g, char => REAL[FAKE.indexOf(char)] ?? char);
}

/** Lookalikes each letter may be written as. */
const LEET: Readonly<Record<string, string>> = { a: "a4@", b: "b8", e: "e3", g: "g9", i: "i1!|", l: "l1|", o: "o0", s: "s5$", t: "t7" };

/**
 * A blocked word as a pattern: the whole word, any case, each letter as itself or a lookalike and maybe stretched
 * ("heeeck", "h3ck"), maybe ending in "s"; spaces in a phrase match any spacing or punctuation ("free-nitro"). Past 3
 * letters it is also matched spelled out with a gap after every letter ("h e c k", "h.e.c.k"), never with a gap
 * missing: "hit the" must not read as "s hit" or "pen is" as "penis".
 */
export function wordPattern(word: string): RegExp | null {
  const letters = fold(word).trim();
  if (!letters) return null;
  const forms = letters.split(/\s+/).map(part => {
    const each = [...part].map(char => `[${(LEET[char] ?? char).replace(/[\\\]^-]/g, "\\$&")}]+`);
    return letters.length > 3 ? `(?:${each.join("")}|${each.join("[\\s._*-]{1,2}")})` : each.join("");
  });
  return new RegExp(`(?<![\\p{L}\\p{N}])${forms.join("[\\s\\p{P}_]*")}(?:e?s)?(?![\\p{L}\\p{N}])`, "u");
}

/** The first of `words` the text has (wordPattern), or null. */
export function findWord(text: string, words: readonly string[]): string | null {
  const plain = fold(text);
  return words.find(word => wordPattern(word)?.test(plain)) ?? null;
}

/** The built-in words and the server's, minus its Words never blocked. */
export function blockedWords(settings: Pick<ModSettings, "blockedWords" | "allowedWords">): string[] {
  const allowed = new Set(listOf(settings.allowedWords).map(fold));
  return [...BLOCKED_WORDS, ...listOf(settings.blockedWords)].filter(word => !allowed.has(fold(word)));
}

/** People and roles mentioned (each once), plus @everyone or @here only when Discord says they pinged. */
export function countMentions(text: string, mentionsEveryone = false): number {
  const named = new Set([...text.matchAll(/<@[!&]?(\d{17,20})>/g)].map(match => match[0].replace("!", "")));
  return named.size + (mentionsEveryone ? (text.match(/@(everyone|here)\b/g) ?? []).length : 0);
}

/** Text without mentions, custom emoji and links: what letters and capitals are counted in. */
const wordsOf = (text: string) => text.replace(/<[@#:a][^>]*>/g, "").replace(/(?:https?:\/\/|www\.)\S+/gi, "");

/** How many letters a message has (mentions, emoji and links left out): the AI skips the shortest. */
export function letterCount(text: string): number {
  return (wordsOf(text).match(/\p{L}/gu) ?? []).length;
}

/** The share (0 to 1) of capitals in a message's letters; null under CAPS.letters. */
export function capsShare(text: string): number | null {
  const words = wordsOf(text);
  const upper = (words.match(/\p{Lu}/gu) ?? []).length;
  const lower = (words.match(/\p{Ll}/gu) ?? []).length;
  return upper + lower < CAPS.letters ? null : upper / (upper + lower);
}

/** A message could be part of a raid: a link, an invite or a mention. */
export function hasLinkOrMention(text: string): boolean {
  return linksIn(text).length > 0 || findInvite(text, []) !== null || countMentions(text) > 0;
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

/** Run one built-in check: what it found, or null. Checks that need text skip empty messages. */
export function runCheck(id: string, facts: Facts, settings: ModSettings): Found | null {
  const { text } = facts;
  const allowed = listOf(settings.allowedSites);
  const hit = (found: string | null) => (found ? { found } : null);
  switch (id) {
    case "scam": case "scamline": {
      const scam = findScam(text, allowed);
      return scam && scam.strong === (id === "scam") ? { found: scam.found, ...(scam.site ? { site: scam.site } : {}) } : null;
    }
    case "files": return hit(facts.files.find(name => RISKY_FILES.some(type => name.toLowerCase().endsWith(type))) ?? null);
    case "invites": return hit(findInvite(text, allowed));
    case "links": return hit(findLink(text, allowed));
    case "newlinks": return facts.brandNew ? hit(linksIn(text)[0]?.host ?? findInvite(text, []) ?? null) : null;
    case "words": return hit(findWord(text, blockedWords(settings)));
    case "mentions": {
      const count = countMentions(text, facts.mentionsEveryone);
      return count > settings.mentionLimit ? { found: `${count}` } : null;
    }
    case "flood": return facts.recent > settings.floodLimit ? { found: `${facts.recent}` } : null;
    case "repeats": return facts.same >= settings.repeatLimit ? { found: `${facts.same}` } : null;
    case "caps": {
      const share = capsShare(text);
      return share !== null && share >= CAPS.share ? { found: `${Math.round(share * 100)}%` } : null;
    }
    default: return null;
  }
}

/** Whether an account (its id says when it was made) is younger than `ms`. */
export function youngerThan(user: string, ms: number, now = Date.now()): boolean {
  return now - accountMadeAt(user) < ms;
}

/** When a Discord account was made, from its id. */
export function accountMadeAt(id: string): number {
  try { return Number(BigInt(id) >> 22n) + 1_420_070_400_000; } catch { return 0; }
}

/** Brand-new for the newlinks check: an account younger than 3 days, in one of its first messages here. */
export const brandNew = (user: string, messagesHere: number, now = Date.now()) =>
  youngerThan(user, NEW_LINKS.accountMs, now) && messagesHere <= NEW_LINKS.messages;
