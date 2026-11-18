// The module's own kicks (KICKS), kept under camel's line: 20 kicks in 10 minutes, then camel stops the bot's kicks
// and bans for 30 minutes, which would shut moderation off mid-raid. A kick past the line waits on its own timer (kind
// "kick") until the oldest of the window leaves it, and the queue checks the line again before it kicks.
import type { Ctx } from "camel-bots";
import { errorText, type Timer } from "../core/index.ts";
import { KICK_WINDOW_MS, KICKS_PER_WINDOW, TEXT } from "./config.ts";
import type { VerificationCore } from "./settings.ts";
import { countEvents, firstEventAt } from "./store.ts";

/** Queue a kick, or wait on its own timer when the last 10 minutes already had KICKS_PER_WINDOW. `denied`: Deny's
 * removal, which goes only while the denial stands. */
export async function queueKick(ctx: Ctx, core: VerificationCore, guild: string, user: string, reason: string, denied?: boolean): Promise<void> {
  const since = Date.now() - KICK_WINDOW_MS;
  if ((await countEvents(ctx, guild, "kick", since)).people < KICKS_PER_WINDOW) {
    await core.queue.add(guild, "kick", [{ user, reason, ...(denied ? { denied } : {}) }], "moderation");
    return;
  }
  const oldest = (await firstEventAt(ctx, guild, "kick", since)) ?? Date.now();
  await core.timers.set({ guild, kind: "kick", key: user, when: Math.max(oldest + KICK_WINDOW_MS - Date.now() + 1_000, 1_000), data: { reason, ...(denied ? { denied } : {}) } });
}

/** The kick timer: try again now that the window may have room (the queue checks again too). */
export async function kickTimer(timer: Timer, ctx: Ctx, core: VerificationCore): Promise<void> {
  const { reason = "", denied } = (timer.data ?? {}) as { reason?: string; denied?: boolean };
  await queueKick(ctx, core, timer.guild, timer.key, reason, denied === true);
}

/** How camel's refusal of a kick or ban past Camel's app's limit starts (camel_app_kick_ban, docs/operations/camel-app-rules.md). */
const KICK_BAN_LIMIT = "Not done: bots on Camel's app can kick or ban ";

/**
 * A kick camel refused because this bot, on Camel's app, has used its kicks and bans for now (so many an hour and a
 * day, for all its servers): the log's words, with the numbers camel's refusal gives. Null for any other error. Core 6
 * reads the same refusal (kickBanLimit); this is verification's own copy, so the module needs nothing newer from
 * lib/core than the bot it is added to has (a module without a page goes on any core).
 */
export function kickLimitWords(error: unknown): string | null {
  const said = errorText(error);
  if (!said.startsWith(KICK_BAN_LIMIT)) return null;
  const [, hour, day] = /^(\d+) people an hour and (\d+) a day\./.exec(said.slice(KICK_BAN_LIMIT.length)) ?? [];
  return TEXT.kickLimit(hour && day ? { hour, day } : null);
}

/** How camel's refusal of a kick or ban past Camel's app's limit starts (camel_app_kick_ban, docs/operations/camel-app-rules.md). */
const KICK_BAN_LIMIT = "Not done: bots on Camel's app can kick or ban ";

/**
 * A kick camel refused because this bot, on Camel's app, has used its kicks and bans for now (so many an hour and a
 * day, for all its servers): the log's words, with the numbers camel's refusal gives. Null for any other error. Core 6
 * reads the same refusal (kickBanLimit); this is verification's own copy, so the module needs nothing newer from
 * lib/core than the bot it is added to has (a module without a page goes on any core).
 */
export function kickLimitWords(error: unknown): string | null {
  const said = errorText(error);
  if (!said.startsWith(KICK_BAN_LIMIT)) return null;
  const [, hour, day] = /^(\d+) people an hour and (\d+) a day\./.exec(said.slice(KICK_BAN_LIMIT.length)) ?? [];
  return TEXT.kickLimit(hour && day ? { hour, day } : null);
}
