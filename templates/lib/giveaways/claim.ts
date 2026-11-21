// Claim and Get your prize (one button, `giveaways:claim:<n>`, and `giveaways:claim:<n>:<guild>` in a DM, which has
// no server), the claim timer that redraws an unclaimed prize, and the DM to winners (GIVEAWAYS_DM). A claim is saved
// before anything else; with tickets in the bot it then opens a prize ticket through tickets' own seam (`tickets:open`,
// tickets.md 5.9), never its files. Every claim tells the host, in the staff log or else the giveaway's channel, through
// the queue (a claim-notice job), so a Discord slow-down only delays it.
import type { Ctx, InteractionEvent } from "camel-bots";
import { channelMention, escapeMarkdown, isBusy, privately, userMention, type Job } from "../core/index.ts";
import { AUTO_REDRAWS, LOG, PRIZE_TYPE, RETRY_MS, TEXT } from "./config.ts";
import type { GiveawaysCore } from "./settings.ts";
import { getGiveaway, markClaimed, poolTickets, winnersOf, type Giveaway, type Winner } from "./store.ts";
import { startRedraw } from "./finish.ts";
import { staffLog } from "./log.ts";
import { postLink, prizeLine } from "./views.ts";

/**
 * A claim, as the button makes it and the dashboard: only the presser's own win, once, in time. Saved before anything
 * else; then the prize ticket (with tickets in the bot) and the host's notice (queued). `ticket`: the channel of the
 * prize ticket opened, or tickets' refusal.
 */
export type Claimed =
  | { ok: true; g: Giveaway; ticket: { opened: string } | { refused: string } | null }
  | { ok: false; why: "notWinner" | "claimed" | "drawing" | "replaced" | "over" };

export async function claimPrize(ctx: Ctx, core: GiveawaysCore, guild: string, user: { id: string; name: string }, number: number): Promise<Claimed> {
  const g = await getGiveaway(ctx, guild, number);
  const w = g?.status === "ended" ? (await winnersOf(ctx, g)).find(found => found.user_id === user.id) : undefined;
  // A winner of a round still being drawn has no button yet: only committed winners can claim.
  const committed = w && g && !(w.round === g.round && ["draw", "post", "commit"].includes(g.step));
  if (!g || !w || w.status === "skipped" || !committed) return { ok: false, why: "notWinner" };
  if (w.status === "claimed") return { ok: false, why: "claimed" };
  // Replaced by a redraw that is still being drawn (its winner isn't known yet): say that, not that someone else won.
  if (w.status === "replaced") return { ok: false, why: w.out_round === g.round && g.step !== "" ? "drawing" : "replaced" };
  const now = Date.now();
  if (!(await markClaimed(ctx, g, w.user_id, now))) return { ok: false, why: "over" };

  // Saved: now the prize ticket (when tickets is in the bot), and the host told.
  const ticket = core.module("tickets") ? await openTicket(core, g, w, user.name) : null;
  const opened = ticket && "opened" in ticket ? ticket.opened.channel : null;
  // Through the queue, as the DMs go: if Discord says wait, the notice is tried again and the host is still told.
  await core.queue.add(guild, "claim-notice", [{ number, name: user.name, ticket: opened ? channelMention(opened) : null }], "send");
  return { ok: true, g, ticket: opened ? { opened } : ticket && "refused" in ticket ? { refused: ticket.refused } : null };
}

const CLAIM_REFUSED: Record<Exclude<Claimed, { ok: true }>["why"], string> = {
  notWinner: TEXT.notWinner, claimed: TEXT.claimedAlready, drawing: TEXT.stillDrawing, replaced: TEXT.claimReplaced, over: TEXT.claimOver,
};

export async function claimClick(event: InteractionEvent, ctx: Ctx, core: GiveawaysCore, guild: string, number: number): Promise<void> {
  const say = async (text: string) => { await ctx.reply(privately(text)); };
  const claimed = await claimPrize(ctx, core, guild, event.user, number);
  if (!claimed.ok) return say(CLAIM_REFUSED[claimed.why]);
  const host = escapeMarkdown(claimed.g.host_name);
  const prize = escapeMarkdown(claimed.g.prize);
  const { ticket } = claimed;
  if (ticket && "opened" in ticket) return say(TEXT.claimedTicket(prize, channelMention(ticket.opened)));
  await say(ticket ? TEXT.claimedRefused(prize, ticket.refused, host) : TEXT.claimed(prize, host));
}

