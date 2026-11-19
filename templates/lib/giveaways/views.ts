// Everything giveaways shows: the post (running, ended, cancelled), the announcement, Results, the list, the cancel
// confirm and the private Join replies. Change the look here; the words are in config.ts.
import type { ContentMessage, LayoutMessage, Row } from "camel-bots";
import { COLORS, card, channelMention, escapeMarkdown, fillTemplate, formatDuration, formatNumber, joinList, roleMention, userMention } from "../core/index.ts";
import { BUTTONS, ENTRIES_KEPT_MS, LATE_NOTE_MS, TEXT } from "./config.ts";
import type { GiveawaySettings } from "./settings.ts";
import type { Giveaway, Winner } from "./store.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** A length of time in words, rounded down: "7 days", "24 hours", "1 hour", "90 minutes" (days from 2 days up). */
export function lengthWords(ms: number): string {
  const unit = (count: number, word: string) => `${formatNumber(count)} ${word}${count === 1 ? "" : "s"}`;
  if (ms >= 2 * DAY) return unit(Math.floor(ms / DAY), "day");
  if ((ms >= HOUR && ms % HOUR === 0) || ms >= 3 * HOUR) return unit(Math.floor(ms / HOUR), "hour");
  return unit(Math.max(1, Math.floor(ms / 60_000)), "minute");
}

export const postLink = (g: Giveaway) => `https://discord.com/channels/${g.guild_id}/${g.channel_id}/${g.message_id}`;
const prizeOf = (g: Giveaway) => escapeMarkdown(g.prize);
const heading = (g: Giveaway) => `## 🎁 ${prizeOf(g)}${g.about ? `\n${g.about}` : ""}`;
const button = (customId: string, look: { label: string; emoji?: string }, style: "primary" | "secondary" | "success" | "danger"): Row =>
  ({ type: "row", components: [{ type: "button", customId, style, ...look }] });

/** The current winners: those who won and kept it (claimed or not). */
export const current = (winners: readonly Winner[]) => winners.filter(w => w.status === "won" || w.status === "claimed");

/** The ping role's mention above the running post (it pings only in the first send: edits don't ping). */
function withPing(g: Giveaway, message: LayoutMessage): LayoutMessage {
  return g.ping_role ? { ...message, layout: [{ type: "text", content: roleMention(g.ping_role) }, ...message.layout] } : message;
}

/**
 * The running post. `roleLines: false` leaves out the rules' role mentions: the first send pings every role it
 * mentions that anyone may mention (the manifest's `mentionRoles`), so they come in with an edit, which never pings.
 */
export function runningPost(g: Giveaway, s: GiveawaySettings, roleLines = true): LayoutMessage {
  const rules = [
    ...(g.role_id && roleLines ? [TEXT.ruleRole(roleMention(g.role_id))] : []),
    ...(g.level > 0 ? [TEXT.ruleLevel(g.level)] : []),
    ...(s.accountAge > 0 ? [TEXT.ruleAccount(lengthWords(s.accountAge))] : []),
    ...(s.memberAge > 0 ? [TEXT.ruleMember(lengthWords(s.memberAge))] : []),
    ...(s.blockedRoles.length && roleLines ? [TEXT.ruleBlocked(s.blockedRoles.map(roleMention))] : []),
  ];
  return withPing(g, card({
    text: [
      heading(g),
      [TEXT.ends(g.ends_at), TEXT.winnersHost(g.winners, escapeMarkdown(g.host_name)), g.entries ? TEXT.entered(g.entries, g.tickets) : TEXT.noEntries].join("\n"),
      rules.length ? [TEXT.whoCanEnter, ...rules].join("\n") : "",
      s.bonusRoles.length && roleLines ? TEXT.extraEntries(s.bonusRoles.map(roleMention), s.bonusEntries) : "",
    ],
    rows: [button(`giveaways:join:${g.number}`, BUTTONS.join, "primary")],
    footer: TEXT.footer(g.number),
  }));
}

/** Whether the post mentions roles in its rules (then the first send leaves them out, and an edit adds them). */
export const hasRoleLines = (g: Giveaway, s: GiveawaySettings) => Boolean(g.role_id || s.blockedRoles.length || s.bonusRoles.length);

