// The review card's other buttons: votes (advice only: they never decide), notes, Full answers and Join thread.
// Reviewers only, and never on their own application.
import type { Ctx, InteractionEvent } from "camel-bots";
import { channelMention, fitText } from "../core/index.ts";
import { COPY, inWords } from "./copy.ts";
import { refuse, reviewerApp, reviewerCheck, type Actor, type Result } from "./reviewers.ts";
import { refreshCard } from "./cleanup.ts";
import type { AppsCore } from "./settings.ts";
import { addNote, listAnswers, listVotes, setVote } from "./store.ts";
import { tell } from "./thread.ts";
import { answerPages, fullAnswers, inPlace } from "./views.ts";

/** 👍 For / 👎 Against (`applications:vote:{n}:up|down`): the same vote again takes it back, the other replaces it. */
export async function castVote(ctx: Ctx, core: AppsCore, guild: string, actor: Actor, number: number, way: "up" | "down"): Promise<Result<{ vote: 1 | -1 | null }>> {
  const checked = await reviewerCheck(ctx, core, guild, actor.id, number, true);
  if (!checked.ok) return checked;
  const wanted = way === "up" ? 1 : -1;
  const mine = (await listVotes(ctx, guild, number)).find(found => found.user_id === actor.id);
  const vote = mine?.vote === wanted ? null : wanted;
  await setVote(ctx, guild, number, actor.id, vote);
  await refreshCard(ctx, core, checked.app);
  return { ok: true, text: "", vote };
}

export async function voteClick(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number, way: string): Promise<void> {
  const result = await castVote(ctx, core, event.guild!, event.user, number, way === "up" ? "up" : "down");
  if (result.text) await tell(ctx, result.text);
}

export async function addReviewNote(ctx: Ctx, core: AppsCore, guild: string, actor: Actor, number: number, note: string): Promise<Result> {
  const checked = await reviewerCheck(ctx, core, guild, actor.id, number);
  if (!checked.ok) return checked;
  if (checked.app.answers_deleted_at) return refuse("state", "");
  note = fitText(note.trim(), 1_000);
  if (!note) return refuse("invalid", "");
  await addNote(ctx, guild, number, actor.id, note);
  await refreshCard(ctx, core, checked.app);
  return { ok: true, text: COPY.noteAdded };
}

export async function noteSubmit(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number): Promise<void> {
  const result = await addReviewNote(ctx, core, event.guild!, event.user, number, event.fields?.note ?? "");
  if (result.text) await tell(ctx, result.text);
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
export async function joinThread(ctx: Ctx, core: AppsCore, guild: string, actor: Actor, number: number): Promise<Result> {
  const checked = await reviewerCheck(ctx, core, guild, actor.id, number);
  if (!checked.ok) return checked;
  try {
    await ctx.discord.addMember(checked.app.thread_id, actor.id);
    return { ok: true, text: COPY.inThread(channelMention(checked.app.thread_id)) };
  } catch {
    return refuse("discord", COPY.noThread);
  }
}

export async function joinClick(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number): Promise<void> {
  const result = await joinThread(ctx, core, event.guild!, event.user, number);
  if (!result.ok) return tell(ctx, result.text);
  await tell(ctx, result.text).catch(() => tell(ctx, COPY.noThread));
}
