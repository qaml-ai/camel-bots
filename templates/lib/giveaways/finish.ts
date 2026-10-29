// The end, and every redraw after it. Each draw is a round (1 is the end; a reroll or an unclaimed prize starts the
// next), run by runRound in saved steps, each skipped once done: draw, post, commit, announce, log. A run sets its own
// retry first (the `end` timer, 2 minutes on), stops early when the event runs short of time (and goes on 2 s later),
// and gives up loudly in /settings after MAX_TRIES failed runs. The draw is seeded (draw.ts), so a run that has to be
// redone names the same winners. Also here: `end`, `reroll`, cancelling, a deleted post, and the purge.
import type { CommandEvent, Ctx, InteractionEvent, Message } from "camel-bots";
import { card, errorText, escapeMarkdown, privately, userMention } from "../core/index.ts";
import { ENTRIES_KEPT_MS, GIVEAWAYS_DM, LOG, MAX_TRIES, RECORDS_KEPT_MS, RETRY_MS, SHORT_RETRY_MS, SHORT_RUN_MS, TEXT } from "./config.ts";
import type { GiveawaySettings, GiveawaysCore } from "./settings.ts";
import {
  dropEntriesAndDraws, getGiveaway, newest, pickEntry, poolTickets, purge, replaceWinner, saveDrawn, setClaimBy, updateGiveaway, winnersOf,
  type Giveaway, type Step, type Winner,
} from "./store.ts";
import { drawPeople, generator } from "./draw.ts";
import { eligible } from "./rules.ts";
import { onWin } from "./prizes.ts";
import { entriesFile, roundLines, staffLog } from "./log.ts";
import { announcement, cancelledPost, confirmCard, current, endedPost, lengthWords } from "./views.ts";

/** How a run of a round ended: all done, stopped for now (its retry is set), or nothing more to do. */
export type RoundEnd = "done" | "later" | "stopped";

const endTimer = (g: Giveaway) => ({ guild: g.guild_id, kind: "end", key: String(g.number) });
const name = (w: Winner) => escapeMarkdown(w.name);

/** Whether this event is short of time for another Discord call (tests change this one function). */
export function timeIsShort(core: GiveawaysCore): boolean {
  return core.timeLeft() < SHORT_RUN_MS;
}

/** Run the giveaway's unfinished round (a running giveaway past its end starts round 1) from its last saved step. */
export async function runRound(ctx: Ctx, core: GiveawaysCore, guild: string, number: number): Promise<RoundEnd> {
  let g = await getGiveaway(ctx, guild, number);
  if (!g || g.status === "cancelled" || (g.status === "ended" && g.step === "")) return "stopped";
  // The retry first, before anything that can fail: the same timer runs the round again from its saved step.
  await core.timers.set({ ...endTimer(g), when: RETRY_MS });
  if (g.status === "running" && g.step === "") g = await beginEnd(ctx, core, g);
  const s = await core.settings(guild);
  try {
    if (g.step === "draw") {
      if (!(await drawStep(ctx, core, g, s))) return later(core, g);
      g = await setStep(ctx, g, "post");
    }
    if (g.step === "post") {
      if (timeIsShort(core)) return later(core, g);
      const edited = await editPost(ctx, core, g, endedPost(g, await winnersOf(ctx, guild, number)));
      // A deleted post before round 1 commits cancels the giveaway (deleting it is how many people cancel one).
      if (edited === "gone" && g.round === 1) {
        await cancelGiveaway(ctx, core, g, s, null);
        return "stopped";
      }
      g = await setStep(ctx, g, "commit");
    }
    if (g.step === "commit") g = await commitStep(ctx, core, g, s);
    if (g.step === "announce") {
      if (timeIsShort(core)) return later(core, g);
      if ((await announceStep(ctx, core, g, s)) === "busy") return "later";
      g = await setStep(ctx, g, "log");
    }
    if (timeIsShort(core)) return later(core, g);
    const winners = await winnersOf(ctx, guild, number);
    const file = g.round === 1 && s.logChannel ? await entriesFile(ctx, g) : undefined;
    const logged = await staffLog(core, guild, s, roundLines(g, s, winners, Date.now()), file);
    if (logged && !logged.ok && logged.problem === "busy") return "later";
    await updateGiveaway(ctx, guild, number, { step: "", tries: 0 });
    await core.timers.cancel(endTimer(g));
    await core.problem(guild, `draw-${number}`, null);
    return "done";
  } catch (error) {
    return failed(ctx, core, g, error);
  }
}