/**
 * The ended post: when, the current winners (after a redraw, the new ones), a late note, and Results. `stopped`: the
 * draw hit its skip cap (MAX_SKIPS) with people left, so "nobody could win" would be untrue.
 */
export function endedPost(g: Giveaway, winners: readonly Winner[], stopped = false): LayoutMessage {
  const won = current(winners).map(w => userMention(w.user_id));
  // When entries closed: the end time, or the moment staff ended it early.
  const when = g.ended_by ? TEXT.endedEarly(escapeMarkdown(g.ended_by), g.ends_at, g.entries) : TEXT.endedAt(g.ends_at, g.entries);
  return card({
    color: COLORS.good,
    text: [
      heading(g),
      [when, won.length ? TEXT.wonBy(won) : stopped ? TEXT.drawStopped : g.entries ? TEXT.nobodyCould : TEXT.nobodyEntered].join("\n"),
      g.late_ms > LATE_NOTE_MS ? TEXT.lateNote(formatDuration(g.late_ms)) : "",
    ],
    rows: [button(`giveaways:results:${g.number}`, BUTTONS.results, "secondary")],
    footer: TEXT.footer(g.number),
  });
}

export function cancelledPost(g: Giveaway): LayoutMessage {
  return card({ color: COLORS.muted, text: [`## 🎁 ${prizeOf(g)}`, TEXT.cancelledPost], footer: TEXT.footer(g.number) });
}

/**
 * How a prize reaches its winners: a claim window, a prize ticket (tickets in the bot), or the host. In a DM the
 * button carries the server, as a DM click has none.
 */
export function prizeLine(g: Giveaway, s: GiveawaySettings, tickets: boolean, inDm = false): { text: string; row: Row | null } {
  const claim = `giveaways:claim:${g.number}${inDm ? `:${g.guild_id}` : ""}`;
  if (s.claimTime > 0) return { text: TEXT.claimWithin(lengthWords(s.claimTime)), row: button(claim, BUTTONS.claim, "success") };
  if (tickets) return { text: TEXT.pressForTicket, row: button(claim, BUTTONS.getPrize, "success") };
  const host = escapeMarkdown(g.host_name);
  return { text: inDm ? TEXT.dmInTouch(host) : TEXT.inTouch(host), row: null };
}

/**
 * A round's announcement, a new message so the pings land: round 1's winners (or why nobody won), or a redraw's new
 * winners in place of the old ones. `olds`: whom a redraw replaced; `why`: staff's reroll or an unclaimed prize.
 * `have`: all the standing winners after this round, and `stopped`: the draw hit its skip cap with people left.
 */
export function announcement(g: Giveaway, s: GiveawaySettings, news: readonly Winner[], redraw: { olds: string[]; why: "reroll" | "claim" } | null, tickets: boolean, count: { have: number; stopped: boolean }): LayoutMessage {
  const mentions = news.map(w => userMention(w.user_id));
  const late = g.round === 1 && g.late_ms > LATE_NOTE_MS ? TEXT.sorry : "";
  const footer = TEXT.announceFooter(g.number, postLink(g), g.entries);
  if (!mentions.length) {
    const why = count.stopped ? TEXT.noWinnerStopped(prizeOf(g)) : g.entries ? TEXT.noWinnerCould(prizeOf(g)) : TEXT.noWinnerEntered(prizeOf(g));
    return card({ color: COLORS.good, text: [why, late], footer });
  }
  const prize = prizeLine(g, s, tickets);
  // A redraw names whom it replaced once.
  const opening = redraw
    ? redraw.why === "reroll" ? `${TEXT.redrawn(mentions, prizeOf(g), redraw.olds)} ${TEXT.staffDrew}` : TEXT.redrawnLate(mentions, prizeOf(g), redraw.olds)
    : fillTemplate(s.message, { winners: joinList(mentions), prize: prizeOf(g), host: escapeMarkdown(g.host_name) })
      // The channel is where winners always hear: a Winner message without {winners} still pings them, on a line of its own.
      + (s.message.includes("{winners}") ? "" : `\n${joinList(mentions)}`);
  const fewer = !redraw && count.have < g.winners ? (count.stopped ? TEXT.fewerStopped : TEXT.fewer)(count.have, g.winners) : "";
  return card({ color: COLORS.good, text: [opening, fewer, prize.text, late], rows: [prize.row], footer });
}

