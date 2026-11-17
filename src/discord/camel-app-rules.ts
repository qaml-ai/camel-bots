import type { BotEvent } from "../types.ts";

export const CAMEL_APP_RULES = Object.freeze({
  dmUsedWithinDays: 7, dmPerHour: 20, dmPerDay: 100, kickBanPerHour: 10, kickBanPerDay: 30, allDmsPerHour: 200,
});

const r = CAMEL_APP_RULES;
export const camelRuleMessage = {
  camel_app_dm_not_used: `Not sent: bots on Camel's app can DM only their owner and people who used the bot in the last ${r.dmUsedWithinDays} days (a command, a button or form, or a message to it). Welcome DMs, DMs to a whole role or server, and DMs to anyone else need your own app: ask camel-builder to move this bot.`,
  camel_app_dm_count: `Not sent: bots on Camel's app can send ${r.dmPerHour} DMs an hour and ${r.dmPerDay} a day. For more, move this bot to your own app: ask camel-builder.`,
  camel_app_dm_invite: "Not sent: bots on Camel's app can't put server invite links in DMs. Post the invite in a channel, or move this bot to your own app: ask camel-builder.",
  camel_app_kick_ban: `Not done: bots on Camel's app can kick or ban ${r.kickBanPerHour} people an hour and ${r.kickBanPerDay} a day. For raids or big clean-ups, move this bot to your own app: ask camel-builder.`,
  camel_app_dm_ceiling: "Not sent: bots on Camel's app have sent too many DMs this hour, so DMs are paused for every bot on it. Try again later, or move this bot to your own app: ask camel-builder.",
};
export type CamelRule = keyof typeof camelRuleMessage;

export function countRefusal(action: string, hour: number, day: number, allDms: number): CamelRule | undefined {
  if (action === "dm") {
    if (allDms > r.allDmsPerHour) return "camel_app_dm_ceiling";
    if (hour > r.dmPerHour || day > r.dmPerDay) return "camel_app_dm_count";
  } else if (hour > r.kickBanPerHour || day > r.kickBanPerDay) return "camel_app_kick_ban";
}

const invite = /\b(?:discord\.gg\/|discord(?:app)?\.com\/invite\/)[\w-]+/i;

/** Includes nested layout text, media and buttons. Component ids and attachment names aren't displayed links. */
export function hasDmInvite(payload: { content?: string | null; embeds?: unknown[]; components?: unknown[] }): boolean {
  const component = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return false;
    return Object.entries(value).some(([key, child]) =>
      typeof child === "string" ? ["url", "content", "label", "description"].includes(key) && invite.test(child) : component(child));
  };
  return invite.test(payload.content ?? "") || invite.test(JSON.stringify(payload.embeds ?? [])) || component(payload.components);
}

/** A known human chose a command, component or addressed message. A DM routed to the bot is addressed to it. */
export function eventChosen(event: BotEvent): boolean | null {
  if (!event.user || !("bot" in event.user) || typeof event.user.bot !== "boolean") return null;
  if (event.user.bot) return false;
  if (event.kind === "command" || event.kind === "interaction") return true;
  return event.kind === "message" && event.message.mentionsBot && !event.message.fromBot;
}
