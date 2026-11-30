// Every text people read: members' notes and DMs, staff's cards and replies, setup and the rules panel. Plain words,
// one idea a sentence. {…} parts are filled in by the functions. Change the words here (in any language).
import { joinList, plural, timestamp } from "../core/index.ts";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, WEEK = 7 * DAY;

/** A length in words: "10 minutes", "1 hour", "1 week", "28 days". */
export function lengthWords(ms: number): string {
  if (ms === WEEK) return "1 week";
  for (const [size, unit] of [[DAY, "day"], [HOUR, "hour"], [MINUTE, "minute"]] as const) {
    if (ms >= size && ms % size === 0) return plural(ms / size, unit);
  }
  return ms >= DAY ? plural(Math.round(ms / DAY), "day") : plural(Math.max(1, Math.round(ms / MINUTE)), "minute");
}

/** How long is left, in whole units, with at least one minute. */
export function leftWords(ms: number): string {
  for (const [size, unit] of [[DAY, "day"], [HOUR, "hour"], [MINUTE, "minute"]] as const) {
    if (ms >= size) return plural(Math.floor(ms / size), unit).replace(" ", " more ");
  }
  return "1 more minute";
}

/** A strike step as a noun: "10 minute timeout", "kick", "ban". */
export const stepWords = (step: { kind: "timeout" | "kick" | "ban"; ms: number }): string => step.kind === "timeout" ? `${lengthWords(step.ms).replace(/s$/, "").replace(" ", " ")} timeout` : step.kind;

/** "a 1-hour timeout". */
export const timeoutWords = (ms: number) => `a ${lengthWords(ms).replace(" ", "-").replace(/s$/, "")} timeout`;

/** How long ago, in words: "2 years ago", "3 weeks ago", "just now". */
export function agoWords(ms: number): string {
  const units: Array<[number, string]> = [[365 * DAY, "year"], [30 * DAY, "month"], [WEEK, "week"], [DAY, "day"], [HOUR, "hour"], [MINUTE, "minute"]];
  for (const [size, unit] of units) if (ms >= size) return `${plural(Math.floor(ms / size), unit)} ago`;
  return "just now";
}

/** A date each reader sees in their own time zone: "October 29, 2026". */
export const dateStamp = (at: number) => `<t:${Math.floor(at / 1000)}:D>`;

/** A code block whose text can't close it, so mentions and links in it stay inert. */
export const quoted = (text: string, spoiler = false) => {
  const block = `\`\`\`\n${(text || " ").replace(/```/g, "ˋˋˋ")}\n\`\`\``;
  return spoiler ? `||${block}||` : block;
};

// ── Members: reasons, the note in the channel, DMs ──

export const REASONS: Readonly<Record<string, string>> = {
  scam: "It has a scam link.",
  scamline: "It has a link that looks like a scam.",
  files: "It has a file type that can carry viruses.",
  invites: "It has an invite to another server.",
  links: "It has a link to a site that isn't allowed here.",
  newlinks: "New accounts can't post links yet.",
  words: "It has a word that isn't allowed here.",
  mentions: "It mentions too many people.",
  flood: "You sent too many messages too fast.",
  repeats: "You sent the same message again and again.",
  caps: "It's mostly capital letters.",
};
export const reasonFor = (rule: { id: string; kind: string; name: string }) =>
  rule.kind === "ai" ? `It breaks the rule **${rule.name}**.` : REASONS[rule.id] ?? `It breaks the rule **${rule.name}**.`;

/** The first time is forgiven: next time is a strike. In the gentle start the AI's removals are warnings for a few days, so it doesn't say that. */
export const WARNING_ONLY = "This time it's only a warning. Next time it's a strike.";
export const WARNING_ONLY_GENTLE = "This time it's only a warning.";
export const NOTE = {
  removed: (mention: string, reason: string) => `${mention}, I removed your message. ${reason}`,
  warned: (mention: string, reason: string, gentle = false) => `${mention}, I removed your message. ${reason} ${gentle ? WARNING_ONLY_GENTLE : WARNING_ONLY}`,
  timedOut: (mention: string, length: string, reason: string) => `${mention}, I removed your message and timed you out for ${length}. ${reason}`,
  scam: (mention: string) => `${mention}, I removed your message and timed you out for 1 day. It has a scam link, so your account may be hacked. Check your DMs.`,
};

/** What comes next, for a DM: "At 3 strikes you'll be timed out for 1 hour." */
export function nextStepSentence(next: { at: number; kind: string; ms: number } | null): string {
  if (!next) return "More strikes mean longer timeouts.";
  if (next.kind === "kick") return `At ${next.at} strikes you'll be removed from the server.`;
  if (next.kind === "ban") return `At ${next.at} strikes you'll be banned.`;
  return `At ${next.at} strikes you'll be timed out for ${lengthWords(next.ms)}.`;
}

