// What camel-builder changes in code: limits, switches and every sentence giveaways says. Settings servers change
// themselves are in settings.ts. A text that takes values is a small function; the values come in already formatted
// (names escaped, times as Discord timestamps, lengths as words).
import { formatNumber, joinList, plural, timestamp } from "../core/index.ts";

const MINUTE = 60_000;
const DAY = 86_400_000;

/** The level rule (`start`'s `level` option). Turn it on only when the bot has leveling. */
export const LEVEL_RULE: boolean = false;
/** A DM to each winner. On adds `messages: true`, so servers are asked for Manage Messages. */
export const GIVEAWAYS_DM: boolean = false;
/**
 * The Ping a role setting: the start pings that role (the manifest's `mentionRoles`, which needs nothing from servers).
 * Off, as shipped, takes the setting off /settings, pings nobody and tells the host to mention the role themselves.
 * On, the whole bot may ping roles, so every other message names roles in words.
 */
export const ROLE_PINGS: boolean = false;

/** The post's entry count is edited at most this often in a rush (at once while it's quiet). */
export const REFRESH_MS = 10_000;
/** Giveaways running at once in a server. */
export const MAX_RUNNING = 25;
export const MAX_WINNERS = 20;
export const MIN_DURATION = MINUTE;
export const MAX_DURATION = 60 * DAY;
export const MAX_PRIZE = 200;
export const MAX_ABOUT = 1_000;
export const MAX_LEVEL = 1_000;
/** A draw this late (the bot couldn't run) says so on the post. */
export const LATE_NOTE_MS = 5 * MINUTE;
/** Automatic redraws for prizes nobody claimed in time. */
export const AUTO_REDRAWS = 3;
/** Runs of an unfinished draw before it stops and says so in /settings. */
export const MAX_TRIES = 5;
/** When an unfinished draw runs again: after a failure, and after a run that ran short of time. */
export const RETRY_MS = 2 * MINUTE;
export const SHORT_RETRY_MS = 2_000;
/** After Discord or camel said wait (a rate cap) while reading someone drawn. */
export const BUSY_RETRY_MS = 30_000;
/** A draw that has waited this long on Discord (it keeps saying wait) shows in /settings, and keeps trying. */
export const BUSY_WARN_MS = 10 * MINUTE;
/** A draw stops and goes on later when the event has less than this left. */
export const SHORT_RUN_MS = 10_000;
/**
 * People skipped in a row, in one round, before it stops drawing (a deleted role would make everyone skip). Each win
 * starts the count again, so a rule only a few entrants meet still finds them. A stopped draw says so in the staff log,
 * and `reroll` draws on from the people never drawn.
 */
export const MAX_SKIPS = 200;
/**
 * People skipped in all, in one round, before it stops drawing, whatever the wins between. A rule only a few entrants
 * meet could otherwise cost thousands of member reads in a round (20 winners at 0.5% eligible: about 4,000). It stops
 * and says so as MAX_SKIPS does, and `reroll` draws on.
 */
export const MAX_ROUND_SKIPS = 2_000;
/**
 * People a run of the draw picks before it stops and goes on 2 s later, with the same winners in the same order as one
 * long run. A run may make only 1,000 platform calls and a pick costs about 4 (the pool's tickets, the pick, the member
 * read and the save), so a draw that skips hundreds of people (a rule few meet) would otherwise fail at the limit, again
 * and again, and never get further. 100 picks are about 400 calls, which leaves room for the steps after the draw.
 */
export const PICKS_PER_RUN = 100;
/** Entries are deleted this long after the end, which ends rerolls; giveaways and winners after RECORDS_KEPT_MS. */
export const ENTRIES_KEPT_MS = 30 * DAY;
export const RECORDS_KEPT_MS = 365 * DAY;
/** The staff log warns about winners with accounts or memberships newer than these. */
export const NEW_ACCOUNT_WARN_MS = 30 * DAY;
export const NEW_MEMBER_WARN_MS = DAY;
/** The tickets type a prize ticket opens (camel-builder adds it to tickets' TICKET_TYPES). */
export const PRIZE_TYPE = "prize";
/** Rows in the staff log's entries file. */
export const CSV_ROWS = 10_000;
/** What `list` shows: running ones, then ones that ended in the last week. */
export const LIST_RUNNING = 10;
export const LIST_ENDED = 5;
export const LIST_ENDED_MS = 7 * DAY;

export const BUTTONS = {
  join: { label: "Join", emoji: "🎉" },
  leave: { label: "Leave" },
  joinAgain: { label: "Join again" },
  results: { label: "Results", emoji: "📋" },
  claim: { label: "Claim", emoji: "🎁" },
  getPrize: { label: "Get your prize", emoji: "🎁" },
  cancelIt: { label: "Cancel it" },
  cancel: { label: "Cancel giveaway" },
} as const;

