// Send: the draft becomes an application staff see. Edits are picked up one last time, the check card loses its
// buttons, the thread says it was sent, and the review card is posted in the review channel, pinging the people who
// asked; a reminder is set, `applications:sent` goes on the bus, and the AI notes are read onto the card. A card the
// review channel refused waits for a channel that takes it (setup, /settings, records' Post them again).
import type { Ctx, InteractionEvent } from "camel-bots";
import { errorText, fitMessage, type Job, type Timer } from "../core/index.ts";
import { cleaned, dropItem, gone } from "./cleanup.ts";
import { COPY } from "./copy.ts";
import { freeFlags, readNotes } from "./ai.ts";
import { pingTargets } from "./pings.ts";
import { isOpen } from "./reviewers.ts";
import { rereadEdits } from "./reread.ts";
import type { AppsCore, AppsSettings } from "./settings.ts";
import { appsOf, getApp, listAnswers, listNotes, listPositions, listVotes, saveApp, cardless, type App, type Position } from "./store.ts";
import { applicantApp, discordWait, say, tell } from "./thread.ts";
import { button, checkCard, reviewCard, row } from "./views.ts";

/** The review card as the stored rows say now. */
export async function renderCard(ctx: Ctx, app: App) {
  const guild = app.guild_id;
  if (app.answers_deleted_at !== null || app.status === "withdrawn") return reviewCard({ app, answers: new Map(), votes: [], notes: [] });
  return reviewCard({ app, answers: await listAnswers(ctx, guild, app.number), votes: await listVotes(ctx, guild, app.number), notes: await listNotes(ctx, guild, app.number) });
}

const queuedCard = (guild: string, number: number) => `applications:card:${guild}:${number}`;
const address = (app: App) => ({ number: app.number, channel: app.review_channel, message: app.review_message_id });

/** A queued edit reads the current state, so one job covers all changes made while it waits. */
export async function queueCard(ctx: Ctx, core: AppsCore, app: App): Promise<void> {
  const key = queuedCard(app.guild_id, app.number);
  if (await ctx.kv.get(key)) return;
  await core.queue.add(app.guild_id, "card", [address(app)], "send");
  await ctx.kv.set(key, true);
}

/** Inline, a busy edit leaves the event's writes standing. In a job, the queue handles the wait. */
export async function refreshCard(ctx: Ctx, core: AppsCore, app: App, job?: Job): Promise<void> {
  if (!app.review_message_id) return;
  const cutDown = app.answers_deleted_at !== null || app.status === "withdrawn";
  try {
    const card = fitMessage(await renderCard(ctx, app)) ?? COPY.gone;
    await ctx.discord.edit(app.review_message_id, card, app.review_channel);
  } catch (error) {
    const wait = discordWait(error);
    if (wait) {
      if (job) throw wait;
      return queueCard(ctx, core, app);
    }
    if (gone(error)) {
      if (cutDown) {
        await cleaned(ctx, core, app.guild_id, address(app));
        await saveApp(ctx, app, { review_message_id: "", review_channel: "" });
      }
      return;
    }
    if (cutDown) {
      if (job) return dropItem(job, ctx, core, address(app));
      await core.queue.add(app.guild_id, "drop-card", [address(app)], "delete");
    } else {
      core.log(`application ${app.number}: card not updated: ${errorText(error)}`);
    }
    return;
  }
  if (cutDown) await cleaned(ctx, core, app.guild_id, address(app));
}

export async function cardJob(job: Job, ctx: Ctx, core: AppsCore): Promise<void> {
  const data = job.data as { number: number; channel?: string; message?: string };
  const app = await getApp(ctx, job.guild, data.number);
  if (app) await refreshCard(ctx, core, app, job);
  // A retained record can age out while the edit is waiting. Its Discord copy still needs to go.
  else if (data.channel && data.message) await dropItem(job, ctx, core, { number: data.number, channel: data.channel, message: data.message });
  await ctx.kv.delete(queuedCard(job.guild, data.number));
}

/** Post in the position's review channel, else the server's. A busy bulk post resumes from this application. */
async function tryPostCard(ctx: Ctx, core: AppsCore, app: App, position: Position | undefined, settings: AppsSettings, batch = false) {
  const channel = position?.reviewChannel ?? settings.reviewChannel;
  const posted = await core.post({ guild: app.guild_id, channel, purpose: "review" }, await renderCard(ctx, app));
  if (posted.ok) await saveApp(ctx, app, { review_channel: channel!, review_message_id: posted.id });
  else if (posted.problem === "busy") {
    // A bulk repost resumes at this number, including all the cards after it.
    await core.timers.set({ guild: app.guild_id, kind: "post-card", key: batch ? `from-${app.number}` : String(app.number), when: 30_000, sooner: true });
  }
  return posted;
}