/** A prize ticket, through tickets' seam: what tickets answered (opened, or a refusal), or null when nobody did. */
async function openTicket(core: GiveawaysCore, g: Giveaway, w: Winner, name: string) {
  const [answer] = await core.emit("tickets:open", {
    guild: g.guild_id, user: { id: w.user_id, name }, type: PRIZE_TYPE, from: "giveaways", ref: `giveaway:${g.number}`,
    heading: TEXT.ticketHeading,
    answers: [{ label: TEXT.ticketPrize, value: g.prize }, { label: TEXT.ticketGiveaway, value: TEXT.ticketWon(g.number, w.drawn_at) }],
    lines: [TEXT.ticketHost(escapeMarkdown(g.host_name))],
    // Where its thread goes when no panel offers the type. Giveaways answers the click itself.
    channel: g.channel_id, answer: false,
  });
  return answer ?? null;
}

/**
 * The claim timer of round `round`: its winners still unclaimed past their time are replaced by a new draw (a round
 * of their own), up to AUTO_REDRAWS times. It acts only on that round's winners, and waits for an unfinished round.
 */
export async function claimTimer(ctx: Ctx, core: GiveawaysCore, guild: string, number: number, round: number, due: number): Promise<void> {
  const g = await getGiveaway(ctx, guild, number);
  if (!g || g.status !== "ended") return;
  if (g.step !== "") {
    await core.timers.set({ guild, kind: "claim", key: `${number}:${round}`, when: RETRY_MS });
    return;
  }
  // Judged by the timer's time: in a preview an alarm fired by hand runs it early.
  const at = Math.max(Date.now(), due);
  const expired = (await winnersOf(ctx, g)).filter(w => w.round === round && w.status === "won" && w.claim_by !== null && w.claim_by <= at);
  if (!expired.length) return;
  const s = await core.settings(guild);
  const names = expired.map(w => escapeMarkdown(w.name));
  // No more redraws, or nobody left to draw: they keep the win on record, but can't claim it any more.
  if (g.redraws >= AUTO_REDRAWS) await staffLog(core, guild, s, [LOG.nobodyClaimed(number, AUTO_REDRAWS)]);
  else if (!(await poolTickets(ctx, g))) await staffLog(core, guild, s, [LOG.nobodyLeft(names, number)]);
  else await startRedraw(ctx, core, g, expired.map(w => w.user_id), "expired", "");
}

/** The queued notice to the host of a claim: in the staff log, else the giveaway's channel (`ticket`: their prize ticket). */
export async function noticeJob(job: Job, ctx: Ctx, core: GiveawaysCore): Promise<void> {
  const { number, name, ticket } = job.data as { number: number; name: string; ticket: string | null };
  const g = await getGiveaway(ctx, job.guild, number);
  if (!g) return;
  const s = await core.settings(job.guild);
  const notice = TEXT.claimNotice(escapeMarkdown(name), escapeMarkdown(g.prize), number, userMention(g.host_id));
  const sent = await core.post({ guild: job.guild, channel: s.logChannel ?? g.channel_id, purpose: "claims" }, ticket ? `${notice} ${TEXT.noticeTicket(ticket)}` : notice);
  // Discord or camel said wait: the queue tries again, and a refusal that will stay (no permission) is left to core's problem list.
  if (!sent.ok && sent.problem === "busy") throw new Error(sent.text);
}

/** The queued DM to a winner (GIVEAWAYS_DM): their prize, the way to it, and a link to the giveaway. */
export async function dmJob(job: Job, ctx: Ctx, core: GiveawaysCore): Promise<void> {
  const { number, user, name } = job.data as { number: number; user: string; name: string };
  const g = await getGiveaway(ctx, job.guild, number);
  if (!g) return;
  const s = await core.settings(job.guild);
  const how = prizeLine(g, s, core.module("tickets") !== null, true);
  const server = (await ctx.discord.getServer(job.guild)).name;
  try {
    await ctx.discord.dm(user, { content: [TEXT.dmWon(escapeMarkdown(g.prize), escapeMarkdown(server)), how.text, TEXT.dmLink(postLink(g))].join("\n"), components: how.row ? [how.row] : [] });
  } catch (error) {
    // Discord or camel said wait (a cap, a 5xx): the queue tries again. Closed DMs: the staff log says so (the
    // announcement pinged them anyway).
    if (isBusy(error)) throw error;
    await staffLog(core, job.guild, s, [LOG.dmClosed(escapeMarkdown(name))]);
  }
}