const R = (at: number) => timestamp(at, "R");
const F = (at: number) => timestamp(at, "f");
const entries = (n: number) => plural(n, "entry", "entries");

export const TEXT = {
  serverOnly: "Giveaways are per server. Use this in one.",
  notStaff: "Only staff can run giveaways. The server's owner can add staff roles in /settings, on the General page.",

  // start
  posted: (n: number, channel: string, ends: number) => `Posted giveaway #${n} in ${channel}. It ends ${R(ends)} (${F(ends)}).`,
  wrongTime: "Wrong time or prize? Cancel it and start again.",
  pingTip: "To ping a role when a giveaway starts, pick it in /settings, on the Giveaways page.",
  cantPing: (channel: string) => `This bot can't ping roles. To tell a role about it, mention the role yourself in ${channel}.`,
  bareNumber: "Add a unit to the time, like 30m, 2h or 3d.",
  unreadable: (typed: string) => `I can't read "${typed}" as a time. Try 30m, 2h, 3d, or a date and time like 2026-12-01 18:00.`,
  tooShort: (least: string) => `A giveaway runs ${least} at least.`,
  tooLong: (most: string) => `A giveaway runs ${most} at most.`,
  passed: "That time has passed.",
  winnersRange: (most: number) => `Winners must be a whole number from 1 to ${most}.`,
  prizeBlank: "Say what they win.",
  prizeLong: (most: number) => `Keep the prize under ${most} characters.`,
  aboutLong: (most: string) => `Keep the about text under ${most} characters.`,
  everyone: "Everyone has @everyone. To let everyone enter, leave out the role.",
  noLeveling: "This bot has no levels, so it can't check them. Leave out level, or ask the bot's owner to add leveling.",
  levelRange: (most: string) => `Level must be a whole number from 1 to ${most}.`,
  tooMany: (most: number) => `This server has ${most} giveaways running, the most at once. End or cancel one first.`,
  postFailed: (problem: string) => `I couldn't post the giveaway. ${problem}`,
  postBusy: "I couldn't post the giveaway because Discord is busy right now. Try again in a minute.",

  // the post
  ends: (at: number) => `Ends ${R(at)} (${F(at)}).`,
  winnersHost: (winners: number, host: string) => `**${winners}** ${winners === 1 ? "winner" : "winners"}. Hosted by ${host}.`,
  noEntries: "No one has entered yet.",
  entered: (people: number, tickets: number) => `**${people}** entered${tickets !== people ? `, with ${entries(tickets)}` : ""}.`,
  whoCanEnter: "**Who can enter**",
  ruleRole: (role: string) => `• Members with ${role}`,
  ruleLevel: (level: number) => `• Level ${level} or higher`,
  ruleAccount: (age: string) => `• Discord accounts at least ${age} old`,
  ruleMember: (age: string) => `• Members of this server for ${age} or more`,
  ruleBlocked: (roles: string[]) => `• Not members with ${joinList(roles, "or")}`,
  extraEntries: (roles: string[], extra: number) => `**Extra entries**\n• ${roles.join(", ")} +${extra}`,
  footer: (n: number) => `Giveaway #${n}`,

  // Join and Leave
  joined: "You're in! Good luck.",
  joinedExtra: (tickets: number) => `You have ${entries(tickets)}, thanks to your roles.`,
  already: "You're already in. Good luck!",
  drawing: "This giveaway has ended. The winners will be drawn in a moment.",
  ended: "This giveaway has ended.",
  cancelled: "This giveaway was cancelled.",
  notRunning: "This giveaway isn't running.",
  needRole: (role: string) => `You need the ${role} role to enter.`,
  needLevel: (level: number, theirs: number) => `You need level ${level} to enter. You're level ${theirs}.`,
  accountNew: (from: number) => `Your Discord account is too new to enter. You can enter ${R(from)}.`,
  accountNewThis: (age: string) => `Your Discord account is too new to enter this one. Accounts must be at least ${age} old.`,
  memberNew: (from: number) => `You joined this server too recently to enter. You can enter ${R(from)}.`,
  memberNewThis: (age: string) => `You joined this server too recently to enter this one. Members must be here for ${age} first.`,
  blocked: "You can't enter giveaways in this server.",
  unread: "I couldn't check your roles just now. Try again in a minute.",
  left: (prize: string) => `You left the giveaway for **${prize}**.`,

  // the ended and cancelled post
  endedAt: (at: number, people: number) => `Ended ${R(at)}. **${people}** entered.`,
  endedEarly: (by: string, at: number, people: number) => `Ended early by ${by} ${R(at)}. **${people}** entered.`,
  wonBy: (mentions: string[]) => `🏆 Won by ${joinList(mentions)}.`,
  nobodyEntered: "Nobody entered, so nobody won.",
  nobodyCould: "Nobody who entered could win. Press Results to see why.",
  drawStopped: "The draw stopped before it found a winner. Staff can draw again.",
  lateNote: (late: string) => `-# The bot couldn't run when this was due, so the draw was ${late} late. Entries closed on time.`,
  cancelledPost: "This giveaway was cancelled. Nobody won.",

  // the announcement
  fewer: (could: number, asked: number) => `Only ${could} could win, so there ${could === 1 ? "is 1 winner" : `are ${could} winners`} instead of ${asked}.`,
  fewerStopped: (found: number, asked: number) => `The draw stopped early, so there ${found === 1 ? "is 1 winner" : `are ${found} winners`} instead of ${asked}. Staff can draw the rest.`,
  claimWithin: (time: string) => `Press **Claim** within ${time} to get your prize, or a new winner is drawn.`,
  pressForTicket: "Press **Get your prize** to open a ticket with the staff.",
  inTouch: (host: string) => `${host} will be in touch about your prize.`,
  sorry: "-# Sorry for the wait. The bot couldn't run when this was due.",
  announceFooter: (n: number, link: string, people: number) => `[Giveaway #${n}](<${link}>) · ${people} entered`,
  noWinnerEntered: (prize: string) => `Nobody entered the giveaway for **${prize}**, so there's no winner.`,
  noWinnerCould: (prize: string) => `Nobody who entered the giveaway for **${prize}** could win, so there's no winner.`,
  noWinnerStopped: (prize: string) => `The draw for **${prize}** stopped before it found a winner. Staff can draw again.`,
  redrawn: (mentions: string[], prize: string, olds: string[]) => `🎉 Congratulations ${joinList(mentions)}! You won **${prize}** in place of ${joinList(olds)}.`,
  staffDrew: "Staff drew a new winner.",
  redrawnLate: (mentions: string[], prize: string, olds: string[]) => `🎉 Congratulations ${joinList(mentions)}! You won **${prize}** in place of ${joinList(olds)}, who didn't claim it in time.`,

  // the DM to winners (GIVEAWAYS_DM)
  dmWon: (prize: string, server: string) => `🎉 You won **${prize}** in **${server}**!`,
  dmLink: (link: string) => `[Go to the giveaway](<${link}>)`,
  dmInTouch: (host: string) => `${host} will be in touch.`,

  // Claim and Get your prize
  notWinner: "Only this giveaway's winners can claim it.",
  claimedAlready: "You've claimed it already.",
  claimOver: "The time to claim this ran out.",
  claimReplaced: "Staff drew a new winner in your place, so this prize isn't yours to claim.",
  claimed: (prize: string, host: string) => `You claimed **${prize}**. ${host} will be in touch.`,
  claimedTicket: (prize: string, thread: string) => `You claimed **${prize}**. Your prize ticket is ${thread}. The staff will help you there.`,
  claimedRefused: (prize: string, refusal: string, host: string) => `You claimed **${prize}**. ${refusal} ${host} will be in touch.`,
  claimNotice: (name: string, prize: string, n: number, host: string) => `🎁 ${name} claimed **${prize}** (giveaway #${n}). ${host}, please hand it over.`,
  noticeTicket: (thread: string) => `Their ticket is ${thread}.`,
  ticketHeading: "Giveaway prize",
  ticketPrize: "Prize",
  ticketGiveaway: "Giveaway",
  ticketWon: (n: number, at: number) => `#${n}, won ${F(at)}`,
  ticketHost: (host: string) => `Hosted by ${host}.`,

  // Results
  resultsTitle: (n: number) => `Giveaway #${n}`,
  resultsSummary: (prize: string, people: number, tickets: number) => `**${prize}**. ${plural(people, "person", "people")} entered${tickets !== people ? `, with ${entries(tickets)}` : ""}.`,
  youWereIn: (tickets: number) => (tickets === 1 ? "You were in." : `You were in with ${entries(tickets)}.`),
  youWerent: "You didn't enter this one.",
  claimedIt: (mention: string) => `${mention} claimed it.`,
  redrawClaim: (mention: string, old: string) => `🔁 ${mention} was drawn in place of ${old}, who didn't claim in time.`,
  redrawStaff: (mention: string, old: string) => `🔁 Staff drew ${mention} in place of ${old}.`,
  skippedCount: (count: number) => `${plural(count, "person", "people")} drawn ${count === 1 ? "was" : "were"} skipped. They had left the server or no longer met the rules.`,
  drawnAt: (at: number) => `-# Drawn ${F(at)}. Every draw and redraw shows here.`,
  stillDrawing: "The winners are still being drawn. Try again in a minute.",

  // end, reroll, cancel
  endedWon: (n: number, mentions: string[]) => `Giveaway #${n} ended. Won by ${joinList(mentions)}.`,
  endedNobody: (n: number) => `Giveaway #${n} ended. Nobody entered.`,
  endedNobodyCould: (n: number) => `Giveaway #${n} ended. Nobody who entered could win.`,
  endedStopped: (n: number, mentions: string[], reroll: string) => `Giveaway #${n} ended, but the draw stopped early. ${mentions.length ? `Won by ${joinList(mentions)}.` : "It found no winner."} To draw more, use /${reroll}.`,
  ending: (n: number) => `Giveaway #${n} is ending. The winners will be announced in a minute.`,
  noRunning: "There's no running giveaway.",
  noEnded: "No giveaway has ended yet.",
  noSuch: (n: number) => `There's no giveaway #${n}.`,
  endedAlready: (n: number) => `Giveaway #${n} has ended already.`,
  wasCancelled: (n: number) => `Giveaway #${n} was cancelled.`,
  drew: (mention: string, old: string) => `Drew ${mention} in place of ${old}.`,
  drawingNew: (n: number) => `Drawing a new winner for giveaway #${n}. They'll be announced in a minute.`,
  noNewWinner: (old: string) => `Nobody else who entered could win, so ${old} keeps the prize.`,
  // The same two when the redraw stopped at the skip cap (MAX_SKIPS): people were never drawn, so "nobody could" isn't true.
  noNewWinnerStopped: (old: string, reroll: string) => `The draw stopped early and found no one new, so ${old} keeps the prize. To try again, use /${reroll}.`,
  drewFree: (mentions: string[]) => `Drew ${joinList(mentions)} for the empty ${mentions.length === 1 ? "place" : "places"}.`,
  nobodyElse: "Nobody else who entered could win.",
  nobodyElseStopped: (reroll: string) => `The draw stopped early and found no one. To draw more, use /${reroll}.`,
  drawMore: (reroll: string) => `The draw stopped early. To draw more, use /${reroll}.`,
  notEnded: (n: number, end: string) => `Giveaway #${n} hasn't ended yet. End it first with /${end}.`,
  stillBeing: (n: number) => `Giveaway #${n} is still being drawn. Try again in a minute.`,
  didntWin: (name: string, n: number) => `${name} didn't win giveaway #${n}.`,
  pickOne: (n: number, winners: number) => `Giveaway #${n} has ${winners} winners. Pick which one to replace.`,
  noWinnerToReplace: (n: number) => `Giveaway #${n} has no winner to replace.`,
  nobodyNew: "Everyone who entered has been drawn already, so there's nobody new to draw.",
  cleared: (n: number, kept: string) => `Giveaway #${n}'s entries were cleared ${kept} after it ended, so it can't be redrawn.`,
  confirmTitle: (n: number) => `Cancel giveaway #${n}?`,
  confirmText: (prize: string, people: number) => `**${prize}** gets no winner, and its ${entries(people)} ${people === 1 ? "is" : "are"} dropped. This can't be undone.`,
  isCancelled: (n: number) => `Giveaway #${n} is cancelled.`,
  cancelEnded: (n: number, reroll: string) => `Giveaway #${n} has ended already. To change a winner, use /${reroll}.`,

  // list
  listTitle: "Giveaways",
  listRunning: (n: number, prize: string, channel: string, ends: number, people: number, link: string) => `**#${n} · ${prize}** in ${channel}. Ends ${R(ends)}. ${people} entered. [Go to it](<${link}>)`,
  listEndedHeading: "**Ended recently**",
  listEnded: (n: number, prize: string, names: string[], link: string) => `**#${n} · ${prize}**. ${names.length ? `Won by ${joinList(names)}.` : "Nobody won."} [Go to it](<${link}>)`,
  listEmpty: (start: string) => `No giveaways are running. Staff start one with /${start}.`,

  // /settings
  runningNow: (count: number) => (count ? `${plural(count, "giveaway is", "giveaways are")} running now.` : "No giveaways are running."),
  whoRuns: "The owner and the staff roles on the General page can run giveaways.",
  pingNotMentionable: (role: string) => `${role} can't be pinged yet. In Discord, open Server Settings, then Roles, and pick the role. Turn on "Allow anyone to @mention this role".`,
  pingUnknown: (role: string) => `Discord pings ${role} only if anyone may mention it. To check, open Server Settings, then Roles, and pick the role. "Allow anyone to @mention this role" must be on.`,
  problemBusy: (n: number, end: string) => `Giveaway #${n} is waiting for Discord, which keeps asking the bot to slow down. The bot keeps trying. To try now, run /${end} giveaway:${n}.`,
  problemStuck: (n: number, end: string) => `Giveaway #${n} couldn't finish. The bot's logs say why. Run /${end} giveaway:${n} to try again.`,
} as const;