/** What an Undo did, for the words that say so. */
export interface Undone { back: boolean; struck: boolean; lifted: boolean; unbanned: boolean }
export const DM = {
  removedTitle: (server: string) => `Your message in ${server} was removed.`,
  strikes: (n: number, lasts: number) => `You have ${plural(n, "strike")} now. Each one goes away ${lengthWords(lasts)} after it was given.`,
  appealLine: "If this was a mistake, press **Appeal**.",
  timedOutTitle: (server: string, length: string) => `You're timed out in ${server} for ${length}.`,
  stepStrikes: (n: number, rule: string) => `You have ${plural(n, "strike")}. The last one was for breaking the rule **${rule}**.`,
  talkAgain: (until: number) => `You can talk again ${timestamp(until)}.`,
  scamTitle: (server: string) => `Your account posted a scam link in ${server}.`,
  scam: ["So I removed it and timed you out for 1 day. Your account may be hacked.", "Change your Discord password and turn on two-factor login (User Settings > My Account).", "Then press **Appeal** to ask staff to lift the timeout."],
  staffStrikeTitle: (server: string) => `A moderator in ${server} gave you a strike.`,
  theySaid: "They said this.",
  staffReason: "Staff gave this reason.",
  noReason: "Staff didn't give a reason.",
  kickTitle: (server: string) => `You were removed from ${server}.`,
  kickAgain: "You can join again with an invite.",
  banTitle: (server: string, length: string | null) => (length ? `You were banned from ${server} for ${length}.` : `You were banned from ${server}.`),
  banAppeal: "If you think this was a mistake, press **Appeal**. You'll see the answer on this message.",
  /** The follow-up when a ban or kick the member was told of didn't go through. */
  notRemoved: (server: string, ban: boolean) => `Sorry. You were not ${ban ? "banned from" : "removed from"} **${server}** after all.`,
  strikeRemoved: (server: string, n: number) => `A strike in **${server}** was removed. You have ${n} now.`,
  /** The apology after Undo: only what was true (a strike given, a message put back). */
  undone: (server: string, what: Undone) => `Sorry about that. Your message in **${server}** was removed by mistake.${what.back ? " Staff put it back" : ""}${what.struck ? `${what.back ? ", and the" : " The"} strike is gone` : ""}${what.back || what.struck ? "." : ""}${what.back ? "" : " You can post it again."}${what.lifted ? " Your timeout is lifted." : ""}${what.unbanned ? " You're unbanned. You can join again with an invite." : ""}`,
};

// ── Appeals ──

export const APPEAL = {
  button: "Appeal", check: "Check my appeal",
  /** Every appeal's answer is kept for Check my appeal: a DM can't reach someone who is banned, kicked or gone. */
  sent: (server: string) => `Your appeal is with the staff of **${server}**. You'll see the answer when you press **Check my appeal** on this message.`,
  sentLine: (at: number) => `Appeal sent ${timestamp(at)}. You'll see the answer when you press Check my appeal on this message.`,
  ticket: (server: string, channel: string) => `Your appeal is with the staff of ${server}. They opened a ticket for it: ${channel}. You'll see the answer there and when you press Check my appeal.`,
  waiting: "Staff haven't answered yet. Check again later.",
  already: "You already appealed this.",
  off: (server: string) => `Appeals are off in ${server}.`,
  noBans: (server: string) => `${server} doesn't take appeals for bans.`,
  tooOld: "This was over 30 days ago, so it can't be appealed.",
  undone: "This was already undone.",
  blocked: (server: string) => `${server} isn't taking appeals from you.`,
  accepted: (server: string) => `**Good news.** The staff of **${server}** accepted your appeal.`,
  acceptedWhat: { strike: "The strike is gone.", timeout: "Your timeout is lifted.", ban: "You're unbanned. You can join again with an invite.", kick: "You can join again with an invite." },
  /**
   * An accepted appeal while a ban of theirs stands (another one, or one since): what staff took back (`done`, from
   * takenBack), and that they stay banned. Never "accepted", never "Good news", never "join again". `again`: the answer
   * lifted a ban, and they were banned since.
   */
  acceptedBanned: (server: string, done: string, again: boolean) =>
    `The staff of **${server}** ${done}. ${again ? `You've been banned from **${server}** again since.` : `You're still banned from **${server}**.`}`,
  /**
   * Only what was taken back: a kick can't be, and a timeout that wasn't lifted (it ended, changed since, or Discord
   * lifted nothing) wasn't, so those were taken back on their record.
   */
  takenBack: {
    strike: "looked at your appeal and took back the strike", timeout: "looked at your appeal and took back the timeout", ban: "looked at your appeal and took back the ban",
    kick: "looked at your appeal and took back the kick on your record", timeoutStays: "looked at your appeal and took back the timeout on your record",
  },
  kept: (server: string) => `The staff of **${server}** looked at your appeal and kept their decision.`,
  toldDm: "Told them by DM.", toldCheck: "They'll see it when they press Check my appeal.", toldNot: "Couldn't DM them. They'll see it when they press Check my appeal.",
};

// ── Staff: cards ──

/** Where an AI rule acts on its own, in plain words (cards before version 20 said "It acts from 90%."). */
export const actsFrom = (line: number) => `It removes a message on its own when it's ${line}% sure.`;

