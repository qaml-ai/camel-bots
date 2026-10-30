// Every text people read: members' notes and DMs, staff's cards and replies, setup and the rules panel. Plain words,
// one idea a sentence. {…} parts are filled in by the functions. Change the words here (in any language).
import { plural, timestamp } from "../core/index.ts";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, WEEK = 7 * DAY;

/** A length in words: "10 minutes", "1 hour", "1 week", "28 days". */
export function lengthWords(ms: number): string {
  if (ms === WEEK) return "1 week";
  for (const [size, unit] of [[DAY, "day"], [HOUR, "hour"], [MINUTE, "minute"]] as const) {
    if (ms >= size && ms % size === 0) return plural(ms / size, unit);
  }
  return ms >= DAY ? plural(Math.round(ms / DAY), "day") : plural(Math.max(1, Math.round(ms / MINUTE)), "minute");
}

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
  everyone: "It uses @everyone or @here.",
  flood: "You sent too many messages too fast.",
  repeats: "You sent the same message again and again.",
  caps: "It's mostly capital letters.",
};
export const reasonFor = (rule: { id: string; kind: string; name: string }, found?: string) =>
  rule.kind === "ai" ? `It breaks the rule **${rule.name}**.` : rule.id === "mentions" && found?.startsWith("@") ? REASONS.everyone! : REASONS[rule.id] ?? `It breaks the rule **${rule.name}**.`;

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
export interface Undone { back: boolean; struck: boolean; lifted: boolean }
/** "Staff put it back, and the strike is gone." from what happened (empty when nothing did); the first part starts the sentence. */
function undoneSentence(what: Undone, back: string, struck: string, lifted: string): string {
  const items = [what.back && back, what.struck && struck, what.lifted && lifted].filter((item): item is string => Boolean(item));
  if (!items.length) return "";
  const text = items.length === 1 ? items[0]! : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
  return `${text[0]!.toUpperCase()}${text.slice(1)}.`;
}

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
  notRemoved: (server: string, ban: boolean) => `Sorry. I told you that you were ${ban ? "banned from" : "removed from"} **${server}**, but it didn't happen. You're still in the server.`,
  strikeRemoved: (server: string, n: number) => `A strike in **${server}** was removed. You have ${n} now.`,
  /** The apology after Undo: only what was true (a strike given, a timeout set by the bot), and whether the message went back. */
  undone: (server: string, what: Undone) => [`Sorry about that. Your message in **${server}** was removed by mistake.`, undoneSentence(what, "Staff put it back", "the strike is gone", "your timeout is lifted"), what.back ? "" : "You can post it again."].filter(Boolean).join(" "),
  supportTitle: (server: string) => `Someone in ${server} wanted to check on you.`,
  support: ["If you're going through something hard, you don't have to handle it alone.", "You can talk to someone for free, any time. findahelpline.com lists a helpline in your country.", "If you might be in danger right now, call your local emergency number."],
};

// ── Appeals ──

export const APPEAL = {
  button: "Appeal", check: "Check my appeal",
  sent: (server: string) => `Your appeal is with the staff of **${server}**. You'll hear back here.`,
  sentGone: (server: string) => `Your appeal is with the staff of **${server}**. You'll see the answer when you press **Check my appeal** on this message.`,
  sentLine: (at: number) => `Appeal sent ${timestamp(at)}. You'll see the answer when you press Check my appeal on this message.`,
  ticket: (server: string, channel: string) => `Your appeal is with the staff of ${server}. They opened a ticket for it: ${channel}.`,
  waiting: "Staff haven't answered yet. Check again later.",
  already: "You already appealed this.",
  off: (server: string) => `Appeals are off in ${server}.`,
  noBans: (server: string) => `${server} doesn't take appeals for bans.`,
  tooOld: "This was over 30 days ago, so it can't be appealed.",
  undone: "This was already undone.",
  blocked: (server: string) => `${server} isn't taking appeals from you.`,
  accepted: (server: string) => `**Good news.** The staff of **${server}** accepted your appeal.`,
  acceptedWhat: { strike: "The strike is gone.", removal: "Your message shouldn't have been removed.", timeout: "Your timeout is lifted.", ban: "You're unbanned. You can join again with an invite.", kick: "You can join again with an invite." },
  kept: (server: string) => `The staff of **${server}** looked at your appeal and kept their decision.`,
  toldDm: "Told them by DM.", toldCheck: "They'll see it when they press Check my appeal.", toldNot: "Couldn't tell them. Their DMs are closed.",
};

