import type { BotEvent } from "../types.ts";
import { CAMEL_APP_RULES } from "../shared/camel-app-rules.ts";

// The numbers live in src/shared, so the web app's create flow says the same ones.
export { CAMEL_APP_RULES };

const r = CAMEL_APP_RULES;
export const camelRuleMessage = {
  camel_app_dm_not_used: `Not sent: bots on Camel's app can DM only their owner and people who used the bot in the last ${r.dmUsedWithinDays} days (a command, a button or form, or a message to it). Welcome DMs, DMs to a whole role or server, and DMs to anyone else need your own app: ask camel-builder to move this bot.`,
  camel_app_dm_count: `Not sent: bots on Camel's app can send ${r.dmPerHour} DMs an hour and ${r.dmPerDay} a day, and one person's bots together ${r.ownerDmPerHour} an hour and ${r.ownerDmPerDay} a day. For more, move this bot to your own app: ask camel-builder.`,
  camel_app_dm_invite: "Not sent: bots on Camel's app can't put server invite links in DMs. Post the invite in a channel, or move this bot to your own app: ask camel-builder.",
  camel_app_kick_ban: `Not done: bots on Camel's app can kick or ban ${r.kickBanPerHour} people an hour and ${r.kickBanPerDay} a day. For raids or big clean-ups, move this bot to your own app: ask camel-builder.`,
  camel_app_dm_ceiling: "Not sent: bots on Camel's app have sent too many DMs this hour, so DMs are paused for every bot on it. Try again later, or move this bot to your own app: ask camel-builder.",
};
export type CamelRule = keyof typeof camelRuleMessage;

export function countRefusal(action: string, hour: number, day: number, allDms: number, ownerHour: number, ownerDay: number): CamelRule | undefined {
  if (action === "dm") {
    if (allDms > r.allDmsPerHour) return "camel_app_dm_ceiling";
    if (hour > r.dmPerHour || day > r.dmPerDay || ownerHour > r.ownerDmPerHour || ownerDay > r.ownerDmPerDay) return "camel_app_dm_count";
  } else if (hour > r.kickBanPerHour || day > r.kickBanPerDay) return "camel_app_kick_ban";
}

// Markdown links, autolinks and bare domains all occur in Discord messages.
const urlToken = /(?<![\w%-])(?:https?:\/\/|[\w%-]+(?:\.|%2e))[^\s<>()\[\]{}"'\x60|]*/gi;

function inviteIn(text: string): boolean {
  for (const [matched] of text.matchAll(urlToken)) {
    const token = matched.replace(/[.,!;:*~]+$/, "");
    try {
      const url = new URL(/^https?:\/\//i.test(token) ? token : "https://" + token);
      const host = url.hostname.toLowerCase().replace(/\.$/, "");
      const bare = host.replace(/^www\./, "");
      if (["discord.gg", "dsc.gg", "discord.me", "discord.io", "invite.gg"].includes(bare)) return true;
      if (bare !== "disboard.org" && !/(^|\.)discord(?:app)?\.com$/.test(host)) continue;
      // Decode path separators and letters before resolving any remaining dot segments.
      const path = url.pathname.replace(/%([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      const normalized = new URL(url.origin + path.replace(/\/{2,}/g, "/")).pathname.toLowerCase();
      if (normalized.startsWith(bare === "disboard.org" ? "/server/join/" : "/invite/")) return true;
    } catch { /* A URL-like word can be plain text. */ }
  }
  return /(?:^|[\s<(\[|*_])discord\.gg\/[\w-]+/i.test(text);
}

/** What a server invite link becomes in an AI's streamed DM answer on Camel's app (`withoutInvites`). */
export const INVITE_REMOVED = "(invite link removed)";

/**
 * The text with every server invite link replaced by `INVITE_REMOVED`, found as `hasDmInvite` finds them. An AI's
 * streamed answer in a DM goes out a piece at a time, so it can't be refused whole like a bot's own send: the link goes
 * and the rest of the answer stays.
 */
export function withoutInvites(text: string): string {
  const replaced = text.replace(urlToken, matched => {
    const token = matched.replace(/[.,!;:*~]+$/, "");
    return inviteIn(token) ? INVITE_REMOVED + matched.slice(token.length) : matched;
  });
  return replaced.replace(/(^|[\s<(\[|*_])discord\.gg\/[\w-]+/gi, (_, before: string) => before + INVITE_REMOVED);
}

/** Inspect strings separately, including nested embed fields and layout components. */
export function hasDmInvite(payload: { content?: string | null; embeds?: unknown[]; components?: unknown[] }): boolean {
  const visit = (value: unknown, component: boolean): boolean => {
    if (!value || typeof value !== "object") return false;
    return Object.entries(value).some(([key, child]) => typeof child === "string"
      ? (!component || ["url", "content", "label", "description"].includes(key)) && inviteIn(child)
      : visit(child, component));
  };
  return inviteIn(payload.content ?? "") || visit(payload.embeds, false) || visit(payload.components, true);
}

/** Whether this person's action allows this bot to DM them. The router identifies its own messages in the ledger. */
export function choseForDm(event: BotEvent): boolean {
  if (!event.user || !("bot" in event.user) || event.user.bot !== false) return false;
  if (event.kind === "command" || event.kind === "interaction") return true;
  if (event.kind === "message") return !event.message.fromBot && (event.guild === null || event.dmChoice === true);
  return event.kind === "reaction" && event.action === "add" && event.dmChoice === true;
}
