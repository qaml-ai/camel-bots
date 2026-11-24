import type { AppGuild, Bot } from "@/api/types";
import type { BotPageSummary } from "@/api/pages";

export type OwnApp = NonNullable<Bot["app"]>;
export type Step = 1 | 2 | 3 | 4;
export type Setup = { step?: Step; replace?: boolean };
export type Status = "checked" | "marked" | "todo";
/**
 * Our install callback: the server's (the app's `installRedirectUri`), else this site's. Discord needs one OAuth2
 * redirect for the Activity's sign-in, and the client secret makes Add to Discord one screen, which needs this one.
 */
export const redirectFor = (installRedirectUri?: string) =>
  installRedirectUri ?? `${typeof window === "undefined" ? "https://bots.camelai.com" : window.location.origin}/auth/install/callback`;
/** The URL mapping's TARGET on that site: its host and /activity, with no scheme (Discord's field takes none). */
export const mappingFor = (redirect: string) => `${new URL(redirect).host}/activity`;
export const portal = (id: string) => `https://discord.com/developers/applications/${id}`;
export const mappingKey = (id: string) => `camelbots.inDiscord.mapping.${id}`;
export const sharedKey = (id: string) => `camelbots.inDiscord.shared.${id}`;

export function remembered(key: string) {
  try { return !!localStorage.getItem(key); } catch { return false; }
}
export function remember(key: string) {
  try { localStorage.setItem(key, "1"); } catch { /* The current visit still remembers. */ }
}

/** Copy prepares the mapping. Count it once the owner has come back from Discord. */
export function watchMappingReturn(copied: boolean, mark: () => void) {
  if (!copied) return;
  const returned = () => { if (document.visibilityState === "visible") mark(); };
  document.addEventListener("visibilitychange", returned);
  return () => document.removeEventListener("visibilitychange", returned);
}

export function stepStatuses(activity: OwnApp["activity"], marked: boolean): Status[] {
  const secret = activity?.clientSecret && (activity.redirect === "ours" || activity.redirect === "other" || activity.seen);
  return [
    activity?.seen ? "checked" : marked ? "marked" : "todo",
    activity?.on ? "checked" : "todo",
    secret ? "checked" : "todo",
    activity?.seen ? "checked" : "todo",
  ];
}

/**
 * The dashboard can open in Discord: steps 2 and 3 hold. The server answers camel-builder's setup card by the same rule
 * (src/api/apps.ts); keep the two in step.
 */
export function setupReady(activity: OwnApp["activity"]) {
  const status = stepStatuses(activity, false);
  return status[1] === "checked" && status[2] === "checked";
}

export function firstStep(status: Status[]): Step {
  const next = status.indexOf("todo");
  return next < 0 ? 4 : (next + 1) as Step;
}

export function classifySecret(value: string) {
  if (/^\d{17,20}$/.test(value)) return "client-id";
  if (/^[\w-]{20,}\.[\w-]{4,}\.[\w-]{20,}$/.test(value)) return "token";
  return /^[A-Za-z0-9_-]{16,128}$/.test(value) ? "secret" : "invalid";
}

/** Keep Discord's order when two servers are equally small. */
export function bestServer(guilds: AppGuild[]) {
  let best: (AppGuild & { memberCount: number }) | undefined;
  for (const guild of guilds) {
    const n = guild.memberCount;
    if (n !== undefined && n < 25 && (!best || n < best.memberCount)) best = { ...guild, memberCount: n };
  }
  return best;
}

export const memberPage = (rows: BotPageSummary[]) => rows.find(row => (row.access ?? "member") === "member");
export const firstChannel = (bot: Pick<Bot, "bindings">) => bot.bindings.find(row => !row.other && row.channelId);
