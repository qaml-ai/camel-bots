// Reading what people paste (a Twitch name or link, a YouTube channel link, id or @name), YouTube's feed URLs, and
// making outside text safe to show: channel names, titles and games come from Twitch and YouTube, so they are escaped,
// cut, and can never ping (a title "@everyone" or "<@&123>" gets a zero-width space after its @ or <).
import { escapeMarkdown, fillTemplate, fitText } from "../core/index.ts";

export type Link =
  | { platform: "twitch"; key: string }
  | { platform: "youtube"; key: string }
  | { platform: "youtube"; handle: string }
  | { bad: string };

const TWITCH_LINK = /^(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/(\w{1,25})\/?(?:[?#].*)?$/i;
/** A bare Twitch name: staff may paste any (Twitch says if there's no such channel); members' are 4-25, as Twitch's rule. */
const TWITCH_NAME = /^\w{1,25}$/;
const MEMBER_LOGIN = /^\w{4,25}$/;
const YT_CHANNEL = /^(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/channel\/(UC[\w-]+)/i;
const YT_ID = /^UC[\w-]{22}$/;
const YT_HANDLE = /^(?:(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/(?:@|c\/|user\/)|@)([\w.-]{3,100})\/?(?:[?#].*)?$/i;

/** One line of Add channels: which channel it names. */
export function readLink(line: string): Link {
  const text = line.trim().replace(/^<|>$/g, "");
  const twitch = TWITCH_LINK.exec(text);
  if (twitch) return { platform: "twitch", key: twitch[1]!.toLowerCase() };
  const channel = YT_CHANNEL.exec(text);
  if (channel) return { platform: "youtube", key: channel[1]! };
  if (YT_ID.test(text)) return { platform: "youtube", key: text };
  const handle = YT_HANDLE.exec(text);
  if (handle) return { platform: "youtube", handle: handle[1]! };
  if (TWITCH_NAME.test(text)) return { platform: "twitch", key: text.toLowerCase() };
  return { bad: text };
}

/** A Twitch login as members type it (twitch.tv/name or name): 4-25 letters, digits or _. */
export function twitchLogin(text: string): string | null {
  const found = TWITCH_LINK.exec(text.trim()) ?? /^@?(\w+)$/.exec(text.trim());
  const login = found?.[1]?.toLowerCase() ?? "";
  return MEMBER_LOGIN.test(login) ? login : null;
}

/** Which of a YouTube channel's feeds: long videos only, its Shorts, or everything (the fallback). */
export type FeedKind = "uploads" | "shorts" | "all";
const FEEDS = "https://www.youtube.com/feeds/videos.xml?";

export function feedUrl(id: string, kind: FeedKind): string {
  return kind === "all" ? `${FEEDS}channel_id=${id}` : `${FEEDS}playlist_id=UU${kind === "uploads" ? "LF" : "SH"}${id.slice(2)}`;
}

/** A feed URL of ours: its channel and kind; null for any other (another module's feed). */
export function readFeedUrl(url: string): { id: string; kind: FeedKind } | null {
  if (!url.startsWith(FEEDS)) return null;
  const found = /^(?:channel_id=(UC[\w-]+)|playlist_id=UU(LF|SH)([\w-]+))$/.exec(url.slice(FEEDS.length));
  if (!found) return null;
  return found[1] ? { id: found[1], kind: "all" } : { id: `UC${found[3]}`, kind: found[2] === "LF" ? "uploads" : "shorts" };
}

/** A video's id and page from a feed item: a Short's /shorts/ link, or a watch link. */
export function videoOf(item: { id: string; link: string }): { id: string; url: string; short: boolean } {
  const short = item.link.includes("/shorts/");
  const id = item.id.replace(/^yt:video:/, "") || /(?:v=|shorts\/)([\w-]+)/.exec(item.link)?.[1] || item.link;
  return { id, short, url: short ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}` };
}

/** Outside text as it shows: no pings, no markdown of its own, at most `max` characters. */
export function safe(text: string | null | undefined, max = 140): string {
  if (!text) return "";
  const defused = text.replace(/@(everyone|here)/gi, "@​$1").replace(/<([@#])/g, "<​$1");
  return escapeMarkdown(fitText(defused.replace(/\s+/g, " ").trim(), max));
}

/** "3 h 12 min", "45 min". */
export function lengthText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ""}` : `${minutes} min`;
}

/** A message template filled ({ping}, {name}…), an empty {ping} leaving no gap. */
export function fillLine(template: string, values: Record<string, string>): string {
  return fillTemplate(template, values).replace(/ {2,}/g, " ").trim();
}