// ── Staff: cards ──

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
  whyUnsure: (sure: number, line: number) => `The AI was ${sure}% sure. It acts from ${line}%.`,
  whyScam: (site: string, brand?: string) => (brand ? `Found ${site}, which looks like ${brand} but isn't.` : `Found ${site} with a free-gift line.`),
  /** Why a built-in check caught it, from what it found: a word, a count, a site. */
  whyCode: (id: string, rule: string, found: string) => {
    const reasons: Record<string, string> = {
      words: `It has the word '${found}'.`, files: `It has the file ${found}.`, invites: `It has an invite to ${found}.`, links: `It has a link to ${found}.`,
      newlinks: `It has a link to ${found}, from an account made less than 3 days ago, in one of its first messages here.`,
      mentions: /^@/.test(found) ? `It uses ${found}.` : `It mentions ${found} people.`,
      flood: `They sent ${found} messages in 8 seconds.`, repeats: `They sent the same message ${found} times in 60 seconds.`, caps: `${found} of its letters are capitals.`,
    };
    return found && reasons[id] ? reasons[id]! : `${rule} caught it.`;
  },
  footer: (n: number, user: string) => `Case ${n} · User ID ${user} · Only staff can press these`,
  unsureDone: (response: string) => `Nothing yet. The message is still up. Remove it ${response}, as the rule says.`,
  safety: (mention: string) => `${mention} may be thinking about hurting themselves. The message is still up, and they weren't told or punished. Someone they trust could reach out in a DM. If they may be in danger right now, their local emergency number is the fastest help.`,
  urgentText: (mention: string, id: string, deleted: boolean) => `${deleted ? "Removed a message and timed out" : "Timed out"} ${mention} for 1 day. Please look at this now. If it's real, report their account to Discord: open their profile, press ⋯ and Report. ${deleted ? `The message is gone, so give Discord their user ID (${id}) and what it said.` : "The message stays up for 10 minutes so you can report it, then the bot deletes it."} How to report: dis.gd/report.`,
  pingLine: (mentions: string) => `${mentions}, this needs someone now.`,
  staffTitle: (what: string, by: string) => `${what} · by ${by}`,
  handled: { undone: "Undone ·", right: "Right call ·", dismissed: "Dismissed ·", removed: "Removed ·", deleted: "Deleted ·", onIt: "On it ·", accepted: "Accepted ·", kept: "Kept ·" },
  undoneBy: (who: string, at: number, what: Undone, learns: boolean) => {
    const items = [what.back && "The message is back", what.struck && "the strike is gone", what.lifted && "their timeout is lifted"].filter((item): item is string => Boolean(item));
    const list = items.join(", ");
    const less = "the bot will be a little less strict about this rule";
    return `Undone by ${who} ${timestamp(at)}.${list ? ` ${list}${learns ? `, and ${less}.` : "."}` : learns ? ` The${less.slice(3)}.` : ""}`;
  },
  handledBy: (who: string, at: number) => `By ${who} ${timestamp(at)}.`,
  already: (who: string) => `Already handled by ${who}.`,
  alreadySent: (who: string) => `Already sent by ${who}.`,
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
  aiPaused: (until: number) => `The AI check is paused until ${timestamp(until, "t")} (midnight UTC). This bot used today's AI budget. The built-in checks still run. They catch scam links, invites, blocked words, mass mentions, flooding and repeats.`,
  noDm: "Their DMs are closed, so they weren't told by DM.",
};