export async function postCard(ctx: Ctx, core: AppsCore, app: App, position: Position | undefined, settings: AppsSettings): Promise<boolean> {
  return (await tryPostCard(ctx, core, app, position, settings)).ok;
}

/** Cards for waiting applications that have none (the review channel refused, or none was set): how many were posted. */
export async function postMissingCards(ctx: Ctx, core: AppsCore, guild: string, from = 0): Promise<number> {
  const settings = await core.settings(guild);
  const positions = await listPositions(ctx, guild);
  let posted = 0;
  const missing = await cardless(ctx, guild, from);
  for (const app of missing) {
    if (core.timeLeft() < 3_000 || core.callsLeft() < 20) {
      if (from) await core.timers.set({ guild, kind: "post-card", key: `from-${app.number}`, when: 1_000, sooner: true });
      return posted;
    }
    const result = await tryPostCard(ctx, core, app, positions.find(position => position.id === app.position_id), settings, true);
    if (result.ok) posted++;
    else if (result.problem === "busy" || !from) return posted;
  }
  if (from && missing.length === 100) await core.timers.set({ guild, kind: "post-card", key: `from-${missing[99]!.number + 1}`, when: 1_000, sooner: true });
  return posted;
}

export async function postCardTimer(timer: Timer, ctx: Ctx, core: AppsCore): Promise<void> {
  if (timer.key.startsWith("from-")) {
    await postMissingCards(ctx, core, timer.guild, Number(timer.key.slice(5)));
    return;
  }
  const app = await getApp(ctx, timer.guild, Number(timer.key));
  if (!app || !isOpen(app) || app.review_message_id) return;
  const position = (await listPositions(ctx, timer.guild)).find(p => p.id === app.position_id);
  await postCard(ctx, core, app, position, await core.settings(timer.guild));
}

/** Send application (`applications:send:{n}`), on the check card. */
export async function sendClick(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number): Promise<void> {
  const app = await applicantApp(event, ctx, number);
  if (!app) return;
  const guild = app.guild_id;
  if (app.status !== "drafting") return tell(ctx, COPY.alreadySent);
  const answers = await rereadEdits(ctx, core, app);
  // Every Discord read before the first change: a busy Discord then undoes nothing that Discord kept (Send stays).
  const settings = await core.settings(guild);
  const position = (await listPositions(ctx, guild)).find(found => found.id === app.position_id);
  const before = (await appsOf(ctx, guild, app.user_id)).filter(other => other.number !== number && other.sent_at);
  const last = before[0];
  const member = await core.member(guild, app.user_id);
  const pinged = await pingTargets(ctx, core, guild, position?.reviewerRoles ?? [], settings);
  const now = Date.now();
  // Write first: a second press (or a retried event) finds it sent.
  if (!(await saveApp(ctx, app, { status: "waiting", sent_at: now, changing: -1, held: null }, ["drafting"]))) return tell(ctx, COPY.alreadySent);
  await core.timers.cancel({ guild, kind: "draft", key: String(number) });

  if (app.check_message_id) await ctx.discord.edit(app.check_message_id, checkCard(app, answers, now), app.thread_id).catch(() => undefined);
  const sent = await say(ctx, core, app, { content: COPY.sent, components: [row(button(`applications:withdraw:${number}`, COPY.withdraw))] });

  await saveApp(ctx, app, {
    sent_message_id: sent ?? "",
    facts: { avatar: event.user.avatar ?? "", joinedAt: member?.joinedAt ?? null, before: before.length, lastOutcome: last ? COPY.outcomes[last.status] ?? "" : "", lastAt: last?.decided_at ?? last?.sent_at ?? 0 },
    ai: { state: settings.aiNotes ? "reading" : "off", fit: {}, flags: await freeFlags(ctx, app, answers) },
    pinged,
  });
  await postCard(ctx, core, app, position, settings);
  if (settings.remindAfter > 0) await core.timers.set({ guild, kind: "remind", key: String(number), when: settings.remindAfter });
  await core.emit("applications:sent", { guild, number, user: app.user_id, name: app.user_name, position: { id: app.position_id, name: app.position_name } });
  if (settings.aiNotes) await readNotes(ctx, core, app, answers, position?.criteria ?? "");
}