export const CARD = {
  removed: (rule: string) => `Removed · ${rule}`,
  removedTimedOut: (rule: string) => `Removed and timed out · ${rule}`,
  unsure: (rule: string) => `Unsure · ${rule}`,
  checkOn: (name: string) => `Check on ${name}`,
  urgent: (rule: string) => `Urgent · ${rule}`,
  merged: (n: number, rules: string) => `${n} messages removed · ${rules}`,
  where: (channel: string, at: number, link: string) => `In ${channel} · ${timestamp(at)} · [See where it was](${link})`,
  files: (names: string[]) => (names.length === 1 ? `It had a file, ${names[0]}.` : `It had ${names.length} files, ${names.join(" and ")}.`),
  textGone: "The text is no longer kept.",
  strikesField: (n: number, next: { at: number; kind: string; ms: number } | null) =>
    next ? `${n} now · next at ${next.at}, ${next.kind === "timeout" ? timeoutWords(next.ms) : next.kind === "kick" ? "a kick" : "a ban"}` : `${n} now · at the top step. Kick or ban if it goes on.`,
  flagged: (n: number, undone: number) => `${n === 1 ? "Once" : `${n} times`} in 30 days${undone ? `, ${undone} undone` : ""}`,
  account: (made: number, joined: number | null) => `Made ${agoWords(Date.now() - made)}${joined ? ` · joined ${agoWords(Date.now() - joined)}` : ""}`,
  whyAi: (sure: number, before: number) => `The AI was ${sure}% sure${before ? `, after reading the ${before === 1 ? "message" : `${before} messages`} before it` : ""}.`,
  whyUnsure: (sure: number, line: number) => `The AI was ${sure}% sure. ${actsFrom(line)}`,
  whyScam: (site: string, brand?: string) => (brand ? `Found ${site}, which looks like ${brand} but isn't.` : `Found ${site} with a free-gift line.`),
  /** Why a built-in check caught it, from what it found: a word, a count, a site. */
  whyCode: (id: string, rule: string, found: string) => (found ? (({
    words: `It has the word '${found}'.`, mentions: `It mentions ${found} people.`,
    flood: `They sent ${found} messages in 8 seconds.`, repeats: `They sent the same message ${found} times in 60 seconds.`, caps: `${found} of its letters are capitals.`,
  }) as Record<string, string>)[id] ?? `Found ${found}.` : `${rule} caught it.`),
  footer: (n: number, user: string) => `Case ${n} · User ID ${user} · Only staff can press these`,
  unsureDone: (response: string) => `Nothing yet. The message is still up. Remove it ${response}, as the rule says.`,
  safety: (mention: string) => `${mention} may be thinking about hurting themselves. The message is still up, and they weren't told or punished. Someone they trust could reach out in a DM. If they may be in danger right now, their local emergency number is the fastest help.`,
  urgentText: (mention: string, id: string, deleted: boolean) => `${deleted ? "Removed a message and timed out" : "Timed out"} ${mention} for 1 day. Please look at this now. If it's real, report their account to Discord: open their profile, press ⋯ and Report. ${deleted ? `The message is gone, so give Discord their user ID (${id}) and what it said.` : "The message stays up for 10 minutes so you can report it, then the bot deletes it."} How to report: dis.gd/report.`,
  pingLine: (mentions: string) => `${mentions}, this needs someone now.`,
  staffTitle: (what: string, by: string) => `${what} · by ${by}`,
  handled: { undone: "Undone ·", right: "Right call ·", dismissed: "Dismissed ·", removed: "Removed ·", deleted: "Deleted ·", onIt: "On it ·", accepted: "Accepted ·", kept: "Kept ·" },
  undoneBy: (who: string, at: number, what: Undone, learns: boolean) => {
    const items = [what.back && "the message is back", what.struck && "the strike is gone", what.lifted && "their timeout is lifted", what.unbanned && "they're unbanned"].filter(Boolean).join(", ").replace(/^./, first => first.toUpperCase());
    return `Undone by ${who} ${timestamp(at)}.${items ? ` ${items}` : ""}${learns ? `${items ? ", and the" : " The"} bot will be a little less strict about this rule` : ""}${items || learns ? "." : ""}`;
  },
  handledBy: (who: string, at: number) => `By ${who} ${timestamp(at)}.`,
  already: (who: string) => `Already handled by ${who}.`,
  notStaff: (setup: string) => `Only staff can use these buttons. The owner can add your role with ${setup}.`,
  allowedWord: (word: string) => `**${word}** is allowed now in this server.`,
  allowedSite: (site: string) => `**${site}** is allowed now in this server.`,
  putBackFailed: (channel: string, text: string) => `Couldn't put it back in ${channel}. Here's what it said.\n${quoted(text)}`,
  putBackSent: (at: number) => `-# Sent ${timestamp(at, "t")}`,
  putBackFooter: "Put back by staff after the bot removed it by mistake",
  replyingTo: (link: string) => `Replying to [this message](${link})`,
  fileGone: (names: string[]) => `(It had ${names.length === 1 ? `a file, ${names[0]},` : `${names.length} files, ${names.join(" and ")},`} which can't be put back.)`,
  summaryTitle: "Small clean-ups in the last hour",
  summaryHeld: (removals: number, unsure: number) => `${removals ? plural(removals, "more removal") : ""}${removals && unsure ? " and " : ""}${unsure ? `${unsure} times the bot was unsure` : ""} went here instead of their own cards, to keep this channel readable.`,
  putOneBack: "Put one back…",
  /** The AI check paused because the bot is out of AI. `said`: camel's words for it, with when it comes back ("": not known). */
  aiPaused: (said: string) => `The AI check is paused. ${said || "This bot is out of AI for now."} The check tries again every hour and starts again by itself. The built-in checks still run. They catch scam links, invites, blocked words, mass mentions, flooding and repeats.`,
  noDm: "Their DMs are closed, so they weren't told by DM.",
};

