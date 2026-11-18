// The module's own kicks (KICKS), kept under camel's line: 20 kicks in 10 minutes, then camel stops the bot's kicks
// and bans for 30 minutes, which would shut moderation off mid-raid. A kick past the line waits on its own timer (kind
// "kick") until the oldest of the window leaves it, and the queue checks the line again before it kicks.
import type { Ctx } from "camel-bots";
import type { Timer } from "../core/index.ts";
import { KICK_WINDOW_MS, KICKS_PER_WINDOW } from "./config.ts";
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