/** Round 1 begins: entries close now (an early end, or a timer fired early in a preview), and lateness is kept. */
async function beginEnd(ctx: Ctx, core: GiveawaysCore, g: Giveaway): Promise<Giveaway> {
  const now = Date.now();
  const changes = { round: 1, step: "draw" as const, ends_at: Math.min(g.ends_at, now), late_ms: Math.max(0, Math.floor((now - g.ends_at) / 60_000) * 60_000) };
  await updateGiveaway(ctx, g.guild_id, g.number, changes);
  await core.timers.cancel({ guild: g.guild_id, kind: "refresh", key: String(g.number) });
  return { ...g, ...changes };
}

async function setStep(ctx: Ctx, g: Giveaway, step: Step): Promise<Giveaway> {
  await updateGiveaway(ctx, g.guild_id, g.number, { step });
  return { ...g, step };
}

/** Short of time: what was done is saved, and the round goes on 2 s from now. */
async function later(core: GiveawaysCore, g: Giveaway): Promise<RoundEnd> {
  await core.timers.set({ ...endTimer(g), when: SHORT_RETRY_MS });
  return "later";
}

/** A step threw: logged, counted, retried in 2 minutes (set already), and after MAX_TRIES shown in /settings. */
async function failed(ctx: Ctx, core: GiveawaysCore, g: Giveaway, error: unknown): Promise<RoundEnd> {
  const tries = g.tries + 1;
  core.log(`giveaway #${g.number}'s round ${g.round} failed at its ${g.step} step (run ${tries} of ${MAX_TRIES}): ${errorText(error)}`);
  await updateGiveaway(ctx, g.guild_id, g.number, { tries });
  if (tries < MAX_TRIES) return "later";
  await core.timers.cancel(endTimer(g));
  await core.problem(g.guild_id, `draw-${g.number}`, TEXT.problemStuck(g.number));
  return "stopped";
}

/** Draw people one by one, checking each, each outcome saved as it's found. False when it stopped short of time. */
async function drawStep(ctx: Ctx, core: GiveawaysCore, g: Giveaway, s: GiveawaySettings): Promise<boolean> {
  const winners = await winnersOf(ctx, g.guild_id, g.number);
  const drawn = winners.filter(w => w.round === g.round);
  const olds = winners.filter(w => w.out_round === g.round);
  // Whom the next winners replace, in order (a redraw): those no winner of this round replaced yet.
  const free = olds.filter(old => !drawn.some(w => w.replaces === old.user_id)).map(old => old.user_id);
  const need = g.round === 1 ? g.winners : olds.length;
  const won = drawn.filter(w => w.status !== "skipped").length;
  return drawPeople(generator(g.seed, g.round), drawn.length, won, need,
    { tickets: () => poolTickets(ctx, g), pick: x => pickEntry(ctx, g, x) },
    async person => {
      const outcome = await eligible(core, g, s, person.user_id);
      await saveDrawn(ctx, g, person, outcome, outcome.status === "won" ? free.shift() ?? null : null);
      return outcome.status === "won";
    },
    () => timeIsShort(core));
}

/**
 * The database part of a round, in one transaction: round 1 ends (status, purge timer); new winners get their claim
 * window and timer, their DMs are queued, and `onWin` pays their prize, exactly once with the round.
 */
async function commitStep(ctx: Ctx, core: GiveawaysCore, g: Giveaway, s: GiveawaySettings): Promise<Giveaway> {
  const at = Date.now();
  const next = { ...g, step: "announce" as const, ...(g.round === 1 ? { status: "ended" as const, ended_at: at } : {}) };
  await ctx.sql.transaction(async () => {
    await updateGiveaway(ctx, g.guild_id, g.number, { step: next.step, status: next.status, ended_at: next.ended_at });
    if (g.round === 1) await core.timers.set({ guild: g.guild_id, kind: "purge", key: String(g.number), when: new Date(g.ends_at + ENTRIES_KEPT_MS) });
    const news = (await winnersOf(ctx, g.guild_id, g.number)).filter(w => w.round === g.round && w.status === "won");
    if (!news.length) return;
    if (s.claimTime > 0) {
      await setClaimBy(ctx, g.guild_id, g.number, g.round, at + s.claimTime);
      await core.timers.set({ guild: g.guild_id, kind: "claim", key: `${g.number}:${g.round}`, when: new Date(at + s.claimTime) });
    }
    if (GIVEAWAYS_DM) await core.queue.add(g.guild_id, "dm", news.map(w => ({ number: g.number, user: w.user_id, name: w.name })), "dm");
    for (const w of news) {
      try {
        await ctx.sql.transaction(() => onWin({ guild: g.guild_id, number: g.number, prize: g.prize, user: w.user_id, name: w.name, round: g.round }, ctx, core));
      } catch (error) {
        core.log(`onWin failed for ${w.user_id} at giveaway #${g.number} (undone, the round goes on): ${errorText(error)}`);
      }
    }
  });
  return next;
}