/** What a response does, as staff read it ("Delete it and give a strike"). */
export const RESPONSES: Readonly<Record<string, string>> = {
  watch: "Leave it and ask staff", delete: "Delete it", strike: "Delete it and give a strike", strike2: "Delete it and give 2 strikes", timeout: "Delete it and time them out",
};
/** What the rules that always do the same say on their page, in place of the choice of what happens. */
export const RULE_FIXED = {
  minors: "This rule always does the same. It times them out for 1 day and alerts staff.",
  selfharm: "This rule never removes a message or punishes anyone. It alerts staff, and the message stays up.",
  testMinors: "Staff would be alerted, and they'd be timed out for 1 day.", testSelfharm: "This would stay up, and staff would be alerted.",
};

/** "deletes it and gives a strike" (an Unsure card's Remove it). */
export const RESPONSE_DOES: Readonly<Record<string, string>> = {
  watch: "deletes it", delete: "deletes it", strike: "deletes it and gives a strike", strike2: "deletes it and gives 2 strikes", timeout: "deletes it and times them out",
};

/** A card's Done lines. */
export const DONE = {
  deleted: "Deleted.", strike: (n: number) => `Gave strike ${n}.`, strikes: (from: number, to: number) => `Gave strikes ${from} and ${to}.`,
  warned: "Only a warning this time, so no strike.", timedOut: (length: string) => `Timed them out for ${length}.`,
  told: (channel: boolean, dm: boolean) => (channel && dm ? "Told them in the channel and by DM." : channel ? "Told them in the channel." : dm ? "Told them by DM." : ""),
  step: (n: number, what: string) => `At ${plural(n, "strike")}, ${what}.`,
  alsoDeleted: (n: number) => `Also deleted ${plural(n, "other message")} of theirs from the last 10 minutes.`,
  theyDeleted: "They deleted it first.",
  noDelete: (channel: string) => `Couldn't delete it. The bot needs Manage Messages in ${channel}.`,
  noTimeout: "Couldn't time them out. The bot's role is below theirs.",
  heldBack: "The bot is near camel's limit of deletes, so it left the message up for you.",
  minorsHeld: "The message stays up for 10 minutes so staff can report it.",
};

/** Safety limits (camel's caps on a bot): what a refused action says, and where the owner raises them. */
export const LIMITS_TEXT = {
  where: "The owner can raise this on the bot's page at bots.camelai.com (Settings, Safety limits).",
  rate: "Too many moderation actions this minute, so the bot will try again in a moment.",
  breaker: (until: number | null, what: string) => `camel paused this bot's deletes, bans and kicks${until ? ` until ${timestamp(until, "t")}` : " for a while"}, after more than ${what} in 10 minutes. Until then the bot leaves messages up and asks you here.`,
  /** A strike's kick or ban that Camel's app's limit stopped, on its card before core's words (kickBanLimit). */
  stepStopped: (ban: boolean) => (ban ? "They weren't banned." : "They weren't kicked."),
};

// ── Staff: commands ──

export const REPLY = {
  warned: (mention: string, n: number) => `Gave ${mention} a strike. They have ${n} now.`,
  stepRan: (n: number, length: string) => `That's ${plural(n, "strike")}, so they're timed out for ${length}.`,
  stillBanned: (why: string) => `They're still banned. ${why}`,
  /** Undo or Accept on a ban case (or a strike whose step banned) that a newer ban or unban replaced: refused, as that case is the one that counts. */
  banReplaced: (unban: string) => `The ban was changed since. Unban with ${unban}, or answer the newer case.`,
  /** The same, when an unban replaced it: its time's end, or someone's unban. There's no ban, so nothing to unban. */
  banEnded: "The ban already ended, so there's no ban to lift.",
  unbannedSince: "They were unbanned since, so there's no ban to lift.",
  /** Keep it on a ban's appeal after an unban (its time's end, or someone's): there's no ban left to keep. */
  nothingToKeep: "They're unbanned now, so there's nothing to keep.",
  /** Accept on that appeal: nothing to lift, so it only closes the appeal. */
  closesEnded: "The ban already ended, so this closes the appeal.",
  closesUnbanned: "They were unbanned since, so this closes the appeal.",
  /** Accept on a strike whose step's ban had its own appeal kept: that ban stays, so the strike's appeal isn't accepted. */
  banKept: (unban: string) => `The ban's appeal was kept, so the ban stays. Unban with ${unban}.`,
  timeoutChanged: "Their timeout changed since, so it stays.", timeoutOver: "Their timeout had already ended.",
  /** A lift Discord refused: what stays, then why (never in the words "time out", which name a timeout that wasn't set). */
  timeoutStays: (why: string) => `Their timeout couldn't be lifted.${why ? ` ${why}` : ""}`,
  botBelow: "The bot's role must be above theirs (Server Settings > Roles), and it needs Timeout Members.",
  liftLater: (timeout: string) => `Lift it with ${timeout} and 0 in a minute.`,
  /** A read of their timeout that Discord didn't answer: refused before anything changes, as nothing is lifted blind. */
  noAnswer: "Discord didn't answer. Try again in a minute.",
  wait: "Discord asked the bot to wait.",
  timedOut: (mention: string, length: string) => `Timed out ${mention} for ${length}.`,
  lifted: (mention: string) => `Lifted ${mention}'s timeout.`,
  kicked: (mention: string) => `Kicked ${mention}.`,
  banned: (mention: string, deleted: string | null) => `Banned ${mention}.${deleted ? ` Deleted their messages from ${deleted}.` : ""}`,
  unbanned: (mention: string) => `Unbanned ${mention}.`,
  purged: (n: number) => `Deleted ${plural(n, "message")}.`,
  purgeNone: "Nothing to delete in the last 100 messages here. Bots' messages and those over 14 days old are left.",
  purgeLimit: (n: number) => `The bot has deleted ${n} messages in the last 10 minutes. camel lets a bot delete 500 in 10 minutes, so try again in a few minutes.`,
  removalLimit: "camel lets a bot ban 20 people in 10 minutes. Try again in a few minutes, or time them out now.",
  noPermission: (permission: string, verb: string) => `You need Discord's ${permission} permission to ${verb} from a card.`,
  notIn: (name: string) => `${name} isn't in this server.`,
  notBanned: (name: string) => `${name} isn't banned here.`,
  badLength: "Write a time like 10m, 2h or 1d, up to 28 days. 0 lifts a timeout.",
  /** Undo or Accept of a staff timeout the bot's role isn't above (Discord refuses the lift as it refuses setting one). */
  cantLift: (name: string) => `The bot's role isn't above ${name}, so it can't lift their timeout.`,
  botRefused: (verb: string, name: string, permission: string) => `Discord won't let the bot ${verb} ${name}. Its role must be above theirs (Server Settings > Roles), and it needs ${permission}.`,
  noted: "Note added.",
  botStrikes: "Bots don't get strikes.",
  ownCase: "You can't answer your own case.",
  /** An appeal whose case was undone since (Undo, Put one back): Keep it would tell them the opposite of the truth. */
  appealUndone: "This case was undone, so the appeal has nothing left to answer.",
  /** A moderator Discord timed out: Discord leaves them only reading until it ends, whatever their roles. */
  youreTimedOut: "You're timed out in this server, so you can't do that until it ends.",
  serverOnly:"Moderation is per server. Use this in one.",
};

