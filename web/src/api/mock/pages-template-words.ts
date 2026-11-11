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

/** CARD's lines that the page's answers use. */
export const CARD = {
  textGone: "The text is no longer kept.",
  whyAi: (sure: number, before: number) => `The AI was ${sure}% sure${before ? `, after reading the ${before === 1 ? "message" : `${before} messages`} before it` : ""}.`,
  whyUnsure: (sure: number, line: number) => `The AI was ${sure}% sure. It acts from ${line}%.`,
  whyScam: (site: string, brand?: string) => (brand ? `Found ${site}, which looks like ${brand} but isn't.` : `Found ${site} with a free-gift line.`),
};

/** DONE's lines: what a removal did. */
export const DONE = {
  deleted: "Deleted.", strike: (n: number) => `Gave strike ${n}.`, strikes: (from: number, to: number) => `Gave strikes ${from} and ${to}.`,
  timedOut: (length: string) => `Timed them out for ${length}.`,
  told: (channel: boolean, dm: boolean) => (channel && dm ? "Told them in the channel and by DM." : channel ? "Told them in the channel." : dm ? "Told them by DM." : ""),
  minorsHeld: "The message stays up for 10 minutes so staff can report it.",
};

/** REPLY's lines: a staff action's answer. */
export const REPLY = {
  botRefused: (verb: string, name: string, permission: string) => `Discord won't let the bot ${verb} ${name}. Its role must be above theirs (Server Settings > Roles), and it needs ${permission}.`,
  noted: "Note added.",
  timeoutChanged: "Their timeout changed since, so it stays.", timeoutOver: "Their timeout had already ended.",
};

/** APPEAL's lines: how an answered appeal reaches them. */
export const APPEAL = { toldDm: "Told them by DM.", toldCheck: "They'll see it when they press Check my appeal." };

/** RAID_TEXT's lines: the raid block. */
export const RAID_TEXT = {
  signs: { joins: (n: number, usual: number) => `${n} new accounts joined in a minute (usually ${usual}).` },
  ended: (by: string) => `Ended by ${by}.`,
  notRaid: (by: string) => `${by} said it's not a raid. The holds and timeouts are lifted.`,
  done: (deleted: number, timedOut: number, held: number, banned: number, ban: number) =>
    [`${plural(deleted, "message")} deleted`, `${plural(timedOut, "account")} timed out for 1 day`, `${plural(held, "new account")} held until it ends`, ...(ban ? [`Banned ${banned} of ${ban}`] : [])].join(" · "),
};

// ── The dashboard: copy.ts's PAGE, whole ──

