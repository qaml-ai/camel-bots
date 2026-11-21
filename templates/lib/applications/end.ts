// Ending an application early: Cancel (a draft) and Withdraw (once sent), both asked first; a draft that ran out of
// time (with one nudge a day before); and the thread deleted a minute later, through the queue, so the reply shows
// first. The stored answers go at once; the row stays for records.
import type { Ctx, InteractionEvent } from "camel-bots";
import { errorText, userMention, type Job, type Timer } from "../core/index.ts";
import { DAY, DELETE_AFTER, NUDGE_BEFORE } from "./config.ts";
import { COPY } from "./copy.ts";
import type { AppsCore, AppsSettings } from "./settings.ts";
import { deleteWritten, getApp, saveApp, type App, type Status } from "./store.ts";
import { refreshCard } from "./send.ts";
import { applicantApp, orBusy, say, tell } from "./thread.ts";
import { button, row } from "./views.ts";

/** The draft timer: a nudge a day before Time to finish runs out (when that is 2 days or more), then the end. */
export async function armDraft(core: AppsCore, app: App, settings: AppsSettings): Promise<void> {
  const end = app.last_at + settings.timeToFinish;
  const when = settings.timeToFinish >= 2 * DAY && !app.nudged ? end - NUDGE_BEFORE : end;
  await core.timers.set({ guild: app.guild_id, kind: "draft", key: String(app.number), when: new Date(when) });
}

export async function draftTimer(timer: Timer, ctx: Ctx, core: AppsCore): Promise<void> {
  const app = await getApp(ctx, timer.guild, Number(timer.key));
  if (app?.status !== "drafting") return;
  const end = app.last_at + (await core.settings(timer.guild)).timeToFinish;
  if (timer.due < end) {
    if (!app.nudged) {
      await saveApp(ctx, app, { nudged: 1 });
      await ctx.discord.addMember(app.thread_id, app.user_id).catch(() => undefined);
      await say(ctx, core, app, COPY.nudge(userMention(app.user_id), app.position_name, end));
    }
    await core.timers.set({ guild: app.guild_id, kind: "draft", key: timer.key, when: new Date(end) });
    return;
  }
  await say(ctx, core, app, COPY.expired);
  await endApp(ctx, core, app, "expired");
}

/** It's over: what people wrote goes now, the thread a minute later, and its timers are cancelled. */
async function endApp(ctx: Ctx, core: AppsCore, app: App, status: Status): Promise<void> {
  const guild = app.guild_id, key = String(app.number);
  await saveApp(ctx, app, { status, decided_at: Date.now(), decided_by: app.user_id, held: null, ai: null });
  await deleteWritten(ctx, guild, app.number);
  await core.timers.cancel({ guild, kind: "draft", key });
  await core.timers.cancel({ guild, kind: "remind", key });
  if (app.thread_id) await core.timers.set({ guild, kind: "drop", key: app.thread_id, when: DELETE_AFTER });
}

/** The asking step's buttons (a private reply's, so only the applicant sees them). */
const ask = (text: string, yes: string, yesId: string, no: string, noId: string) =>
  ({ content: text, components: [row(button(yesId, yes, "danger"), button(noId, no))], ephemeral: true });

/** Cancel application (`applications:cancel:{n}`), on the intro or the check card. */
export async function cancelClick(event: InteractionEvent, ctx: Ctx, number: number): Promise<void> {
  const app = await applicantApp(event, ctx, number);
  if (!app) return;
  if (app.status !== "drafting") return tell(ctx, COPY.alreadySent);
  await ctx.reply(ask(COPY.cancelAsk, COPY.yesCancel, `applications:cancel-yes:${number}`, COPY.keepGoing, "applications:cancel-no"));
}

export async function cancelYes(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number): Promise<void> {
  const app = await applicantApp(event, ctx, number);
  if (!app) return;
  if (app.status !== "drafting") return tell(ctx, COPY.alreadySent);
  await endApp(ctx, core, app, "cancelled");
  await answer(event, ctx, COPY.cancelled);
}

/** Withdraw (`applications:withdraw:{n}`), on the Sent message. */
export async function withdrawClick(event: InteractionEvent, ctx: Ctx, number: number): Promise<void> {
  const app = await applicantApp(event, ctx, number);
  if (!app) return;
  if (app.status !== "waiting" && app.status !== "interview") return tell(ctx, COPY.gone);
  await ctx.reply(ask(COPY.withdrawAsk, COPY.withdraw, `applications:withdraw-yes:${number}`, COPY.keep, "applications:withdraw-no"));
}

export async function withdrawYes(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number): Promise<void> {
  const app = await applicantApp(event, ctx, number);
  if (!app) return;
  // A reviewer may have decided at the same moment: one of the two wins.
  if (!(await saveApp(ctx, app, { status: "withdrawn" }, ["waiting", "interview"]))) return tell(ctx, COPY.gone);
  await endApp(ctx, core, app, "withdrawn");
  await refreshCard(ctx, core, app);
  await answer(event, ctx, COPY.withdrawn);
}

/** Keep going / Keep it: nothing changes. */
export async function kept(event: InteractionEvent, ctx: Ctx, text: string): Promise<void> {
  await answer(event, ctx, text);
}

/** The asking message, edited into the outcome. */
async function answer(event: InteractionEvent, ctx: Ctx, text: string): Promise<void> {
  if (event.message) await orBusy(ctx.discord.edit(event.message.id, { content: text, components: [] }));
  else await tell(ctx, text);
}

/** A minute after the end, the queue deletes the thread (the lane cap is Discord's delete cap). */
export async function dropTimer(timer: Timer, core: AppsCore): Promise<void> {
  await core.queue.add(timer.guild, "drop-thread", [{ thread: timer.key }], "delete");
}

/** Queued deletes: a thread (`drop-thread`), or a review card (`drop-card`). One already gone counts as done. */
export async function dropJob(job: Job, ctx: Ctx, core: AppsCore): Promise<void> {
  const data = job.data as { thread?: string; channel?: string; message?: string };
  try {
    if (data.thread) await ctx.discord.deleteChannel(data.thread);
    else if (data.message) await ctx.discord.delete(data.message, data.channel);
  } catch (error) {
    if (!/unknown|10003|10008|not found|doesn't exist|isn't added/i.test(errorText(error))) throw error;
    core.log(`${job.kind}: already gone`);
  }
}