// ── Raids ──

export const RAID_TEXT = {
  title: "Possible raid",
  startedBy: (by: string, reason: string) => `Started by ${by}. ${reason}`,
  started: (at: number, signs: string) => `Started ${timestamp(at)}. ${signs}`,
  signs: {
    joins: (n: number, usual: number) => `${n} new accounts joined in a minute (usually ${usual}).`,
    same: (n: number) => `${n} accounts sent the same message.`,
    newPosters: (n: number) => `${n} new accounts posted at once.`,
    mentions: (n: number) => `${n} members sent mass mentions.`,
  },
  modeField: "Raid mode", modeOn: (until: number) => `On until ${timestamp(until, "t")}, 15 minutes after the last sign.`,
  ended: (by: string) => `Ended by ${by}.`, endedQuiet: "It ended by itself, 15 minutes after the last sign.",
  notRaid: (by: string) => `${by} said it's not a raid. The raid's holds and timeouts are lifted.`,
  doneField: "Done so far",
  /** `left`: once Camel's app's limit stopped its bans, how many are left to ban (banned is then how many went before). */
  done: (deleted: number, timedOut: number, held: number, banned: number, ban: number, left: number | null = null) =>
    [`${plural(deleted, "message")} deleted`, `${plural(timedOut, "account")} timed out for 1 day`, `${plural(held, "new account")} held until it ends`,
      ...(left !== null ? [banned ? `Banned ${banned}` : "None banned", `${plural(left, "account")} left to ban`] : ban ? [`Banned ${banned} of ${ban}`] : [])].join(" · "),
  elseField: "What else to do",
  pause: "Pause invites in Discord too. It's in Server Settings > Safety Setup.",
  lockByHand: "To stop everyone posting for a while, lock channels by hand.",
  banLeft: "Banning them also removes their messages.",
  end: "End raid mode", notARaid: "It's not a raid",
  ban: (n: number) => `Ban the ${plural(n, "spam account")}`,
  banConfirm: (n: number) => `Ban ${plural(n, "account")} and delete their messages from the last day?`,
  banThem: "Ban them", cancel: "Cancel",
  alreadyBanning: "They're already being banned.",
  /** Timeouts queued at the bot's moderation lane (LANE_CAPS: 100 a minute, under camel's rate). */
  waiting: (n: number) => `${n} timeouts wait their turn (100 actions a minute).`,
};

// ── Other staff lines ──

export const PINGS = {
  me: "Ping me for urgent cards", stop: "Stop pinging me",
  added: "You'll be pinged for urgent cards here.", removed: "You won't be pinged for urgent cards anymore.",
  full: (max: number) => `The ping list is full (${max} people). Someone has to leave it first.`,
  who: (mentions: string) => `Urgent cards ping ${mentions}.`,
  nobody: "Nobody gets pinged for urgent cards. Press Ping me on the intro card.",
};

export const INTRO = {
  hello: (owner: string) => `${owner}, this is where the bot tells staff what it does.`,
  title: "Moderation cards",
  text: (setup: string, keep: string) => [
    "The bot posts a card here each time it removes something or isn't sure, with buttons to undo it or act. This channel is private to staff.",
    `Until staff roles are set, the owner and anyone with Discord's moderator permissions can press the buttons. Use ${setup}, which takes two minutes.`,
    `To spot raids and show the conversation around a message, the bot keeps messages' text for ${keep}, then deletes it.`,
  ],
  topic: "Moderation cards from this bot. Only staff can see this channel.",
  staffCantSee: (channel: string, roles: string) => `${roles} can't see ${channel} yet, and the bot can't change that. Open the settings of ${channel}, then Permissions, and add ${roles} with View Channel.`,
  noChannel: (setup: string) => `The bot has no Mod alerts channel, and it couldn't make #mod-alerts. It needs Manage Channels. Or pick a channel in ${setup}.`,
  noPlace: (server: string, setup: string) => `I removed a message in **${server}**, but I have no place to tell staff. Run ${setup} there to pick a channel. I couldn't make a #mod-alerts channel. The bot needs Manage Channels.`,
  /** After a change in /mod setup, when the card can't be drawn again (Discord busy): what was done, then this. */
  saved: "Your change is saved.",
  cardNextTime: "The card shows it next time.",
};

