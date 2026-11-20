// The end, and every redraw after it. Each draw is a round (1 is the end; a reroll or an unclaimed prize starts the
// next), run by runRound in saved steps, each skipped once done: draw, post, commit, announce, log. A run sets its own
// retry first (the `end` timer, 2 minutes on), stops early when the event runs short of time or has picked
// PICKS_PER_RUN people (a run may make only 1,000 platform calls), and goes on 2 s later. It gives up loudly in
// /settings after MAX_TRIES failed runs. The draw is seeded (draw.ts), so a run that has to be redone, or goes on after
// a stop, names the same winners. Also here: `end`, `reroll`, cancelling, a deleted post, and the purge.
import type { CommandEvent, Ctx, InteractionEvent, Message } from "camel-bots";
import { card, classifyRefusal, errorText, escapeMarkdown, isBusy, privately, userMention } from "../core/index.ts";
import { BUSY_RETRY_MS, BUSY_WARN_MS, ENTRIES_KEPT_MS, GIVEAWAYS_DM, LOG, MAX_ROUND_SKIPS, MAX_SKIPS, MAX_TRIES, PICKS_PER_RUN, RETRY_MS, SHORT_RETRY_MS, SHORT_RUN_MS, TEXT } from "./config.ts";
import type { GiveawaySettings, GiveawaysCore } from "./settings.ts";
import {
  dropEntriesAndDraws, getGiveaway, newest, pickEntry, poolTickets, purgeEntries, replaceWinner, restoreWinners, saveDrawn, setClaimBy, updateGiveaway, winnersOf,
  type Giveaway, type Ref, type Step, type Winner,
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
      const drawn = await drawStep(ctx, core, g, s);
      if (drawn === "busy") return waiting(ctx, core, g, BUSY_RETRY_MS);
      if (drawn !== "drawn") return later(core, g, SHORT_RETRY_MS);
      g = await setStep(ctx, g, "post");
    }
    if (g.step === "post") {
      if (timeIsShort(core)) return later(core, g);
      const drawn = await winnersOf(ctx, g);
      const edited = await editPost(ctx, core, g, endedPost(g, drawn, await stoppedAtCap(ctx, g, drawn)));
      // A deleted post before round 1 commits cancels the giveaway (deleting it is how many people cancel one).
      if (edited === "gone" && g.round === 1) {
        await cancelGiveaway(ctx, core, g, s, null);
        return "stopped";
      }
      // Discord said wait: the post still shows Join, so the step stays and goes on later.
      if (edited === "busy") return waiting(ctx, core, g, BUSY_RETRY_MS);
      g = await setStep(ctx, g, "commit");
    }
    if (g.step === "commit") g = await commitStep(ctx, core, g, s);
    if (g.step === "announce") {
      if (timeIsShort(core)) return later(core, g);
      if ((await announceStep(ctx, core, g, s)) === "busy") return waiting(ctx, core, g, RETRY_MS);
      g = await setStep(ctx, g, "log");
    }
    if (timeIsShort(core)) return later(core, g);
    const winners = await winnersOf(ctx, g);
    const file = g.round === 1 && s.logChannel ? await entriesFile(ctx, g) : undefined;
    const cap = await stoppedCap(ctx, g, winners);
    const stop = cap === "row" ? LOG.stopped(number, MAX_SKIPS, core.command("reroll")) : cap === "all" ? LOG.stoppedInAll(number, MAX_ROUND_SKIPS, core.command("reroll")) : null;
    const logged = await staffLog(core, guild, s, roundLines(g, s, winners, Date.now(), stop), file);
    if (logged && !logged.ok && logged.problem === "busy") return waiting(ctx, core, g, RETRY_MS);
    await updateGiveaway(ctx, g, { step: "", tries: 0, busy_since: 0 });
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
  await updateGiveaway(ctx, g, changes);
  await core.timers.cancel({ guild: g.guild_id, kind: "refresh", key: String(g.number) });
  return { ...g, ...changes };
}

/** A step is done: the next begins, and any wait for Discord (busy_since) starts over, so each step's wait is timed on its own. */
async function setStep(ctx: Ctx, g: Giveaway, step: Step): Promise<Giveaway> {
  await updateGiveaway(ctx, g, { step, busy_since: 0 });
  return { ...g, step, busy_since: 0 };
}