/** The new message that pings the round's winners. "busy" leaves the step for the retry. */
async function announceStep(ctx: Ctx, core: GiveawaysCore, g: Giveaway, s: GiveawaySettings): Promise<"ok" | "busy"> {
  const winners = await winnersOf(ctx, g.guild_id, g.number);
  const news = winners.filter(w => w.round === g.round && w.status !== "skipped");
  const olds = winners.filter(w => w.out_round === g.round);
  // A redraw with nobody new to draw announces nothing: the staff log says so.
  if (g.round > 1 && !news.length) return "ok";
  const redraw = g.round > 1 ? { olds: olds.map(name), why: olds[0]?.status === "expired" ? "claim" as const : "reroll" as const } : null;
  const sent = await core.post({ guild: g.guild_id, channel: g.channel_id, purpose: "winners" }, announcement(g, s, news, redraw, core.module("tickets") !== null));
  return !sent.ok && sent.problem === "busy" ? "busy" : "ok";
}

const GONE = /\(1000[38]\)|Unknown (Message|Channel)|doesn't exist any more/;

/** Edit the giveaway's post: "gone" when it (or its channel) was deleted; other refusals are logged and left. */
export async function editPost(ctx: Ctx, core: GiveawaysCore, g: Giveaway, message: Message): Promise<"ok" | "gone" | "failed"> {
  try {
    await ctx.discord.edit(g.message_id, message, g.channel_id);
    return "ok";
  } catch (error) {
    core.log(`couldn't edit giveaway #${g.number}'s post: ${errorText(error)}`);
    return GONE.test(errorText(error)) ? "gone" : "failed";
  }
}

/** Cancel: nobody wins, entries and draws go at once, the timers too. `by` null: its post was deleted. */
export async function cancelGiveaway(ctx: Ctx, core: GiveawaysCore, g: Giveaway, s: GiveawaySettings, by: string | null): Promise<void> {
  await updateGiveaway(ctx, g.guild_id, g.number, { status: "cancelled", step: "", ended_at: Date.now() });
  await dropEntriesAndDraws(ctx, g.guild_id, g.number);
  for (const kind of ["end", "refresh"]) await core.timers.cancel({ guild: g.guild_id, kind, key: String(g.number) });
  await core.problem(g.guild_id, `draw-${g.number}`, null);
  if (by !== null) await editPost(ctx, core, g, cancelledPost(g));
  await staffLog(core, g.guild_id, s, [by === null ? LOG.deleted(g.number) : LOG.cancelled(escapeMarkdown(by), g.number)]);
}

/** A running giveaway more than a minute past its end (its timer lost): end it in a second. */
export async function healIfStuck(core: GiveawaysCore, g: Giveaway, now: number): Promise<void> {
  if (g.status === "running" && now > g.ends_at + 60_000 && g.tries < MAX_TRIES) await core.timers.set({ ...endTimer(g), when: 1_000, sooner: true });
}

/** The giveaway a staff command names (`giveaway` option), or the newest with `status`. */
async function chosen(event: CommandEvent, ctx: Ctx, guild: string, status: Giveaway["status"]): Promise<{ g: Giveaway } | { text: string }> {
  const asked = typeof event.options.giveaway === "number" ? event.options.giveaway : null;
  const number = asked ?? (await newest(ctx, guild, status));
  if (number === null) return { text: status === "running" ? TEXT.noRunning : TEXT.noEnded };
  const g = await getGiveaway(ctx, guild, number);
  return g ? { g } : { text: TEXT.noSuch(number) };
}

/** `end [giveaway]`: end it now (the clock moves to now), or finish one whose end got stuck. */
export async function endCommand(event: CommandEvent, ctx: Ctx, core: GiveawaysCore, guild: string): Promise<void> {
  const say = async (text: string) => { await ctx.reply(privately(text)); };
  const found = await chosen(event, ctx, guild, "running");
  if ("text" in found) return say(found.text);
  const { g } = found;
  if (g.status === "cancelled") return say(TEXT.wasCancelled(g.number));
  if (g.status === "ended" && g.step === "") return say(TEXT.endedAlready(g.number));
  const early = g.status === "running" && g.step === "" && Date.now() < g.ends_at;
  await updateGiveaway(ctx, guild, g.number, { tries: 0, ...(early ? { ended_by: event.user.name } : {}) });
  const ran = await runRound(ctx, core, guild, g.number);
  const after = (await getGiveaway(ctx, guild, g.number))!;
  if (after.status === "cancelled") return say(TEXT.wasCancelled(g.number));
  if (ran !== "done") return say(TEXT.ending(g.number));
  const won = current(await winnersOf(ctx, guild, g.number)).map(w => userMention(w.user_id));
  await say(won.length ? TEXT.endedWon(g.number, won) : after.entries ? TEXT.endedNobodyCould(g.number) : TEXT.endedNobody(g.number));
}

