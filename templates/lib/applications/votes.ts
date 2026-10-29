// The review card's other buttons: votes (advice only: they never decide), notes, Full answers and Join thread.
// Reviewers only, and never on their own application.
import type { Ctx, InteractionEvent } from "camel-bots";
import { channelMention, fitText } from "../core/index.ts";
import { COPY, inWords } from "./copy.ts";
import { reviewerApp } from "./reviewers.ts";
import { refreshCard } from "./send.ts";
import type { AppsCore } from "./settings.ts";
import { addNote, listAnswers, listVotes, setVote } from "./store.ts";
import { tell } from "./thread.ts";
import { answerPages, fullAnswers, inPlace } from "./views.ts";

/** 👍 For / 👎 Against (`applications:vote:{n}:up|down`): the same vote again takes it back, the other replaces it. */
export async function voteClick(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number, way: string): Promise<void> {
  const app = await reviewerApp(event, ctx, core, number, true);
  if (!app) return;
  const vote = way === "up" ? 1 : -1;
  const mine = (await listVotes(ctx, app.guild_id, number)).find(found => found.user_id === event.user.id);
  await setVote(ctx, app.guild_id, number, event.user.id, mine?.vote === vote ? null : vote);
  await refreshCard(ctx, core, app);
}

/** Note (the `applications-note` form): kept with the answers, shown newest first on the card. */
export async function noteSubmit(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number): Promise<void> {
  const app = await reviewerApp(event, ctx, core, number);
  if (!app || app.answers_deleted_at) return;
  const note = fitText((event.fields?.note ?? "").trim(), 1_000);
  if (!note) return;
  await addNote(ctx, app.guild_id, number, event.user.id, note);
  await refreshCard(ctx, core, app);
  await tell(ctx, COPY.noteAdded);
}

/** Full answers (`applications:full:{n}:{page}`): every answer in full, privately, in pages. */
export async function fullClick(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number, page: number): Promise<void> {
  const app = await reviewerApp(event, ctx, core, number);
  if (!app) return;
  const settings = await core.settings(app.guild_id);
  if (app.answers_deleted_at) return tell(ctx, COPY.answersGone(app.answers_deleted_at, inWords(settings.keepAnswers)));
  const message = fullAnswers(app, answerPages(app, await listAnswers(ctx, app.guild_id, number)), page);
  // Its own page buttons turn the page in place; the card's button opens a new private reply.
  if (event.message && event.message.id !== app.review_message_id) await ctx.discord.edit(event.message.id, inPlace(message));
  else await ctx.reply(message);
}

/** Join thread (`applications:join:{n}`): the reviewer is added to the private thread. */
export async function joinClick(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number): Promise<void> {
  const app = await reviewerApp(event, ctx, core, number);
  if (!app) return;
  try {
    await ctx.discord.addMember(app.thread_id, event.user.id);
    await tell(ctx, COPY.inThread(channelMention(app.thread_id)));
  } catch {
    await tell(ctx, COPY.noThread);
  }
}
