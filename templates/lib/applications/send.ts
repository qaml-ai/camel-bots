// Send: the draft becomes an application staff see. Edits are picked up one last time, the check card loses its
// buttons, the thread says it was sent, and the review card is posted in the review channel, pinging the people who
// asked; a reminder is set, `applications:sent` goes on the bus, and the AI notes are read onto the card. A card the
// review channel refused waits for a channel that takes it (setup, /settings, records' Post them again).
import type { Ctx, InteractionEvent } from "camel-bots";
import type { PostResult, Timer } from "../core/index.ts";
import { COPY } from "./copy.ts";
import { postWasRefused } from "./discord.ts";
import { freeFlags, readNotes } from "./ai.ts";
import { pingTargets } from "./pings.ts";
import { isOpen } from "./reviewers.ts";
import { rereadEdits } from "./reread.ts";
import type { AppsCore, AppsSettings } from "./settings.ts";
import { appsOf, getApp, listPositions, saveApp, cardless, type App, type Position } from "./store.ts";
import { applicantApp, say, tell } from "./thread.ts";
import { button, checkCard, renderCard, row } from "./views.ts";

/** Post in the position's review channel, else the server's. A busy bulk post resumes from this application. */
async function tryPostCard(ctx: Ctx, core: AppsCore, app: App, position: Position | undefined, settings: AppsSettings, batch?: { previousUncertain: boolean }): Promise<PostResult> {
  const channel = position?.reviewChannel ?? settings.reviewChannel;
  const card = await renderCard(ctx, app);
  // Core records a full host queue as a channel refusal. Roll back just that post's problem write,
  // including any previous channel's failure count and stop time it would otherwise replace.
  let hostRefusal: PostResult | undefined;
  const posted = await ctx.sql.transaction(async () => {
    const result = await core.post({ guild: app.guild_id, channel, purpose: "review" }, card);
    if (!result.ok && result.problem === "other" && postWasRefused(result.text)) {
      hostRefusal = result;
      throw result;
    }
    return result;
  }).catch((error: unknown) => {
    if (hostRefusal && error === hostRefusal) return hostRefusal;
    throw error;
  });
  if (posted.ok) {
    await saveApp(ctx, app, { review_channel: channel!, review_message_id: posted.id });
    return posted;
  }
  if (posted.problem !== "busy" && posted.problem !== "other") return posted;
  if (postWasRefused(posted.text)) {
    if (app.review_channel) await saveApp(ctx, app, { review_channel: "" });
    await core.timers.set({ guild: app.guild_id, kind: "post-card", key: batch ? `from-${app.number}` : String(app.number), when: 30_000, data: batch?.previousUncertain, sooner: true });
    return { ...posted, problem: "busy" };
  }
  if (posted.problem === "busy") {
    // Delivery is uncertain. Older single and bulk retries skip a channel with no confirmed message id.
    await saveApp(ctx, app, { review_channel: channel! });
    await core.timers.cancel({ guild: app.guild_id, kind: "post-card", key: String(app.number) });
    if (batch && !batch.previousUncertain) {
      await core.timers.set({ guild: app.guild_id, kind: "post-card", key: `from-${app.number + 1}`, when: 30_000, data: true, sooner: true });
    }
  }
  return posted;
}

export async function postCard(ctx: Ctx, core: AppsCore, app: App, position: Position | undefined, settings: AppsSettings): Promise<boolean> {
  return (await tryPostCard(ctx, core, app, position, settings)).ok;
}

/** Cards for waiting applications that have none (the review channel refused, or none was set): how many were posted. */
export async function postMissingCards(ctx: Ctx, core: AppsCore, guild: string, from = 0, previousUncertain = false): Promise<number> {
  const settings = await core.settings(guild);
  const positions = await listPositions(ctx, guild);
  let posted = 0;
  const missing = await cardless(ctx, guild, from);
  for (const app of missing) {
    if (core.timeLeft() < 3_000 || core.callsLeft() < 20) {
      if (from) await core.timers.set({ guild, kind: "post-card", key: `from-${app.number}`, when: 1_000, data: previousUncertain, sooner: true });
      return posted;
    }
    if (from && app.review_channel) continue;
    const result = await tryPostCard(ctx, core, app, positions.find(position => position.id === app.position_id), settings, { previousUncertain });
    if (result.ok) posted++;
    else if (result.problem === "busy" || !from) return posted;
    previousUncertain = false;
  }
  if (from && missing.length === 100) await core.timers.set({ guild, kind: "post-card", key: `from-${missing[99]!.number + 1}`, when: 1_000, data: previousUncertain, sooner: true });
  return posted;
}

export async function postCardTimer(timer: Timer, ctx: Ctx, core: AppsCore): Promise<void> {
  if (timer.key.startsWith("from-")) {
    await postMissingCards(ctx, core, timer.guild, Number(timer.key.slice(5)), timer.data === true);
    return;
  }
  const app = await getApp(ctx, timer.guild, Number(timer.key));
  if (!app || !isOpen(app) || app.review_message_id || app.review_channel) return;
  const position = (await listPositions(ctx, timer.guild)).find(p => p.id === app.position_id);
  await postCard(ctx, core, app, position, await core.settings(timer.guild));
}

async function postSent(ctx: Ctx, core: AppsCore, app: App): Promise<void> {
  const message = { content: COPY.sent, components: [row(button(`applications:withdraw:${app.number}`, COPY.withdraw))] };
  const id = await say(ctx, core, app, message, () =>
    core.timers.set({ guild: app.guild_id, kind: "sent", key: String(app.number), when: 30_000, sooner: true }));
  if (id) await saveApp(ctx, app, { sent_message_id: id });
}

export async function sentTimer(timer: Timer, ctx: Ctx, core: AppsCore): Promise<void> {
  const app = await getApp(ctx, timer.guild, Number(timer.key));
  if (app && isOpen(app) && !app.sent_message_id) await postSent(ctx, core, app);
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
  await postSent(ctx, core, app);

  await saveApp(ctx, app, {
    facts: { avatar: event.user.avatar ?? "", joinedAt: member?.joinedAt ?? null, before: before.length, lastOutcome: last ? COPY.outcomes[last.status] ?? "" : "", lastAt: last?.decided_at ?? last?.sent_at ?? 0 },
    ai: { state: settings.aiNotes ? "reading" : "off", fit: {}, flags: await freeFlags(ctx, app, answers) },
    pinged,
  });
  await postCard(ctx, core, app, position, settings);
  if (settings.remindAfter > 0) await core.timers.set({ guild, kind: "remind", key: String(number), when: settings.remindAfter });
  await core.emit("applications:sent", { guild, number, user: app.user_id, name: app.user_name, position: { id: app.position_id, name: app.position_name } });
  if (settings.aiNotes) await readNotes(ctx, core, app, answers, position?.criteria ?? "");
}