/** Stopped for now (short of time, or Discord said wait): what was done is saved, and the round goes on `after` ms on. */
async function later(core: GiveawaysCore, g: Giveaway, after = SHORT_RETRY_MS): Promise<RoundEnd> {
  await core.timers.set({ ...endTimer(g), when: after });
  return "later";
}

/**
 * Stopped because Discord said wait (a rate cap): nothing is a failure, and the round goes on `after` ms on. One that has
 * waited BUSY_WARN_MS shows in /settings (the end of the round clears it), and goes on trying.
 */
async function waiting(ctx: Ctx, core: GiveawaysCore, g: Giveaway, after: number): Promise<RoundEnd> {
  const now = Date.now();
  if (!g.busy_since) await updateGiveaway(ctx, g, { busy_since: now });
  else if (now - g.busy_since >= BUSY_WARN_MS) await core.problem(g.guild_id, `draw-${g.number}`, TEXT.problemBusy(g.number, core.command("end")));
  return later(core, g, after);
}

/** A step threw: logged, counted, retried in 2 minutes (set already), and after MAX_TRIES shown in /settings. */
async function failed(ctx: Ctx, core: GiveawaysCore, g: Giveaway, error: unknown): Promise<RoundEnd> {
  const tries = g.tries + 1;
  core.log(`giveaway #${g.number}'s round ${g.round} failed at its ${g.step} step (run ${tries} of ${MAX_TRIES}): ${errorText(error)}`);
  await updateGiveaway(ctx, g, { tries });
  if (tries < MAX_TRIES) return "later";
  await core.timers.cancel(endTimer(g));
  await core.problem(g.guild_id, `draw-${g.number}`, TEXT.problemStuck(g.number, core.command("end")));
  return "stopped";
}

/** The skips since the round's last win, in the order they were drawn (the round's `drawn` rows, as winnersOf gives them). */
function skipsInARow(drawn: readonly Winner[]): number {
  let run = 0;
  while (run < drawn.length && drawn[drawn.length - 1 - run]!.status === "skipped") run++;
  return run;
}

/**
 * Which skip cap a round's draw stopped at, with people still never drawn (so that "nobody could win" isn't true):
 * MAX_SKIPS in a row, or MAX_ROUND_SKIPS in all. Its post, announcement and log say it stopped, and `reroll` draws on.
 */
async function stoppedCap(ctx: Ctx, g: Giveaway, winners: readonly Winner[]): Promise<"row" | "all" | null> {
  const drawn = winners.filter(w => w.round === g.round);
  const cap = skipsInARow(drawn) >= MAX_SKIPS ? "row" : drawn.filter(w => w.status === "skipped").length >= MAX_ROUND_SKIPS ? "all" : null;
  return cap && (await poolTickets(ctx, g)) > 0 ? cap : null;
}

/** Whether a round's draw stopped at either skip cap with people never drawn (stoppedCap). */
export async function stoppedAtCap(ctx: Ctx, g: Giveaway, winners: readonly Winner[]): Promise<boolean> {
  return (await stoppedCap(ctx, g, winners)) !== null;
}

/** How many a round draws: round 1, all the places; a redraw, one for each winner it replaces, else (a reroll) the empty places. */
function placesToDraw(g: Giveaway, winners: readonly Winner[], olds: readonly Winner[]): number {
  if (g.round === 1) return g.winners;
  if (olds.length) return olds.length;
  return Math.max(0, g.winners - current(winners.filter(w => w.round < g.round)).length);
}

/**
 * Draw people one by one, checking each, each outcome saved as it's found. After MAX_SKIPS skips in a row the pool
 * counts as empty (a deleted role would skip everyone), and a win starts the count again; so does MAX_ROUND_SKIPS
 * skips in all, wins or not (a rule few meet would read thousands of members). "short": it stopped for now, short of
 * time or with PICKS_PER_RUN people picked (a run may make only 1,000 platform calls, and a pick costs about 4); each
 * is saved, so the next run goes on after them and names the same people an uncut run would; "busy": Discord said wait
 * while reading someone, so nothing was saved for them.
 */
