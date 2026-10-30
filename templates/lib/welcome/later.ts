// When Discord or camel says wait (core's isBusy, or isWait here), what is done so far stays and the rest is tried again from a timer.
// An event that threw instead would be undone whole, and a join, a leave or a press is never run again: a role would
// be given with no card, or a leaver would still be welcomed. So write first, then act; once Discord has changed,
// nothing after it may throw a wait; and an edit or delete that waits is a timer, whose handler runs the same code.
import type { Ctx, Json } from "camel-bots";
import { errorText, isBusy, type PostResult } from "../core/index.ts";
import { COPY, RETRY_MS } from "./config.ts";
import type { WelcomeCore } from "./settings.ts";

/**
 * Whether Discord or camel says wait (core's isBusy), or the event has used its 200 Discord actions: the same call works
 * in the next event, so here it is a wait too. (Not in core's isBusy: a timer that always passes 200 would retry for ever.)
 */
export function isWait(error: unknown): boolean {
  return isBusy(error) || /Discord actions per event/i.test(errorText(error));
}

/**
 * Run `act` (a Discord edit, delete or post, after what it needs is written). When Discord or camel says wait, the
 * `kind` timer for `key` runs it again in RETRY_MS (`data` goes with it) and this gives false. Other errors are thrown.
 */
export async function orLater(core: WelcomeCore, guild: string, kind: string, key: string, act: () => Promise<unknown>, data?: Json): Promise<boolean> {
  try {
    await act();
    return true;
  } catch (error) {
    if (!isWait(error)) throw error;
    core.log(`${kind}: Discord or camel said wait, so it is tried again in ${RETRY_MS / 1000} s`);
    await core.timers.set({ guild, kind, key, when: RETRY_MS, ...(data === undefined ? {} : { data }) });
    return false;
  }
}

/** What staff read when a post didn't go: `what` ("I couldn't post it here."), then why. Discord's wait is never shown raw. */
export function couldntPost(what: string, posted: Extract<PostResult, { ok: false }>): string {
  return `${what} ${posted.problem === "busy" ? COPY.askedToWait : posted.text}`;
}

/** `act`, with what Discord refuses logged and let go (a message that is gone, a channel it can't edit in). A wait is thrown on. */
export async function unlessBusy(core: WelcomeCore, what: string, act: () => Promise<unknown>): Promise<void> {
  try {
    await act();
  } catch (error) {
    if (isWait(error)) throw error;
    core.log(`${what}: ${errorText(error)}`);
  }
}

/** Delete a message of the bot's (an old card, a deleted menu, a test): a wait sets a `delete` timer, and one already gone is fine. */
export function takeDown(ctx: Ctx, core: WelcomeCore, guild: string, message: string, channel: string): Promise<boolean> {
  return orLater(core, guild, "delete", message, () => deleteMessage(ctx, core, message, channel), { channel });
}

/** The `delete` timer's work (and takeDown's), which throws a wait for core to run again. */
export function deleteMessage(ctx: Ctx, core: WelcomeCore, message: string, channel: string | undefined): Promise<void> {
  return unlessBusy(core, "couldn't delete a message", () => ctx.discord.delete(message, channel));
}
