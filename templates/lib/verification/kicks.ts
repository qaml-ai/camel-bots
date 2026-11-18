// The module's own kicks (KICKS), kept under camel's line: 20 kicks in 10 minutes, then camel stops the bot's kicks
// and bans for 30 minutes, which would shut moderation off mid-raid. A kick past the line waits on its own timer (kind
// "kick") until the oldest of the window leaves it, and the queue checks the line again before it kicks.
//
// On Camel's app a bot may kick or ban 10 people an hour and 30 a day (every server and module counted), and it can't
// tell it is there until a kick is refused. Then the module holds its removals for an hour: a problem in /settings
// (and on the page) says so, each person waits on their own kick timer, and Deny's "Also remove them" refuses until
// the hour is up. A person held for a day is given up on (logged); they stay in the server, unverified.
import type { Ctx } from "camel-bots";
import type { Timer } from "../core/index.ts";
import { DAY, KICK_HOLD_MS, KICK_WINDOW_MS, KICKS_PER_WINDOW } from "./config.ts";
import type { VerificationCore } from "./settings.ts";
import { countEvents, firstEventAt } from "./store.ts";

/** The problem's purpose while Camel's app holds removals. */
export const KICK_PROBLEM = "kicks";

/** Whether a kick's error is Camel's app's limit (the host's words, matched, never shown). */
export const isKickCap = (error: unknown) => /Camel's app can kick or ban/i.test(error instanceof Error ? error.message : String(error));

/** How long Camel's app still holds this server's removals: 0 when the hour is over, null when nothing held them. */
export async function kickHold(core: VerificationCore, guild: string): Promise<number | null> {
  const held = (await core.problems(guild)).find(problem => problem.purpose === KICK_PROBLEM);
  return held ? Math.max(0, held.at + KICK_HOLD_MS - Date.now()) : null;
}

/** Queue a kick, or wait on its own timer when the last 10 minutes already had KICKS_PER_WINDOW. `held`: since when
 * Camel's app has held this one. */
export async function queueKick(ctx: Ctx, core: VerificationCore, guild: string, user: string, reason: string, held?: number): Promise<void> {
  const since = Date.now() - KICK_WINDOW_MS;
  if ((await countEvents(ctx, guild, "kick", since)).people < KICKS_PER_WINDOW) {
    await core.queue.add(guild, "kick", [{ user, reason, ...(held ? { held } : {}) }], "moderation");
    return;
  }
  const oldest = (await firstEventAt(ctx, guild, "kick", since)) ?? Date.now();
  await core.timers.set({ guild, kind: "kick", key: user, when: Math.max(oldest + KICK_WINDOW_MS - Date.now() + 1_000, 1_000), data: { reason, ...(held ? { held } : {}) } });
}

/** Wait out Camel's app's hold on this person's own kick timer, or give up a day after it first held them. */
export async function holdKick(core: VerificationCore, guild: string, user: string, reason: string, wait: number, held = Date.now()): Promise<void> {
  if (Date.now() - held >= DAY) {
    core.log("a removal was given up after a day of Camel's app's kick limit");
    return;
  }
  await core.timers.set({ guild, kind: "kick", key: user, when: wait + 1_000, data: { reason, held } });
}

/** The kick timer: try again now that the window may have room (the queue checks again too). */
export async function kickTimer(timer: Timer, ctx: Ctx, core: VerificationCore): Promise<void> {
  const { reason = "", held } = (timer.data ?? {}) as { reason?: string; held?: number };
  await queueKick(ctx, core, timer.guild, timer.key, reason, typeof held === "number" ? held : undefined);
}