/** The staff log's lines (log.ts posts them). Names, not mentions, so winners aren't pinged twice. */
export const LOG = {
  started: (staff: string, n: number, channel: string, prize: string, winners: number, ends: number) => `🎁 ${staff} started giveaway #${n} in ${channel}. **${prize}**, ${plural(winners, "winner")}, ending ${F(ends)}.`,
  ended: (n: number, people: number, names: string[]) => `🏁 Giveaway #${n} ended. ${people} entered. ${names.length ? `Won by ${joinList(names)}.` : "Nobody won."}`,
  firstOf: (rows: number, people: number) => `-# The first ${formatNumber(rows)} of ${formatNumber(people)} entries.`,
  late: (n: number, late: string) => `⏰ Giveaway #${n} ended ${late} late because the bot couldn't run. Entries closed on time.`,
  skippedLeft: (name: string) => `Skipped ${name}, who had left the server.`,
  skippedRole: (name: string) => `Skipped ${name}, who no longer had the giveaway's role.`,
  skippedBlocked: (name: string) => `Skipped ${name}, who has a role that can't enter.`,
  skippedLevel: (name: string, level: number) => `Skipped ${name}, who is below level ${level}.`,
  skippedNew: (name: string) => `Skipped ${name}, who joined the server too recently.`,
  skipped: (name: string) => `Skipped ${name}, who couldn't win this one.`,
  unchecked: (name: string) => `Couldn't check ${name}'s roles, so they were kept.`,
  roleGone: "Check that the giveaway's role still exists.",
  newWinner: (name: string, n: number, account: string | null, joined: string | null) =>
    `⚠️ ${name} won giveaway #${n}.${account ? ` Their Discord account is ${account} old.` : ""}${joined ? ` They joined the server ${joined} ago.` : ""} Check before handing out the prize.`,
  // `stopped`: the redraw hit its skip cap, so the `stopped` line below follows and "nobody else could win" is left out.
  redrew: (staff: string, n: number, news: string[], olds: string[], stopped: boolean) =>
    `🔁 ${staff} redrew giveaway #${n}. ${news.length ? `${joinList(news)} replaces ${joinList(olds)}.` : `${stopped ? "" : "Nobody else who entered could win, so "}${joinList(olds)} keeps the prize.`}`,
  drewFree: (staff: string, n: number, news: string[], stopped: boolean) =>
    `🔁 ${staff} drew again for giveaway #${n}.${news.length ? ` ${joinList(news)} won.` : stopped ? "" : " Nobody else who entered could win."}`,
  stopped: (n: number, skips: number, reroll: string) => `⚠️ The draw for giveaway #${n} stopped after ${plural(skips, "person", "people")} in a row who couldn't win. Check who can enter, then use /${reroll} to draw again.`,
  // The same stop when the people who couldn't win added up (MAX_ROUND_SKIPS) without that many in a row.
  stoppedInAll: (n: number, skips: number, reroll: string) => `⚠️ The draw for giveaway #${n} stopped after ${plural(skips, "person", "people")} who couldn't win. Check who can enter, then use /${reroll} to draw again.`,
  unclaimed: (olds: string[], n: number, time: string, news: string[]) => `⏰ ${joinList(olds)} didn't claim giveaway #${n} in ${time}. ${joinList(news)} ${news.length === 1 ? "was" : "were"} drawn instead.`,
  nobodyClaimed: (n: number, draws: number) => `Nobody claimed giveaway #${n} after ${draws} draws.`,
  nobodyLeft: (olds: string[], n: number, stopped = false) => `${joinList(olds)} didn't claim giveaway #${n} in time${stopped ? "." : ", and there's nobody left to draw."}`,
  cancelled: (staff: string, n: number) => `🛑 ${staff} cancelled giveaway #${n}. Nobody won.`,
  deleted: (n: number) => `🗑️ Giveaway #${n}'s post was deleted, so it was cancelled.`,
  dmClosed: (name: string) => `Couldn't DM ${name}. They were mentioned in the channel.`,
} as const;