/** Results: who entered, who won and claimed, every redraw, and how many were skipped. Private. */
export function resultsCard(g: Giveaway, winners: readonly Winner[], mine: number, now: number): LayoutMessage {
  const named = new Map(winners.map(w => [w.user_id, escapeMarkdown(w.name)]));
  const won = current(winners);
  const purged = now > g.ends_at + ENTRIES_KEPT_MS;
  const lines = [
    TEXT.resultsSummary(prizeOf(g), g.entries, g.tickets),
    ...(purged ? [] : [mine ? TEXT.youWereIn(mine) : TEXT.youWerent]),
    won.length ? TEXT.wonBy(won.map(w => userMention(w.user_id))) : g.entries ? "" : TEXT.nobodyEntered,
    ...winners.filter(w => w.status === "claimed").map(w => TEXT.claimedIt(userMention(w.user_id))),
    ...winners.filter(w => w.replaces).map(w => {
      const old = winners.find(o => o.user_id === w.replaces);
      const name = named.get(w.replaces!) ?? "someone";
      return old?.status === "expired" ? TEXT.redrawClaim(userMention(w.user_id), name) : TEXT.redrawStaff(userMention(w.user_id), name);
    }),
  ];
  const skipped = winners.filter(w => w.status === "skipped").length;
  if (skipped) lines.push(TEXT.skippedCount(skipped));
  lines.push(TEXT.drawnAt(g.ended_at ?? g.ends_at));
  return card({ title: TEXT.resultsTitle(g.number), text: lines.filter(Boolean).join("\n"), ephemeral: true });
}

/** `start`: the start command as people type it (core.command), for the empty list's hint. */
export function listCard(running: readonly Giveaway[], ended: readonly Giveaway[], names: ReadonlyArray<{ number: number; name: string }>, start: string): LayoutMessage {
  if (!running.length && !ended.length) return card({ title: TEXT.listTitle, text: TEXT.listEmpty(start), ephemeral: true });
  const runningLines = running.map(g => TEXT.listRunning(g.number, prizeOf(g), channelMention(g.channel_id), g.ends_at, g.entries, postLink(g)));
  const endedLines = ended.map(g => TEXT.listEnded(g.number, prizeOf(g), names.filter(w => w.number === g.number).map(w => escapeMarkdown(w.name)), postLink(g)));
  return card({
    title: TEXT.listTitle, ephemeral: true,
    text: [runningLines.length ? runningLines.join("\n") : TEXT.listEmpty(start), endedLines.length ? [TEXT.listEndedHeading, ...endedLines].join("\n") : ""],
  });
}

export function confirmCard(g: Giveaway): LayoutMessage {
  return card({
    title: TEXT.confirmTitle(g.number), color: COLORS.bad, ephemeral: true,
    text: TEXT.confirmText(prizeOf(g), g.entries),
    rows: [button(`giveaways:cancel:${g.number}`, BUTTONS.cancel, "danger")],
  });
}

/** A private Join or Leave answer, with the button that undoes it. */
export function entryReply(text: string, number: number, joined: boolean): ContentMessage {
  const row = joined ? button(`giveaways:leave:${number}`, BUTTONS.leave, "secondary") : button(`giveaways:join:${number}`, BUTTONS.joinAgain, "secondary");
  return { content: text, components: [row] };
}

/** The start reply: where it went, when it ends, a Cancel it button for a typo, and `tip` (the server's first giveaway). */
export function startedReply(g: Giveaway, tip: string): LayoutMessage {
  return card({
    color: COLORS.good, ephemeral: true,
    text: [TEXT.posted(g.number, channelMention(g.channel_id), g.ends_at), TEXT.wrongTime, tip],
    rows: [button(`giveaways:ask-cancel:${g.number}`, BUTTONS.cancelIt, "secondary")],
  });
}
