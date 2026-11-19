// Send: the draft becomes an application staff see. Edits are picked up one last time, the check card loses its
// buttons, the thread says it was sent, and the review card is posted in the review channel, pinging the people who
// asked; a reminder is set, `applications:sent` goes on the bus, and the AI notes are read onto the card. A card the
// review channel refused waits for a channel that takes it (setup, /settings, records' Post them again).
import type { Ctx, InteractionEvent } from "camel-bots";
import { errorText, fitMessage } from "../core/index.ts";
import { COPY } from "./copy.ts";
import { freeFlags, readNotes } from "./ai.ts";
import { pingTargets } from "./pings.ts";
import { rereadEdits } from "./reread.ts";
import type { AppsCore, AppsSettings } from "./settings.ts";
import { appsOf, listAnswers, listNotes, listPositions, listVotes, saveApp, cardless, type App, type Position } from "./store.ts";
import { applicantApp, say, tell } from "./thread.ts";
import { button, checkCard, reviewCard, row } from "./views.ts";

/** The review card as the stored rows say now. */
export async function renderCard(ctx: Ctx, app: App) {
  const guild = app.guild_id;
  return reviewCard({ app, answers: await listAnswers(ctx, guild, app.number), votes: await listVotes(ctx, guild, app.number), notes: await listNotes(ctx, guild, app.number) });
}

/** Edit the review card to match the rows (a refusal is logged: the change itself stands). */
export async function refreshCard(ctx: Ctx, core: AppsCore, app: App): Promise<void> {
  if (!app.review_message_id) return;
  try {
    await ctx.discord.edit(app.review_message_id, fitMessage(await renderCard(ctx, app)) ?? COPY.gone, app.review_channel);
  } catch (error) {
    core.log(`application ${app.number}: card not updated: ${errorText(error)}`);
  }
}

/** Post the review card (the position's review channel, else the setting's): whether it was posted. */
export async function postCard(ctx: Ctx, core: AppsCore, app: App, position: Position | undefined, settings: AppsSettings): Promise<boolean> {
  const channel = position?.reviewChannel ?? settings.reviewChannel;
  const posted = await core.post({ guild: app.guild_id, channel, purpose: "review" }, await renderCard(ctx, app));
  if (posted.ok) await saveApp(ctx, app, { review_channel: channel!, review_message_id: posted.id });
  return posted.ok;
}

/** Cards for waiting applications that have none (the review channel refused, or none was set): how many were posted. */
export async function postMissingCards(ctx: Ctx, core: AppsCore, guild: string): Promise<number> {
  const settings = await core.settings(guild);
  const positions = await listPositions(ctx, guild);
  let posted = 0;
  for (const app of await cardless(ctx, guild)) {
    if (core.timeLeft() < 3_000 || core.callsLeft() < 20) break;
    if (await postCard(ctx, core, app, positions.find(position => position.id === app.position_id), settings)) posted++;
    else break;
  }
  return posted;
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