/** The Moderation page of /settings, and setup's numbers ("Today the bot removed 12 messages…"). */
export const STATUS = {
  today: (removed: number, undone: number, unsure: number) => `Today the bot removed ${plural(removed, "message")}. Staff undid ${undone}, and ${unsure} ${unsure === 1 ? "was" : "were"} unsure.`,
  steps: (text: string, lasts: number) => `Strikes lead to ${text}, and each lasts ${lengthWords(lasts)}.`,
  ai: (on: boolean, until: number) => (on ? `The AI check is on${until ? `, and gentle until ${dateStamp(until)}` : ""}.` : "The AI check is off."),
  rulesWhere: (rules: string) => `The rules are in ${rules}.`,
  pingRoleMuted: (role: string) => `${role} can't be pinged. In Server Settings > Roles, turn on Allow anyone to @mention this role.`,
  steps_bad: (part: string) => `Couldn't read '${part}' in Strike steps. Write steps like 2 = 10m, 3 = 1h, 6 = ban.`,
  content: "The bot gets empty messages, so it can't check them. Its Discord app needs the Message Content intent.",
  aiTrouble: "The AI check failed 5 times in a row, so it rests for 5 minutes.",
};

// ── The dashboard ──

export const PAGE = {
  tag: { removed: "Removed", unsure: "Unsure", urgent: "Urgent", checkOn: "Check on them", undone: "Undone", appealed: "Appealed", accepted: "Accepted", kept: "Kept" },
  textGone: CARD.textGone,
  /** A flag's small line, in the card's own words: "The AI was 94% sure · 3 times in 30 days" (the page joins the parts). */
  ai: (sure: number) => CARD.whyAi(sure, 0).replace(/\.$/, ""),
  times: (n: number) => CARD.flagged(n, 0),
  /** A Check on them row's line, and its window's: where it stands, then what its two buttons do, as the module names a button ("Press …"). */
  safety: "The message is still up. They weren't told or punished. Press I'm on it to tell other staff you have it, or It was a joke to close it.",
  held: DONE.minorsHeld,
  heldGone: "The bot deleted it after 10 minutes.",
  sameText: (n: number) => `${n} people sent this same message.`,
  /** The other removals on a row's card: only what the row doesn't say (`rules`: theirs, when one broke another rule). */
  merged: (n: number, rules: string) => `Removed with ${plural(n, "more message")}${rules ? `, for ${rules}` : ""}.`,
  timedOutToo: "The bot timed them out too.",
  /** Delete it's line: `held`, while the bot would still delete it at its 10 minutes. */
  deleteLine: (name: string, held = true) => `It goes now${held ? ", not in 10 minutes" : ""}. ${name} stays timed out.`,
  /** A held message the bot couldn't delete at its 10 minutes, as its card's Done line says (`permission`: no Manage Messages). */
  undeleted: (permission: boolean) => `The bot couldn't delete it.${permission ? " It needs Manage Messages in that channel." : ""}`,
  files: (n: number) => n === 1 ? "It had 1 file." : `It had ${n} files.`,
  /** How to report a Protect minors message: `gone`, `held` (the bot deletes it 10 minutes after it was posted), or `up` (it stays). */
  report: (message: "gone" | "held" | "up", id: string) => `If it's real, report their account to Discord: open their profile, press ⋯ and Report. ${{
    gone: `The message is gone, so give Discord their user ID (${id}) and what it said.`,
    held: "The bot deletes it 10 minutes after it was posted, so you can report it until then.", up: "The message is still up, so you can report it.",
  }[message]} How to report: dis.gd/report.`,
  help: (rules: string, settings: string) => `Change the rules with ${rules} and everything else with ${settings}, in Discord.`,
  raidStarted: (ago: string, signs: string) => `Started ${ago}.${signs ? ` ${signs}` : ""}`,
  /** What raid mode did, the card's fragments joined by " · ": a small line of fragments takes no period, unless `stopped` (Camel's app's limit, core's words) follows. */
  raidDone: (done: string, stopped = "") => (stopped ? `${done}. ${stopped}` : done),
  banTitle: (n: number) => `Ban ${plural(n, "account")}?`,
  /** Ban's window says who: up to five names, then how many more ("This bans J0, J1 and 32 more."). */
  raidWho: (names: readonly string[], more: number) => names.length
    ? `This bans ${joinList([...names, ...(more ? [`${more} more`] : [])])}.` : `This bans ${plural(more, "account")}.`,
  /** Ban's answer: the accounts its window counted, queued, and those caught since, left for the next press. */
  raidBanning: (n: number, since: number) => `Banning ${plural(n, "account")}.${since ? ` ${since} more joined since.` : ""}`,
  /** Next strike, when it sets off no step: what it does (true beside a timeout that is on), a cell's fragment, no period. */
  justStrike: "Only a strike",
  warn: (n: number, step: string) => `That will be strike ${n}.${step ? ` It sets off a ${step}.` : ""}`,
  /** Warn's line when the bot's role isn't above them: its step can't happen, and the strike is kept anyway. */
  warnCant: (n: number, step: "timeout" | "kick" | "ban", name: string) =>
    `That will be strike ${n}. The strike is kept, but the bot's role isn't above ${name}, so it can't ${{ timeout: "time them out", kick: "kick them", ban: "ban them" }[step]}.`,
  unstrike: (step: string) => step ? `Their next strike becomes a ${step}.` : "Their next strike sets off nothing.",
  /** Why a member's or a case's button is missing (look 16): what the viewer needs, or what the bot can't do. */
  youNeed: (permissions: string, verbs: string) => `You need ${permissions} to ${verbs}.`,
  /** The same, for a viewer Discord timed out: what they lack comes back when it ends. */
  timedOut: REPLY.youreTimedOut,
  botBelow: (name: string) => `The bot's role isn't above ${name}, so it can only warn them.`,
  /** Why Undo or Accept is missing on a staff timeout still on, when the bot's role isn't above theirs. */
  cantLift: (name: string) => REPLY.cantLift(name),
  toldOn: "The bot tells them by DM, with your reason. Your name isn't in it.",
  toldOff: (settings: string) => `The bot doesn't tell them. Tell them by DM is off in ${settings}.`,
  timedOutFor: (left: string) => `Timed out for ${left}.`,
  bannedFor: (left: string) => `Banned for ${left}.`,
  banned: "Banned.",
  notIn: "Not in the server.",
  caseLine: (n: number) => `Case ${n}`,
  fromCase: (n: string) => `From case ${n}.`,
  upper: (text: string) => text.replace(/^./, first => first.toUpperCase()),
  sentence: (words: string): string => `${PAGE.upper(words)}.`,
  you: "you", bot: "the bot", moderator: "a moderator",
  /** A staff member by their plain name: a page shows no mention, and an @ in plain text reads as one. */
  staffName: (name: string) => name,
  by: (who: string) => `by ${who}`,
  withName: (words: string, who: string) => `${words} ${who}`,
  withLength: (words: string, length: string) => `${words} for ${length}`,
  /** The bot's removal that timed them out too, as its card's title says it. */
  removedTimedOut: "Removed and timed out",
  /** What the bot did with a Check on them flag (History, the record): it flagged it for staff, it punished no one. */
  checkOnWhat: "Flagged to check on them",
  removedByBot: "Removed by the bot", flaggedByBot: "Flagged by the bot",
  /** A held Protect minors message's title while it is up: what is happening now (its report line says when it goes). */
  heldByBot: "Left up for staff to report",
  /** What a held Protect minors case did, while its message is up (History, the record): never "Timed out" alone. */
  heldWhat: (length: string) => `Timed out for ${length}, message left up`,
  staffAction: "A staff action", staffActionBy: "A staff action by",
  what: {
    warn: "Warned", note: "Note", timeout: "Timed out", untimeout: "Timeout lifted", kick: "Kicked", ban: "Banned", unban: "Unbanned",
    purge: "Messages purged", unstrike: "Strike removed", allowappeals: "Appeals allowed again",
    "discord-ban": "Banned in Discord", "discord-kick": "Kicked in Discord",
    "discord-timeout": "Timed out in Discord", "discord-unban": "Unbanned in Discord",
  } as Readonly<Record<string, string>>,
  headline: {
    warn: "Strike from", timeout: "Timed out by", untimeout: "Timeout lifted by", kick: "Kicked by", ban: "Banned by", unban: "Unbanned by",
    note: "Note from", purge: "Messages purged by", unstrike: "Strike removed by", allowappeals: "Appeals allowed again by",
    "discord-ban": "Banned in Discord by", "discord-kick": "Kicked in Discord by",
    "discord-timeout": "Timed out in Discord by", "discord-unban": "Unbanned in Discord by",
  } as Readonly<Record<string, string>>,
  stands: {
    open: "Nobody has looked yet.", still: "It still stands.", marked: "Marked a right call.", banChanged: "A newer case changed this ban.",
    /** A ban's case whose appeal waits, when what it asks has happened another way: someone's unban, or its time's end. */
    unbannedNow: "They're unbanned now.", timeRanOut: "The ban's time ran out.",
    right: (who: string) => `${who} said it was the right call.`,
    joke: (who: string) => `${who} said it was a joke.`,
    fine: (who: string) => `${who} said it was fine.`,
    onit: (who: string) => `${who} is on it.`,
    undone: (who: string) => `Undone by ${who}.`,
    accepted: (who: string) => `${who} accepted their appeal.`,
    kept: (who: string) => `${who} kept the decision after their appeal.`,
  },
  /** Where a case stands while its appeal waits: "Appealed 3 hours ago." */
  appealed: (ago: string) => `Appealed ${ago}.`,
  answered: (accepted: boolean, who: string, note: string) => `${accepted ? "Accepted" : "Kept"} by ${who}.${note ? ` Their note: ${note}` : ""}`,
  undo: {
    message: "the message goes back up",
    strikes: (n: number) => n === 1 ? "the strike comes off" : `the ${n} strikes come off`,
    /** Undo and Accept lift a timeout the bot set only while it is the case's own (cases.ts timeoutStillOn). */
    timeout: "their timeout is lifted, unless it was changed since", ban: "their ban is lifted",
  },
  strikeOff: "The strike comes off.", timeoutLifted: "Their timeout is lifted, unless it was changed since.", banLifted: "Their ban is lifted.",
  /** A staff timeout's Undo and Accept lift it only while it is the case's own. */
  timeoutUnlessChanged: "Their timeout is lifted, unless it was changed since.", timeoutEnded: "Their timeout already ended, so nothing is lifted.",
  unbannedInvite: "They're unbanned. They need an invite to join again.",
  /** Why Undo or Accept is missing on a ban a newer ban or unban replaced (they would be refused). */
  banReplaced: (unban: string) => `The ban was changed since. Unban with ${unban} in Discord, or answer the newer case.`,
  /** The same, and the press's refusal, when an unban replaced it (its time's end, or someone's): the card's words. */
  banEnded: REPLY.banEnded, unbannedSince: REPLY.unbannedSince,
  /** Why Accept is missing on a strike whose step's ban had its own appeal kept (it would be refused). */
  banKept: (unban: string) => `The ban's appeal was kept, so the ban stays. Unban with ${unban} in Discord.`,
  alsoBack: (back: number, others: number) => `This also puts back ${back < others ? `${back} of the other ${others} messages` : others === 1 ? "the other message" : `the other ${others} messages`} removed with it.`,
  alsoUndone: (n: number) => `This also undoes ${n === 1 ? "the other removal" : `the other ${n} removals`} made with it.`,
  /** A scam's cleanup: the member's other messages of its last 10 minutes, which Undo and Accept put back too. */
  sweptBack: (n: number) => `This also puts back ${n === 1 ? "1 more message" : `${n} more messages`} of theirs that the bot deleted with the scam link.`,
  sorry: (name: string) => `${name} gets a DM that says sorry.`,
  /** Undo's answer when more was removed onto the card after its window opened: those are left (undoCase's `left`). */
  leftSince: (n: number) => n === 1 ? "1 more message was removed since. It stays removed." : `${n} more messages were removed since. They stay removed.`,
  heldStays: "The message stays up.",
  learns: "The bot will be a little less strict about this rule.",
  nothingChanges: "Nothing else changes.",
  onlyMessage: "Only the message goes.",
  removeTimeout: (name: string, length: string) => `The message goes, and ${name} is timed out for ${length}.`,
  gentleRemoval: "Only the message goes. The bot gives no strikes in its first days.",
  withStrikes: (k: number, name: string, n: number, then: string) => `With ${k === 1 ? "a strike" : "2 strikes"}, ${name} is at ${plural(n, "strike")}${then}.`,
  thenTimeout: (step: string) => ` and gets a ${step}`,
  thenKick: " and is kicked", thenBan: " and is banned",
  keepLine: (name: string, gone: boolean) => gone ? `${name} sees it when they press Check my appeal.` : `${name} is told by DM when the bot can reach them, and sees it when they press Check my appeal.`,
  accept: {
    ban: "The ban is lifted. They need an invite to join again. You can paste one in the note.",
    kick: "Being kicked can't be taken back, so this only marks it. They can join again with an invite.",
    /** A kick's, while a ban of theirs stands (cases.ts bannedNow), as the member's words say it. */
    kickBanned: "Being kicked can't be taken back, so this only marks it. A ban of theirs stands, so they stay banned.",
    /** A ban's, once they were unbanned since (its time's end, or someone's): it lifts nothing (the card's words). */
    ended: REPLY.closesEnded, unbanned: REPLY.closesUnbanned,
    timeoutToo: "Their timeout is lifted too, unless it was changed since.", takenBack: "What was done is taken back.",
  },
  refusal: {
    staff: "Only staff can do this.",
    permission: (permission: string) => `You need ${permission} in this server to do that.`,
    raidHandled: "That raid is already over.", banning: "They're already being banned.",
    wrongCase: "That doesn't fit this case.", cannotUndo: "This can't be undone.",
    target: "You can't do that to this member.",
    bot: "The bot can't do that. Check its role and permissions in Discord.",
    limit: "Too many removals in a short time. Try again in a few minutes.",
    discord: "Discord said no. Try again in a minute.",
    noDelete: "The bot can't delete messages in that channel. Give it Manage Messages there.",
    banReplaced: "The ban was changed since. Unban them in Discord, or answer the newer case.",
    banKept: "The ban's appeal was kept, so the ban stays. Unban them in Discord.",
    /** Keep it on a ban's appeal after an unban: the card's words. */
    nothingToKeep: REPLY.nothingToKeep,
  },
  reload: "That didn't work. Reload the page and try again.",
  caseGone: "That case is gone.",
  alreadyUndone: "This is already undone.",
  strikeGone: "That strike is gone.",
  strikeDone: "That strike doesn't count any more.",
  writeReason: "Write a reason first.",
  writeNote: "Write the note first.",
  appealGone: "That appeal is gone.",
  appealUndone: "This case was undone, so the appeal has nothing left to answer.",
  inTicket: "This appeal is in a ticket. Answer it there.",
  alreadyStopped: "Their appeals are already stopped.",
  notStopped: "Their appeals aren't stopped.",
  raidOver: "That raid is over.",
  handled: "Someone already handled this.",
  done: "Done.",
  /** After "Done.", each part of it that didn't go. */
  notDone: {
    timeout: "They couldn't be timed out.", kick: "They couldn't be kicked.", ban: "They couldn't be banned.",
    unban: "Their ban couldn't be lifted.", delete: "A message couldn't be deleted.", back: "A message couldn't be put back.",
    lift: "Their timeout couldn't be lifted.",
  },
};