/**
 * Start a redraw round: `olds` are out (`replaced` by staff, `expired` unclaimed), and the round draws as many new
 * winners from those never drawn. `by`: the staff member's name for a reroll.
 */
export async function startRedraw(ctx: Ctx, core: GiveawaysCore, g: Giveaway, olds: readonly string[], why: "replaced" | "expired", by: string): Promise<RoundEnd> {
  const round = g.round + 1;
  for (const old of olds) await replaceWinner(ctx, g.guild_id, g.number, old, why, round);
  await updateGiveaway(ctx, g.guild_id, g.number, { round, step: "draw", tries: 0, round_by: by, ...(why === "expired" ? { redraws: g.redraws + 1 } : {}) });
  return runRound(ctx, core, g.guild_id, g.number);
}

/** `reroll [giveaway] [member]`: one new winner, drawn at random, in place of one. */
export async function rerollCommand(event: CommandEvent, ctx: Ctx, core: GiveawaysCore, guild: string): Promise<void> {
  const say = async (text: string) => { await ctx.reply(privately(text)); };
  const found = await chosen(event, ctx, guild, "ended");
  if ("text" in found) return say(found.text);
  const { g } = found;
  if (g.status === "cancelled") return say(TEXT.wasCancelled(g.number));
  if (g.step !== "") return say(TEXT.stillBeing(g.number));
  if (g.status === "running") return say(TEXT.notEnded(g.number));
  if (Date.now() > g.ends_at + ENTRIES_KEPT_MS) return say(TEXT.cleared(g.number, lengthWords(ENTRIES_KEPT_MS)));
  const winners = current(await winnersOf(ctx, guild, g.number));
  const member = typeof event.options.member === "string" ? event.options.member : null;
  const old = member ? winners.find(w => w.user_id === member) : winners.length === 1 ? winners[0] : undefined;
  if (member && !old) return say(TEXT.didntWin(escapeMarkdown(event.resolved?.users?.[member]?.name ?? "That member"), g.number));
  if (!old) return say(winners.length ? TEXT.pickOne(g.number, winners.length) : TEXT.noWinnerToReplace(g.number));
  if (!(await poolTickets(ctx, g))) return say(TEXT.nobodyNew);
  const ran = await startRedraw(ctx, core, g, [old.user_id], "replaced", event.user.name);
  if (ran !== "done") return say(TEXT.drawingNew(g.number));
  const fresh = (await winnersOf(ctx, guild, g.number)).find(w => w.replaces === old.user_id);
  await say(fresh ? TEXT.drew(userMention(fresh.user_id), name(old)) : TEXT.noNewWinner);
}

/** `cancel [giveaway]` and the start reply's Cancel it: the confirm card (only that staff member sees it). */
export async function askCancel(ctx: Ctx, guild: string, number: number | null): Promise<void> {
  const g = number === null ? null : await getGiveaway(ctx, guild, number);
  const refused = cancelRefusal(g, number);
  await ctx.reply(refused ? privately(refused) : confirmCard(g!));
}

function cancelRefusal(g: Giveaway | null, number: number | null): string | null {
  if (number === null) return TEXT.noRunning;
  if (!g) return TEXT.noSuch(number);
  if (g.status === "cancelled") return TEXT.wasCancelled(g.number);
  return g.status === "ended" ? TEXT.cancelEnded(g.number) : null;
}

export async function cancelCommand(event: CommandEvent, ctx: Ctx, guild: string): Promise<void> {
  const asked = typeof event.options.giveaway === "number" ? event.options.giveaway : null;
  await askCancel(ctx, guild, asked ?? (await newest(ctx, guild, "running")));
}

/** The confirm card's Cancel giveaway, pressed (allowed during an unfinished round 1: its retry then stops). */
export async function confirmCancel(event: InteractionEvent, ctx: Ctx, core: GiveawaysCore, guild: string, number: number): Promise<void> {
  const g = await getGiveaway(ctx, guild, number);
  const refused = cancelRefusal(g, number);
  if (!refused) await cancelGiveaway(ctx, core, g!, await core.settings(guild), event.user.name);
  const done = card({ text: refused ?? TEXT.isCancelled(number) });
  if (event.message) await ctx.discord.edit(event.message.id, done);
  else await ctx.reply({ ...done, ephemeral: true });
}

/** 30 days after the end: its entries go (rerolls end), with older ones a lost purge left, and year-old records. */
export async function purgeTimer(ctx: Ctx, guild: string, number: number): Promise<void> {
  const now = Date.now();
  await purge(ctx, guild, number, now - ENTRIES_KEPT_MS, now - RECORDS_KEPT_MS);
}