// ── The dashboard (page.tsx, dashboard.ts) ──

const people = (n: number) => plural(n, "person", "people");

/**
 * Every sentence the dashboard shows, in the cards' voice. No Discord markup: names come in bare (dashboard.ts cleans
 * them), times as words. A line true for one giveaway comes from the handler as a `_line` field; the page's own fixed
 * words are true for every giveaway they show on. Sentences the cards already say in plain words are TEXT's.
 */
export const PAGE = {
  // Running: the cards
  noneRunning: "No giveaways are running. When staff start one, it shows up here.",
  entered: (n: number, tickets: number) => (n ? `${people(n)}${tickets !== n ? `, with ${entries(tickets)}` : ""}` : "Nobody yet"),
  /** Their chance as it stands, an estimate: `odds` is "1 in 12" or "60%". */
  chance: (tickets: number, odds: string) => `${tickets > 1 ? `You have ${entries(tickets)}. ` : ""}Your chance so far is about ${odds}.`,
  chanceAll: (tickets: number) => `${tickets > 1 ? `You have ${entries(tickets)}. ` : ""}So far there's a prize for everyone in.`,
  accountThis: (age: string) => `Your Discord account is too new to enter this one. Accounts must be at least ${age} old.`,
  // The rules, under How entering works
  ruleAccount: (age: string) => `Discord accounts must be at least ${age} old to enter.`,
  ruleMember: (age: string) => `Members must be in the server for ${age} before they can enter.`,
  ruleBlocked: "Members with these roles can't enter:",
  ruleBonus: (extra: number) => `These roles get ${plural(extra, "extra entry", "extra entries")}:`,
  ruleClaim: (time: string) => `Winners have ${time} to claim their prize, or someone else is drawn.`,

  // Yours
  tag: { in: "In", won: "Won", claimed: "Claimed", late: "Time ran out", replaced: "Replaced" },
  youreIn: (tickets: number) => (tickets > 1 ? `You're in, with ${entries(tickets)}.` : "You're in."),
  beingDrawn: "It has ended. The winners are being drawn.",
  wonClaim: "You won! Claim it before the time runs out.",
  wonTicket: "You won! Press Get your prize to open a ticket with the staff.",
  wonHost: (host: string) => `You won! ${host} will be in touch about your prize.`,
  wonLate: "You won, but the time to claim it ran out.",
  claimedIt: "You claimed it.",
  expired: "You didn't claim it in time, so someone else was drawn.",
  replaced: "Staff drew a new winner in your place.",
  claimLabel: "Claim prize",
  ticketLabel: BUTTONS.getPrize.label,
  /**
   * The notice at the top: the prize soonest to run out (`left`: the time left to claim it, rounded down, as "over 28
   * hours"; Yours shows the exact Claim by), and how many more wait in Yours.
   */
  claimNotice: (prize: string, ticket: boolean, more: number, left: string) =>
    `You won ${prize}! ${ticket ? "Press Get your prize to open a ticket with the staff." : `You have ${left} left to claim it.`}${more ? ` You have ${more} more to claim in Yours.` : ""}`,
  /** The time left to claim, rounded down: "over 28 hours", or under a minute at the very end. */
  over: (time: string) => `over ${time}`,
  underAMinute: "under a minute",

  // Results
  enteredAll: (n: number, tickets: number) => (n ? `${people(n)} entered${tickets !== n ? `, with ${entries(tickets)}` : ""}.` : "Nobody entered."),
  /** The Results window's Entered fact. */
  enteredCount: (n: number, tickets: number) => (n ? `${people(n)}${tickets !== n ? `, with ${entries(tickets)}` : ""}` : "Nobody"),
  wonBy: (names: string[]) => `Won by ${joinList(names)}.`,
  nobodyEntered: TEXT.nobodyEntered,
  nobodyCould: "Nobody who entered could win.",
  drawStopped: TEXT.drawStopped,
  youWon: "You won this one.",
  /** The person viewing, among a giveaway's winners (named first): "Won by you and Cy.", and at the start of a fact or line. */
  you: "you",
  youStart: "You",
  youWereIn: TEXT.youWereIn,
  youWerent: TEXT.youWerent,
  claimedBy: (names: string[]) => (names.length === 1 ? `${names[0]} claimed it.` : `${joinList(names)} claimed theirs.`),
  redrawClaim: (name: string, old: string) => `${name} was drawn in place of ${old}, who didn't claim in time.`,
  redrawStaff: (name: string, old: string) => `Staff drew ${name} in place of ${old}.`,
  skipped: TEXT.skippedCount,
  late: (late: string) => `The bot couldn't run when this was due, so the draw was ${late} late. Entries closed on time.`,
  endedEarly: (by: string) => `Ended early by ${by}.`,

  // Join, Leave and Claim from the page
  joined: TEXT.joined,
  joinedExtra: (tickets: number) => `You're in, with ${entries(tickets)} thanks to your roles. Good luck!`,
  already: TEXT.already,
  // One answer for every giveaway a member can't join, seen or not: a page Join can name any number, and different
  // words would tell them a giveaway in a channel they can't see exists, and how it stands. The page's lists say the rest.
  shut: {
    gone: "That giveaway isn't open to join.", cancelled: "That giveaway isn't open to join.", ended: "That giveaway isn't open to join.",
    drawing: "That giveaway isn't open to join.",
  },
  cantSee: "That giveaway isn't open to join.",
  cantCheck: "The bot can't check which channels you can see in this server, so join this one in Discord.",
  checkFailed: "I couldn't check that you can see that giveaway's channel. Try again in a minute.",
  accountSoonIn: (wait: string) => `Your Discord account is too new to enter yet. You can enter in ${wait}.`,
  memberSoonIn: (wait: string) => `You joined this server too recently to enter. You can enter in ${wait}.`,
  memberThis: (age: string) => `You joined this server too recently to enter this one. Members must be here for ${age} first.`,
  blocked: TEXT.blocked,
  needRole: "You don't have this giveaway's role, so you can't enter.",
  needLevel: TEXT.needLevel,
  unread: TEXT.unread,
  left: (prize: string) => `You left the giveaway for ${prize}.`,
  notIn: "You're not in that giveaway.",
  /** Leave on a card whose giveaway ended (the page doesn't refresh), said only to someone who is in it. */
  leaveClosed: "That giveaway has ended, so you can't leave it now.",
  claimed: (prize: string, host: string) => `You claimed ${prize}. ${host} will be in touch.`,
  claimedTicket: (prize: string) => `You claimed ${prize}. Your prize ticket is open, and the staff will help you there.`,
  claimedNoTicket: (prize: string, host: string) => `You claimed ${prize}. The prize ticket couldn't open, so ${host} will be in touch.`,
  claim: { notWinner: TEXT.notWinner, claimed: TEXT.claimedAlready, drawing: TEXT.stillDrawing, replaced: TEXT.claimReplaced, over: TEXT.claimOver },

  // Manage
  whoLine: "On this page, anyone with Manage Server can run giveaways. In Discord, the server owner and the staff roles set in /settings can.",
  status: { running: "Running", drawing: "Drawing", ended: "Ended", cancelled: "Cancelled", waiting: "Waiting to claim" },
  title: (n: number, prize: string) => `#${n} · ${prize}`,
  cancelledBy: (by: string) => `Cancelled by ${by}.`,
  cancelledOnly: "Cancelled. Nobody won.",
  drawRunning: "The winners are being drawn now.",
  drawWaiting: "The draw is waiting for Discord, which asked the bot to slow down. It keeps trying.",
  drawStuck: "The draw couldn't finish. Press Finish the draw to try again.",
  redraws: (n: number) => `Drawn again ${n === 1 ? "once" : `${n} times`} because a winner didn't claim in time.`,
  cleared: (kept: string) => `Its entries were cleared ${kept} after it ended, so it can't be drawn again.`,
  endTitle: (n: number) => `End giveaway #${n} now?`,
  finishTitle: (n: number) => `Finish giveaway #${n}'s draw?`,
  rerollTitle: (n: number) => `Draw a new winner for giveaway #${n}?`,
  /** Reroll on one winner's row in Who was drawn (a winner who hasn't claimed yet). */
  rerollOne: (name: string) => `Draw someone else in place of ${name}?`,
  rerollLine: "The winner you pick loses the prize. A new one is drawn at random from the people never drawn.",
  /** Reroll on a waiting winner's row: the time they still have, rounded down (`left`: "over 28 hours"). */
  rerollWait: (name: string, left: string) => `${name} still has ${left} to claim it.`,
  emptyTitle: (n: number) => `Draw for giveaway #${n}'s empty places?`,
  emptyLine: (n: number) => `${n === 1 ? "1 place is" : `${n} places are`} empty. The bot draws a winner for each from the people never drawn.`,
  drawn: { won: "Won", claimed: "Claimed", replaced: "Replaced", expired: "Time ran out", skipped: "Skipped", waiting: "Waiting to claim" } as Readonly<Record<string, string>>,
  skipReason: {
    left: "Skipped: they had left the server.", role: "Skipped: they no longer had the giveaway's role.", blocked: "Skipped: they have a role that can't enter.",
    level: "Skipped: they were below the giveaway's level.", new: "Skipped: they joined the server too recently.", other: "Skipped: they couldn't win this one.",
  } as Readonly<Record<string, string>>,
  unchecked: "The bot couldn't check their roles, so they were kept.",
  replacedBy: (by: string) => `Replaced by ${by}.`,
  newWinner: (account: string | null, joined: string | null) =>
    [account ? `Their Discord account is ${account} old.` : "", joined ? `They joined the server ${joined} ago.` : "", "Check before handing out the prize."].filter(Boolean).join(" "),
  /** Who was drawn, with GIVEAWAYS_DM on: the DM goes later, through the queue, and Camel's app may refuse it (camel-app-rules.md). */
  dmLine: "The bot also DMs each winner when it's allowed to. If a DM can't go, the winner still finds the news in the channel.",
  /** What only the bot's owner changes (config.ts), through camel-builder. Staff read it too, so it names the owner. */
  ownerLine: (dm: boolean, pings: boolean) =>
    `The bot doesn't ${[dm ? "" : "DM winners", pings ? "" : "ping a role when a giveaway starts"].filter(Boolean).join(" or ")}. The bot's owner can ask camel-builder to turn that on.`,

  // Start, End, Reroll, Cancel from the page
  previewPrize: "Your prize",
  runsFor: (least: string, most: string) => `A giveaway runs from ${least} to ${most}.`,
  everyone: "Everyone has @everyone. To let everyone enter, leave the role empty.",
  pickChannel: "Pick a channel to post it in, or set the Giveaway channel in Settings.",
  cantPost: "You can't see or post in that channel. Pick another one.",
  postProblem: {
    no_permission: "The bot can't post in that channel. Give it Send Messages there, or pick another channel.",
    not_added: "The bot isn't added to that channel. Add it there, or pick another channel.",
    no_access: "The bot can't see that channel. Give it View Channel there, or pick another channel.",
    gone: "That channel was deleted. Pick another one.",
    busy: "Discord is busy right now. Try again in a minute.",
    stopped: "The bot stopped posting in that channel after Discord refused it 3 times. Check its permissions there, then try again in a few hours.",
    other: "I couldn't post the giveaway. Check the bot can post in that channel.",
  } as Readonly<Record<string, string>>,
  started: (n: number, runs: string) => `Posted giveaway #${n}. It runs for ${runs}.`,
  endedWon: (n: number, names: string[]) => `Giveaway #${n} ended. Won by ${joinList(names)}.`,
  endedNobody: (n: number) => `Giveaway #${n} ended. Nobody entered.`,
  endedNobodyCould: (n: number) => `Giveaway #${n} ended. Nobody who entered could win.`,
  endedStopped: (n: number, names: string[]) =>
    `Giveaway #${n} ended, but the draw stopped early. ${names.length ? `Won by ${joinList(names)}.` : "It found no winner."} To draw more, press Draw for the empty places.`,
  ending: TEXT.ending,
  endedAlready: TEXT.endedAlready,
  wasCancelled: TEXT.wasCancelled,
  notEnded: (n: number) => `Giveaway #${n} hasn't ended yet. End it first.`,
  stillBeing: TEXT.stillBeing,
  drew: (name: string, old: string) => `Drew ${name} in place of ${old}.`,
  drawingNew: TEXT.drawingNew,
  noNewWinner: TEXT.noNewWinner,
  noNewWinnerStopped: (old: string) => `The draw stopped early and found no one new, so ${old} keeps the prize. To try again, press Reroll a winner.`,
  drewFree: (names: string[], stopped: boolean) =>
    `Drew ${joinList(names)} for the empty ${names.length === 1 ? "place" : "places"}.${stopped ? " The draw stopped early. To draw more, press Draw for the empty places." : ""}`,
  nobodyElse: TEXT.nobodyElse,
  nobodyElseStopped: "The draw stopped early and found no one. To draw more, press Draw for the empty places.",
  nobodyNew: TEXT.nobodyNew,
  noWinnerToReplace: TEXT.noWinnerToReplace,
  noEmpty: "There are no empty places left. Someone already drew for them.",
  postDeleted: "Its post was deleted, so the giveaway was cancelled.",
  notAWinner: "They aren't one of its winners any more. Reload the page and pick again.",
  /** Reroll on a waiting winner's row, pressed after they claimed (the window was older), or after their time ran out. */
  claimedSince: (name: string) => `${name} claimed their prize already, so they stay a winner.`,
  timeUpSince: (name: string) => `${name}'s time to claim ran out. Reload the page to see where it stands.`,
  pickWinner: "Pick which winner to replace.",
  isCancelled: TEXT.isCancelled,
  cancelEnded: (n: number) => `Giveaway #${n} has ended already. To change a winner, press Reroll a winner.`,
  noSuch: "There's no giveaway with that number.",

  // Settings
  saved: (labels: string[]) => `Saved: ${joinList(labels)}.`,
  nothingChanged: "Nothing changed.",
  reload: "That didn't work. Reload the page and try again.",
} as const;