/** What a response does, as staff read it ("Delete it and give a strike"). */
export const RESPONSES: Readonly<Record<string, string>> = {
  watch: "Leave it and ask staff", delete: "Delete it", strike: "Delete it and give a strike", strike2: "Delete it and give 2 strikes", timeout: "Delete it and time them out",
};
/** What the rules that always do the same say on their page, in place of the choice of what happens. */
export const RULE_FIXED = {
  minors: "This rule always does the same. It removes the message, times them out for 1 day and alerts staff.",
  minorsHeld: "This rule always does the same. It times them out for 1 day and alerts staff. The message stays up for 10 minutes so staff can report it, then it's deleted.",
  selfharm: "This rule never removes a message or punishes anyone. It alerts staff, and the message stays up.",
  testMinors: "This would be removed, they'd be timed out for 1 day and staff would be alerted.",
  testMinorsHeld: "This would stay up for 10 minutes. They'd be timed out for 1 day and staff would be alerted.",
  testSelfharm: "This would stay up, and staff would be alerted.",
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
  step: (n: number, what: string) => `At ${n} strikes, ${what}.`,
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
};

// ── Staff: commands ──

export const REPLY = {
  warned: (mention: string, n: number) => `Gave ${mention} a strike. They have ${n} now.`,
  stepRan: (n: number, length: string) => `That's ${n} strikes, so they're timed out for ${length}.`,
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
  botRefused: (verb: string, name: string, permission: string) => `Discord won't let the bot ${verb} ${name}. Its role must be above theirs (Server Settings > Roles), and it needs ${permission}.`,
  noted: "Note added.",
  serverOnly: "Moderation is per server. Use this in one.",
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
  notRaid: (by: string) => `${by} said it's not a raid. The holds and timeouts are lifted.`,
  doneField: "Done so far",
  done: (deleted: number, timedOut: number, held: number, banned: number, ban: number) =>
    [`${plural(deleted, "message")} deleted`, `${plural(timedOut, "account")} timed out for 1 day`, `${plural(held, "new account")} held until it ends`, ...(ban ? [`Banned ${banned} of ${ban}`] : [])].join(" · "),
  elseField: "What else to do",
  pause: "Pause invites in Discord too. It's in Server Settings > Safety Setup.",
  lockByHand: "To stop everyone posting for a while, lock channels by hand.",
  banLeft: "Banning them also removes their messages.",
  end: "End raid mode", notARaid: "It's not a raid",
  ban: (n: number) => `Ban the ${plural(n, "spam account")}`,
  banConfirm: (n: number) => `Ban ${plural(n, "account")} and delete their messages from the last day?`,
  banThem: "Ban them", cancel: "Cancel",
  alreadyBanning: "They're already being banned. The raid card counts them as they go.",
  /** Timeouts queued behind camel's rate (30 moderation actions a minute), and where the owner raises it. */
  waiting: (n: number) => `${plural(n, "timeout")} ${n === 1 ? "is" : "are"} waiting for camel's rate (30 moderation actions a minute).`,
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
  text: (setup: string) => [
    "The bot posts a card here each time it removes something or isn't sure, with buttons to undo it or act. This channel is private to staff.",
    `Until staff roles are set, the owner alone can press the buttons. Use ${setup}, which takes two minutes.`,
    "To spot raids and show the conversation around a message, the bot keeps messages' text for 24 hours, then deletes it.",
  ],
  topic: "Moderation cards from this bot. Only staff can see this channel.",
  staffCantSee: (channel: string, roles: string) => `${roles} can't see ${channel} yet. The bot can't change that. Open the channel's settings, then Permissions, add ${roles} and turn on View Channel.`,
  noChannel: (setup: string) => `The bot has no Mod alerts channel, and it couldn't make #mod-alerts. It needs Manage Channels. Or pick a channel in ${setup}.`,
  noPlace: (server: string, setup: string) => `I removed a message in **${server}**, but I have no place to tell staff. Run ${setup} there to pick a channel. I couldn't make a #mod-alerts channel. The bot needs Manage Channels.`,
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