export const PAGE = {
  tag: { removed: "Removed", unsure: "Unsure", urgent: "Urgent", checkOn: "Check on them", undone: "Undone", appealed: "Appealed", accepted: "Accepted", kept: "Kept" },
  textGone: CARD.textGone,
  ai: (sure: number) => `The AI was ${sure}% sure it breaks this rule.`,
  times: (name: string, n: number) => `${name} was flagged ${n} times in 30 days.`,
  safety: "The message is still up. They weren't told or punished.",
  held: DONE.minorsHeld,
  heldGone: "The bot deleted it after 10 minutes.",
  sameText: (n: number) => `${n} people sent this same message.`,
  merged: (n: number, name: string, rules: string) => `Removed with ${plural(n, "more message")} from ${name}, for ${rules}.`,
  timedOutToo: "The bot timed them out too.",
  deleteLine: (name: string) => `It goes now, not in 10 minutes. ${name} stays timed out.`,
  files: (n: number) => n === 1 ? "It had 1 file." : `It had ${n} files.`,
  report: (deleted: boolean, id: string) => `If it's real, report their account to Discord: open their profile, press ⋯ and Report. ${deleted ? `The message is gone, so give Discord their user ID (${id}) and what it said.` : "The message stays up for 10 minutes so you can report it."} How to report: dis.gd/report.`,
  help: (rules: string, settings: string) => `Change the rules with ${rules} and everything else with ${settings}, in Discord.`,
  raidStarted: (ago: string, signs: string) => `Started ${ago}.${signs ? ` ${signs}` : ""}`,
  raidDone: (done: string) => `${done}.`,
  banTitle: (n: number) => `Ban ${plural(n, "account")}?`,
  /** Ban's answer: the accounts its window counted, queued, and those caught since, left for the next press. */
  raidBanning: (n: number, since: number) => `Banning ${plural(n, "account")}.${since ? ` ${since} more joined since.` : ""}`,
  justStrike: "Just a strike",
  warn: (n: number, step: string) => `That will be strike ${n}.${step ? ` It sets off a ${step}.` : ""}`,
  unstrike: (step: string) => step ? `Their next strike becomes a ${step}.` : "Their next strike sets off nothing.",
  toldOn: "The bot tells them by DM, with your reason. Your name isn't in it.",
  toldOff: (settings: string) => `The bot doesn't tell them. Tell them by DM is off in ${settings}.`,
  timedOutFor: (left: string) => `Timed out for ${left}.`,
  bannedFor: (left: string) => `Banned for ${left}.`,
  banned: "Banned.",
  notIn: "Not in the server.",
  caseLine: (n: number) => `Case ${n}`,
  fromCase: (n: string) => `From case ${n}.`,
  short: { ban: "Banned", kick: "Kicked", timeout: "Timed out", warn: "Warned" } as Readonly<Record<string, string>>,
  upper: (text: string) => text.replace(/^./, first => first.toUpperCase()),
  sentence: (words: string): string => `${PAGE.upper(words)}.`,
  bot: "the bot", moderator: "a moderator",
  staffName: (name: string) => `@${name}`,
  by: (who: string) => `by ${who}`,
  withName: (words: string, who: string) => `${words} ${who}`,
  withLength: (words: string, length: string) => `${words} for ${length}`,
  removedFor: (rule: string) => `Removed for ${rule}`,
  unsureAbout: (rule: string) => `Unsure about ${rule}`,
  flaggedFor: (rule: string) => `Flagged for ${rule}`,
  noteFrom: (who: string) => `Note from ${who}`,
  removedByBot: "Removed by the bot", flaggedByBot: "Flagged by the bot",
  staffAction: "A staff action", staffActionBy: "A staff action by",
  what: {
    warn: "Warned", timeout: "Timed out", untimeout: "Timeout lifted", kick: "Kicked", ban: "Banned", unban: "Unbanned",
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
    open: "Nobody has looked yet.", still: "It still stands.", marked: "Marked a right call.",
    right: (who: string) => `${who} said it was the right call.`,
    joke: (who: string) => `${who} said it was a joke.`,
    fine: (who: string) => `${who} said it was fine.`,
    onit: (who: string) => `${who} is on it.`,
    undone: (who: string) => `Undone by ${who}.`,
    accepted: (who: string) => `${who} accepted their appeal.`,
    kept: (who: string) => `${who} kept the decision after their appeal.`,
  },
  answered: (accepted: boolean, who: string, note: string) => `${accepted ? "Accepted" : "Kept"} by ${who}.${note ? ` Their note: ${note}` : ""}`,
  undo: {
    message: "the message goes back up",
    strikes: (n: number) => n === 1 ? "the strike comes off" : `the ${n} strikes come off`,
    timeout: "their timeout is lifted", ban: "their ban is lifted",
  },
  strikeOff: "The strike comes off.", timeoutLifted: "Their timeout is lifted.", banLifted: "Their ban is lifted.",
  /** A staff timeout's Undo and Accept lift it only while it is the case's own. */
  timeoutUnlessChanged: "Their timeout is lifted, unless it was changed since.", timeoutEnded: "Their timeout already ended, so nothing is lifted.",
  unbannedInvite: "They're unbanned. They need an invite to join again.",
  alsoBack: (back: number, others: number) => `This also puts back ${back < others ? `${back} of the other ${others} messages` : others === 1 ? "the other message" : `the other ${others} messages`} removed with it.`,
  alsoUndone: (n: number) => `This also undoes ${n === 1 ? "the other removal" : `the other ${n} removals`} made with it.`,
  sorry: (name: string) => `${name} gets a DM that says sorry.`,
  learns: "The bot will be a little less strict about this rule.",
  nothingChanges: "Nothing else changes.",
  onlyMessage: "Only the message goes.",
  removeTimeout: (name: string, length: string) => `The message goes, and ${name} is timed out for ${length}.`,
  gentleRemoval: "Only the message goes. The bot gives no strikes in its first days.",
  withStrikes: (k: number, name: string, n: number, then: string) => `With ${k === 1 ? "a strike" : "2 strikes"}, ${name} is at ${plural(n, "strike")}${then}.`,
  thenTimeout: (step: string) => ` and gets a ${step}`,
  thenKick: " and is kicked", thenBan: " and is banned",
  keepLine: (name: string, gone: boolean) => gone ? `${name} sees it when they press Check my appeal.` : `${name} is told by DM.`,
  accept: {
    ban: "The ban is lifted. They need an invite to join again. You can paste one in the note.",
    kick: "Being kicked can't be taken back, so this only marks it. They can join again with an invite.",
    timeoutToo: "Their timeout is lifted too.", takenBack: "What was done is taken back.",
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
  },
  reload: "That didn't work. Reload the page and try again.",
  caseGone: "That case is gone.",
  alreadyUndone: "This is already undone.",
  strikeGone: "That strike is gone.",
  strikeDone: "That strike doesn't count any more.",
  writeReason: "Write a reason first.",
  writeNote: "Write the note first.",
  appealGone: "That appeal is gone.",
  inTicket: "This appeal is in a ticket. Answer it there.",
  alreadyStopped: "Their appeals are already stopped.",
  notStopped: "Their appeals aren't stopped.",
  raidOver: "That raid is over.",
  handled: "Someone already handled this.",
  done: "Done.",
};
