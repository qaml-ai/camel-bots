// The moderation module's own sentences, as templates/lib/moderation/copy.ts has them, for the mock's template page
// (pages-template.ts): the web can't import the module, so they are copied here. Each one is held to copy.ts by
// tests/templates-moderation-page-mock.test.ts: a text here is copy.ts's at the same name, and a function says what
// copy.ts's says for the test's samples. Copy again when copy.ts changes. No imports, so that test loads this file.

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, WEEK = 7 * DAY;

/** templates/lib/core/text.ts's plural, for whole numbers: "1 case", "1,240 cases". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} ${count === 1 ? one : many}`;
}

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

/** How long ago, in words: "2 years ago", "3 weeks ago", "just now". */
export function agoWords(ms: number): string {
  const units: Array<[number, string]> = [[365 * DAY, "year"], [30 * DAY, "month"], [WEEK, "week"], [DAY, "day"], [HOUR, "hour"], [MINUTE, "minute"]];
  for (const [size, unit] of units) if (ms >= size) return `${plural(Math.floor(ms / size), unit)} ago`;
  return "just now";
}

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

/** templates/lib/core/text.ts's joinList: "a, b and c". Not exported: copy.ts has no joinList of its own. */
function joinList(items: readonly string[], last = "and"): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} ${last} ${items[items.length - 1]}`;
}

/** Where an AI rule acts on its own, in plain words (cards before version 20 said "It acts from 90%."). */
export const actsFrom = (line: number) => `It removes a message on its own when it's ${line}% sure.`;

/** CARD's lines that the page's answers use. */
export const CARD = {
  textGone: "The text is no longer kept.",
  flagged: (n: number, undone: number) => `${n === 1 ? "Once" : `${n} times`} in 30 days${undone ? `, ${undone} undone` : ""}`,
  whyAi: (sure: number, before: number) => `The AI was ${sure}% sure${before ? `, after reading the ${before === 1 ? "message" : `${before} messages`} before it` : ""}.`,
  whyUnsure: (sure: number, line: number) => `The AI was ${sure}% sure. ${actsFrom(line)}`,
  whyScam: (site: string, brand?: string) => (brand ? `Found ${site}, which looks like ${brand} but isn't.` : `Found ${site} with a free-gift line.`),
};

/** DONE's lines: what a removal did. */
export const DONE = {
  deleted: "Deleted.", strike: (n: number) => `Gave strike ${n}.`, strikes: (from: number, to: number) => `Gave strikes ${from} and ${to}.`,
  timedOut: (length: string) => `Timed them out for ${length}.`,
  told: (channel: boolean, dm: boolean) => (channel && dm ? "Told them in the channel and by DM." : channel ? "Told them in the channel." : dm ? "Told them by DM." : ""),
  step: (n: number, what: string) => `At ${plural(n, "strike")}, ${what}.`,
  noTimeout: "Couldn't time them out. The bot's role is below theirs.",
  minorsHeld: "The message stays up for 10 minutes so staff can report it.",
};

/** REPLY's lines: a staff action's answer. */
export const REPLY = {
  botRefused: (verb: string, name: string, permission: string) => `Discord won't let the bot ${verb} ${name}. Its role must be above theirs (Server Settings > Roles), and it needs ${permission}.`,
  notIn: (name: string) => `${name} isn't in this server.`,
  noted: "Note added.",
  ownCase: "You can't answer your own case.",
  /** Undo or Accept on a ban an unban replaced: its time's end, or someone's unban. There's no ban, so nothing to unban (PAGE's words too). */
  banEnded: "The ban already ended, so there's no ban to lift.",
  unbannedSince: "They were unbanned since, so there's no ban to lift.",
  /** Keep it on a ban's appeal after an unban (its time's end, or someone's): there's no ban left to keep (PAGE's words too). */
  nothingToKeep: "They're unbanned now, so there's nothing to keep.",
  /** Accept on that appeal: nothing to lift, so it only closes the appeal (PAGE's words too, and Accept's answer). */
  closesEnded: "The ban already ended, so this closes the appeal.",
  closesUnbanned: "They were unbanned since, so this closes the appeal.",
  timeoutChanged: "Their timeout changed since, so it stays.", timeoutOver: "Their timeout had already ended.",
  /** A lift Discord refused: what stays, then why (never in the words "time out", which name a timeout that wasn't set). */
  timeoutStays: (why: string) => `Their timeout couldn't be lifted.${why ? ` ${why}` : ""}`,
  botBelow: "The bot's role must be above theirs (Server Settings > Roles), and it needs Timeout Members.",
  /** Undo or Accept of a staff timeout the bot's role isn't above (Discord refuses the lift as it refuses setting one). */
  cantLift: (name: string) => `The bot's role isn't above ${name}, so it can't lift their timeout.`,
  /** A moderator Discord timed out: Discord leaves them only reading until it ends, whatever their roles. */
  youreTimedOut: "You're timed out in this server, so you can't do that until it ends.",
};

/** APPEAL's lines: how an answered appeal reaches them. */
export const APPEAL = { toldDm: "Told them by DM.", toldCheck: "They'll see it when they press Check my appeal." };

/** RAID_TEXT's lines: the raid block. */
export const RAID_TEXT = {
  signs: { joins: (n: number, usual: number) => `${n} new accounts joined in a minute (usually ${usual}).` },
  ended: (by: string) => `Ended by ${by}.`,
  notRaid: (by: string) => `${by} said it's not a raid. The raid's holds and timeouts are lifted.`,
  done: (deleted: number, timedOut: number, held: number, banned: number, ban: number) =>
    [`${plural(deleted, "message")} deleted`, `${plural(timedOut, "account")} timed out for 1 day`, `${plural(held, "new account")} held until it ends`, ...(ban ? [`Banned ${banned} of ${ban}`] : [])].join(" · "),
};

// ── The dashboard: copy.ts's PAGE, whole ──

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
  /** What raid mode did, the card's fragments joined by " · ": a small line of fragments takes no period. */
  raidDone: (done: string) => done,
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