async function drawStep(ctx: Ctx, core: GiveawaysCore, g: Giveaway, s: GiveawaySettings): Promise<"drawn" | "short" | "busy"> {
  const winners = await winnersOf(ctx, g);
  const drawn = winners.filter(w => w.round === g.round);
  const olds = winners.filter(w => w.out_round === g.round);
  // Whom the next winners replace, in order (a redraw): those no winner of this round replaced yet.
  const free = olds.filter(old => !drawn.some(w => w.replaces === old.user_id)).map(old => old.user_id);
  const need = placesToDraw(g, winners, olds);
  let won = drawn.filter(w => w.status !== "skipped").length;
  let skips = skipsInARow(drawn);
  let skippedInAll = drawn.length - won;
  let busy = false;
  let picks = 0;
  const done = await drawPeople(generator(g.seed, g.round), drawn.length, won, need,
    { tickets: async () => (skips >= MAX_SKIPS || skippedInAll >= MAX_ROUND_SKIPS ? 0 : poolTickets(ctx, g)), pick: x => pickEntry(ctx, g, x) },
    async person => {
      picks++;
      const outcome = await eligible(ctx, core, g, s, person.user_id);
      if (outcome === "busy") {
        busy = true;
        return null;
      }
      await saveDrawn(ctx, g, person, outcome, outcome.status === "won" ? free.shift() ?? null : null);
      if (outcome.status === "won") {
        won++;
        skips = 0;
      } else {
        skips++;
        skippedInAll++;
      }
      return outcome.status === "won";
    },
    () => picks >= PICKS_PER_RUN || timeIsShort(core));
  if (!done) return busy ? "busy" : "short";
  // A reroll that found nobody else who could win: the winner it was to replace keeps the prize.
  if (g.round > 1 && won === 0 && g.round_by) await restoreWinners(ctx, g, g.round);
  return "drawn";
}

/**
 * The database part of a round, in one transaction: round 1 ends (status, purge timer); new winners get their claim
 * window and timer, their DMs are queued, and `onWin` pays their prize, exactly once with the round.
 */
async function commitStep(ctx: Ctx, core: GiveawaysCore, g: Giveaway, s: GiveawaySettings): Promise<Giveaway> {
  const at = Date.now();
  const next: Giveaway = g.round === 1 ? { ...g, step: "announce", status: "ended", ended_at: at } : { ...g, step: "announce" };
  await ctx.sql.transaction(async () => {
    await updateGiveaway(ctx, g, { step: next.step, status: next.status, ended_at: next.ended_at });
    if (g.round === 1) await core.timers.set({ guild: g.guild_id, kind: "purge", key: String(g.number), when: new Date(g.ends_at + ENTRIES_KEPT_MS) });
    const news = (await winnersOf(ctx, g)).filter(w => w.round === g.round && w.status === "won");
    if (!news.length) return;
    if (s.claimTime > 0) {
      await setClaimBy(ctx, g, g.round, at + s.claimTime);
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
  const winners = await winnersOf(ctx, g);
  const news = winners.filter(w => w.round === g.round && w.status !== "skipped");
  const olds = winners.filter(w => w.out_round === g.round);
  // A redraw with nobody new to draw announces nothing: the staff log says so.
  if (g.round > 1 && !news.length) return "ok";
  // A reroll that replaced no one drew for empty places: it reads like round 1's announcement.
  const redraw = g.round > 1 && olds.length ? { olds: olds.map(name), why: g.round_by ? "reroll" as const : "claim" as const } : null;
  const count = { have: current(winners).length, stopped: await stoppedAtCap(ctx, g, winners) };
  const sent = await core.post({ guild: g.guild_id, channel: g.channel_id, purpose: "winners" }, announcement(g, s, news, redraw, core.module("tickets") !== null, count));
  return !sent.ok && sent.problem === "busy" ? "busy" : "ok";
}

const GONE = /\(1000[38]\)|Unknown (Message|Channel)|doesn't exist any more/;

/** How long a channel where Discord refused to edit a giveaway's post is left alone: no post there is edited till then. */
export const REFUSED_MS = 10 * 60_000;
const refusedKey = (g: Pick<Giveaway, "guild_id" | "channel_id">) => `giveaways:refused:${g.guild_id}:${g.channel_id}`;

/**
 * Edit the giveaway's post: "gone" when it (or its channel) was deleted, "busy" when Discord or camel said wait (a rate
 * cap: the edit is worth trying again); other refusals are logged and left ("failed"). A refusal also marks the channel
 * in kv (`giveaways:refused:<guild>:<channel>`, the time it refused), and for REFUSED_MS every edit of a post there is
 * "failed" at once, without asking Discord: the count after a Join or Leave, the refresh timer, a round's post step
 * (a reroll's too) and a cancel. So 25 giveaways in a channel hidden from the bot ask once per 10 minutes, however
 * often people press Join and Leave, which still work. The mark only runs out.
 */
export async function editPost(ctx: Ctx, core: GiveawaysCore, g: Giveaway, message: Message): Promise<"ok" | "gone" | "busy" | "failed"> {
  const marked = await ctx.kv.get<number>(refusedKey(g));
  if (typeof marked === "number" && Date.now() - marked < REFUSED_MS) return "failed";
  try {
    await ctx.discord.edit(g.message_id, message, g.channel_id);
    return "ok";
  } catch (error) {
    const text = errorText(error);
    core.log(`couldn't edit giveaway #${g.number}'s post: ${text}`);
    if (isBusy(error)) return "busy";
    if (GONE.test(text)) return "gone";
    // Over what one event may do (its 200 Discord actions) is no refusal: a later event edits it.
    if (classifyRefusal(text) !== "busy") await ctx.kv.set(refusedKey(g), Date.now());
    return "failed";
  }
}

/**
 * Cancel: nobody wins, entries and draws go at once, the timers too. `by` null: its post was deleted. Who cancelled it
 * is kept in `ended_by` (an early end's name until then), which the dashboard shows.
 */
export async function cancelGiveaway(ctx: Ctx, core: GiveawaysCore, g: Giveaway, s: GiveawaySettings, by: string | null): Promise<void> {
  await updateGiveaway(ctx, g, { status: "cancelled", step: "", ended_at: Date.now(), ...(by !== null ? { ended_by: by } : {}) });
  await dropEntriesAndDraws(ctx, g);
  for (const kind of ["end", "refresh"]) await core.timers.cancel({ guild: g.guild_id, kind, key: String(g.number) });
  await core.problem(g.guild_id, `draw-${g.number}`, null);
  if (by !== null) await showCancelled(ctx, core, g);
  await staffLog(core, g.guild_id, s, [by === null ? LOG.deleted(g.number) : LOG.cancelled(escapeMarkdown(by), g.number)]);
}

/** An edit of the post that Discord said wait to: the `refresh` timer (enter.ts's refreshTimer) tries it again BUSY_RETRY_MS on. */
export async function retryPostLater(core: GiveawaysCore, g: Ref): Promise<void> {
  await core.timers.set({ guild: g.guild_id, kind: "refresh", key: String(g.number), when: BUSY_RETRY_MS });
}

/** Edit a cancelled giveaway's post (no Join, no "Ends…"), and again later (retryPostLater) until Discord lets it through. */
export async function showCancelled(ctx: Ctx, core: GiveawaysCore, g: Giveaway): Promise<void> {
  if ((await editPost(ctx, core, g, cancelledPost(g))) === "busy") await retryPostLater(core, g);
}

/** A running giveaway more than a minute past its end (its timer lost): end it in a second. */
export async function healIfStuck(core: GiveawaysCore, g: Giveaway, now: number): Promise<void> {
  if (g.status === "running" && now > g.ends_at + 60_000 && g.tries < MAX_TRIES) await core.timers.set({ ...endTimer(g), when: 1_000, sooner: true });
}

/** A private answer to a staff command. */
async function say(ctx: Ctx, text: string): Promise<void> {
  await ctx.reply(privately(text));
}

/** The giveaway a staff command names (`giveaway`, else the newest with `status`), or why there is none to act on. */
async function named(event: CommandEvent, ctx: Ctx, guild: string, status: Giveaway["status"]): Promise<Giveaway | string> {
  const number = typeof event.options.giveaway === "number" ? event.options.giveaway : await newest(ctx, guild, status);
  if (number === null) return status === "running" ? TEXT.noRunning : TEXT.noEnded;
  const g = await getGiveaway(ctx, guild, number);
  if (!g) return TEXT.noSuch(number);
  return g.status === "cancelled" ? TEXT.wasCancelled(g.number) : g;
}

/**
 * Ending one now, as `end` does and the dashboard: the clock moves to now (`ended_by` says who, for an early end), or an
 * unfinished round is finished. What it came to: ended already, cancelled meanwhile (its post was deleted), still
 * ending (a run stopped for later), or ended, with the winners and whether the draw stopped at a skip cap.
 */
export type Ending =
  | { kind: "endedAlready" } | { kind: "cancelled" } | { kind: "ending" }
  | { kind: "ended"; after: Giveaway; won: Winner[]; stopped: boolean };

export async function endGiveaway(ctx: Ctx, core: GiveawaysCore, g: Giveaway, by: string): Promise<Ending> {
  if (g.status === "ended" && g.step === "") return { kind: "endedAlready" };
  const early = g.status === "running" && g.step === "" && Date.now() < g.ends_at;
  // Trying now: a fresh start for its failed runs and its wait for Discord.
  await updateGiveaway(ctx, g, { tries: 0, busy_since: 0, ...(early ? { ended_by: by } : {}) });
  const ran = await runRound(ctx, core, g.guild_id, g.number);
  const after = (await getGiveaway(ctx, g.guild_id, g.number))!;
  if (after.status === "cancelled") return { kind: "cancelled" };
  if (ran !== "done") return { kind: "ending" };
  const drawn = await winnersOf(ctx, g);
  return { kind: "ended", after, won: current(drawn), stopped: await stoppedAtCap(ctx, after, drawn) };
}

/** `end [giveaway]`: end it now (the clock moves to now), or finish one whose end got stuck. */
export async function endCommand(event: CommandEvent, ctx: Ctx, core: GiveawaysCore, guild: string): Promise<void> {
  const g = await named(event, ctx, guild, "running");
  if (typeof g === "string") return say(ctx, g);
  const ending = await endGiveaway(ctx, core, g, event.user.name);
  if (ending.kind === "endedAlready") return say(ctx, TEXT.endedAlready(g.number));
  if (ending.kind === "cancelled") return say(ctx, TEXT.wasCancelled(g.number));
  if (ending.kind === "ending") return say(ctx, TEXT.ending(g.number));
  const won = ending.won.map(w => userMention(w.user_id));
  if (ending.stopped) return say(ctx, TEXT.endedStopped(g.number, won, core.command("reroll")));
  await say(ctx, won.length ? TEXT.endedWon(g.number, won) : ending.after.entries ? TEXT.endedNobodyCould(g.number) : TEXT.endedNobody(g.number));
}

/**
 * Start a redraw round: `olds` are out (`replaced` by staff, `expired` unclaimed), and the round draws as many new
 * winners from those never drawn. `by`: the staff member's name for a reroll.
 */
export async function startRedraw(ctx: Ctx, core: GiveawaysCore, g: Giveaway, olds: readonly string[], why: "replaced" | "expired", by: string): Promise<RoundEnd> {
  const round = g.round + 1;
  for (const old of olds) await replaceWinner(ctx, g, old, why, round);
  await updateGiveaway(ctx, g, { round, step: "draw", tries: 0, busy_since: 0, round_by: by, ...(why === "expired" ? { redraws: g.redraws + 1 } : {}) });
  return runRound(ctx, core, g.guild_id, g.number);
}

/**
 * A reroll, as `reroll` does and the dashboard: one new winner, drawn at random, in place of `member` (a current
 * winner), or of the only winner; with no member and places still empty (the draw found fewer than asked, or stopped
 * at its skip cap), it draws for the empty places instead. What it came to, for each caller's words. `waiting`: the
 * press named a winner as waiting to claim (the dashboard's Reroll on their row, from a window that may be old): one
 * who claimed since stays a winner ("claimedSince"), and so does one whose time to claim ran out ("timeUp"), which the
 * claim timer handles. Reroll a winner and the command replace a claimed winner on purpose.
 */
export type Reroll =
  | { kind: "drawing" | "notEnded" | "cleared" | "didntWin" | "nobodyNew" | "noWinnerToReplace" | "drawingNew" }
  | { kind: "pickOne"; winners: number }
  | { kind: "claimedSince" | "timeUp"; old: Winner }
  | { kind: "drew"; fresh: Winner; old: Winner }
  | { kind: "noNewWinner"; old: Winner; stopped: boolean }
  | { kind: "drewFree"; fresh: Winner[]; stopped: boolean }
  | { kind: "nobodyElse"; stopped: boolean };

export async function rerollGiveaway(ctx: Ctx, core: GiveawaysCore, g: Giveaway, by: string, member: string | null, waiting = false): Promise<Reroll> {
  if (g.step !== "") return { kind: "drawing" };
  if (g.status === "running") return { kind: "notEnded" };
  if (Date.now() > g.ends_at + ENTRIES_KEPT_MS) return { kind: "cleared" };
  const winners = current(await winnersOf(ctx, g));
  if (member && !winners.some(w => w.user_id === member)) return { kind: "didntWin" };
  if (!member && winners.length < g.winners) return rerollEmptyPlaces(ctx, core, g, by);
  const old = member ? winners.find(w => w.user_id === member) : winners.length === 1 ? winners[0] : undefined;
  if (!old) return { kind: "pickOne", winners: winners.length };
  if (waiting && old.status === "claimed") return { kind: "claimedSince", old };
  if (waiting && (old.claim_by === null || old.claim_by < Date.now())) return { kind: "timeUp", old };
  if (!(await poolTickets(ctx, g))) return { kind: "nobodyNew" };
  if ((await startRedraw(ctx, core, g, [old.user_id], "replaced", by)) !== "done") return { kind: "drawingNew" };
  const fresh = (await winnersOf(ctx, g)).find(w => w.replaces === old.user_id);
  if (fresh) return { kind: "drew", fresh, old };
  return { kind: "noNewWinner", old, stopped: await redrawStopped(ctx, g) };
}

/** `reroll [giveaway] [member]`: one new winner in place of one, or (no member, places empty) for the empty places. */
export async function rerollCommand(event: CommandEvent, ctx: Ctx, core: GiveawaysCore, guild: string): Promise<void> {
  const g = await named(event, ctx, guild, "ended");
  if (typeof g === "string") return say(ctx, g);
  const member = typeof event.options.member === "string" ? event.options.member : null;
  const done = await rerollGiveaway(ctx, core, g, event.user.name, member);
  const reroll = core.command("reroll");
  switch (done.kind) {
    case "drawing": return say(ctx, TEXT.stillBeing(g.number));
    case "notEnded": return say(ctx, TEXT.notEnded(g.number, core.command("end")));
    case "cleared": return say(ctx, TEXT.cleared(g.number, lengthWords(ENTRIES_KEPT_MS)));
    case "didntWin": return say(ctx, TEXT.didntWin(escapeMarkdown(event.resolved?.users?.[member!]?.name ?? "That member"), g.number));
    case "pickOne": return say(ctx, TEXT.pickOne(g.number, done.winners));
    case "nobodyNew": return say(ctx, TEXT.nobodyNew);
    case "noWinnerToReplace": return say(ctx, TEXT.noWinnerToReplace(g.number));
    case "drawingNew": return say(ctx, TEXT.drawingNew(g.number));
    case "drew": return say(ctx, TEXT.drew(userMention(done.fresh.user_id), name(done.old)));
    case "noNewWinner": return say(ctx, done.stopped ? TEXT.noNewWinnerStopped(name(done.old), reroll) : TEXT.noNewWinner(name(done.old)));
    case "nobodyElse": return say(ctx, done.stopped ? TEXT.nobodyElseStopped(reroll) : TEXT.nobodyElse);
    case "drewFree": {
      const fresh = done.fresh.map(w => userMention(w.user_id));
      return say(ctx, done.stopped ? `${TEXT.drewFree(fresh)} ${TEXT.drawMore(reroll)}` : TEXT.drewFree(fresh));
    }
  }
}

/** Whether the redraw that just ran stopped at the skip cap (read again: the giveaway is on its new round). */
async function redrawStopped(ctx: Ctx, g: Giveaway): Promise<boolean> {
  const after = (await getGiveaway(ctx, g.guild_id, g.number))!;
  return stoppedAtCap(ctx, after, await winnersOf(ctx, after));
}

/**
 * The dashboard's Draw for the empty places: `reroll` with no member, for empty places only. Places that were filled
 * since the window was read (someone drew for them, here or with the command) are "noEmpty": it never replaces a winner.
 */
export async function drawEmptyPlaces(ctx: Ctx, core: GiveawaysCore, g: Giveaway, by: string): Promise<Reroll | { kind: "noEmpty" }> {
  if (g.step !== "") return { kind: "drawing" };
  if (g.status === "running") return { kind: "notEnded" };
  if (Date.now() > g.ends_at + ENTRIES_KEPT_MS) return { kind: "cleared" };
  if (current(await winnersOf(ctx, g)).length >= g.winners) return { kind: "noEmpty" };
  return rerollEmptyPlaces(ctx, core, g, by);
}

/** A reroll with no member where places are empty: draw for them from the people never drawn. */
async function rerollEmptyPlaces(ctx: Ctx, core: GiveawaysCore, g: Giveaway, by: string): Promise<Reroll> {
  if (!g.entries) return { kind: "noWinnerToReplace" };
  if (!(await poolTickets(ctx, g))) return { kind: "nobodyNew" };
  if ((await startRedraw(ctx, core, g, [], "replaced", by)) !== "done") return { kind: "drawingNew" };
  const after = (await getGiveaway(ctx, g.guild_id, g.number))!;
  const drawn = await winnersOf(ctx, g);
  const fresh = drawn.filter(w => w.round === after.round && w.status === "won");
  const stopped = await stoppedAtCap(ctx, after, drawn);
  if (!fresh.length) return { kind: "nobodyElse", stopped };
  return { kind: "drewFree", fresh, stopped };
}

/** The cancel confirm card (only the staff member who asked sees it), or why it can't be cancelled. */
function cancelCard(core: GiveawaysCore, g: Giveaway | string) {
  if (typeof g === "string") return privately(g);
  if (g.status === "cancelled") return privately(TEXT.wasCancelled(g.number));
  return g.status === "ended" ? privately(TEXT.cancelEnded(g.number, core.command("reroll"))) : confirmCard(g);
}

/** `cancel [giveaway]`, and the start reply's Cancel it (`giveaways:ask-cancel:<n>`). */
export async function cancelCommand(event: CommandEvent, ctx: Ctx, core: GiveawaysCore, guild: string): Promise<void> {
  await ctx.reply(cancelCard(core, await named(event, ctx, guild, "running")));
}

export async function askCancel(ctx: Ctx, core: GiveawaysCore, guild: string, number: number): Promise<void> {
  await ctx.reply(cancelCard(core, (await getGiveaway(ctx, guild, number)) ?? TEXT.noSuch(number)));
}

/**
 * Cancelling one, as the confirm card's Cancel giveaway does and the dashboard (allowed during an unfinished round 1:
 * its retry then stops): gone, cancelled already, ended already (a reroll changes a winner then), or cancelled now.
 */
export async function cancelNow(ctx: Ctx, core: GiveawaysCore, guild: string, number: number, by: string): Promise<"gone" | "cancelledAlready" | "ended" | "cancelled"> {
  const g = await getGiveaway(ctx, guild, number);
  if (!g) return "gone";
  if (g.status === "cancelled") return "cancelledAlready";
  if (g.status === "ended") return "ended";
  await cancelGiveaway(ctx, core, g, await core.settings(guild), by);
  return "cancelled";
}

/** The confirm card's Cancel giveaway, pressed. */
export async function confirmCancel(event: InteractionEvent, ctx: Ctx, core: GiveawaysCore, guild: string, number: number): Promise<void> {
  const cancelled = await cancelNow(ctx, core, guild, number, event.user.name);
  const refused = cancelled === "gone" ? TEXT.noSuch(number) : cancelled === "cancelledAlready" ? TEXT.wasCancelled(number) : cancelled === "ended" ? TEXT.cancelEnded(number, core.command("reroll")) : null;
  const done = card({ text: refused ?? TEXT.isCancelled(number) });
  try {
    if (event.message) await ctx.discord.edit(event.message.id, done);
    else await ctx.reply({ ...done, ephemeral: true });
  } catch (error) {
    // The cancel is saved and the post and log say so. A failed event would undo the save (and the giveaway would still
    // draw), so a card Discord won't change right now (a slow-down, say) is only logged.
    core.log(`couldn't update the cancel card of giveaway #${number}: ${errorText(error)}`);
  }
}

/** 30 days after the end, its entries go (and rerolls with them). The daily sweep (index.ts) repairs lost ones. */
export async function purgeTimer(ctx: Ctx, guild: string, number: number): Promise<void> {
  await purgeEntries(ctx, { guild_id: guild, number });
}
