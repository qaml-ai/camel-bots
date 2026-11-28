// Every sentence applications says, in one place: change the words here (or translate them). The presets' questions
// are in positions.ts, and the panel's title and text are settings. Functions take what they fill in: names come
// escaped, mentions as mentions, times as Discord timestamps (each reader sees their own time zone).
import { joinList, plural, timestamp } from "../core/index.ts";

/** "<t:…:R>": "in 3 days", "2 hours ago". */
export const when = (at: number) => timestamp(at, "R");
/** A date. */
export const day = (at: number) => timestamp(at, "d");

const UNITS: ReadonlyArray<readonly [string, number]> = [["year", 365 * 86_400_000], ["month", 30 * 86_400_000], ["day", 86_400_000], ["hour", 3_600_000], ["minute", 60_000]];
/** A length of time in words: "3 days", "1 year", "less than a minute". */
export function inWords(ms: number): string {
  for (const [unit, size] of UNITS) if (ms >= size) return plural(Math.floor(ms / size), unit);
  return "less than a minute";
}

/**
 * "old application #19", "3 old applications (#12, #15 and #20)"; jobs queued before version 33 may carry no number:
 * "… and some older ones".
 */
function oldApplications(numbers: number[], unnumbered: boolean, total: number): string {
  if (!numbers.length) return "some old applications";
  const shown = numbers.slice(0, 3).map(n => `#${n}`);
  if (total > 3) shown.push(`${total - 3} more`);
  const records = total === 1 ? `old application ${shown[0]}` : `${plural(total, "old application")} (${joinList(shown)})`;
  return unnumbered ? `${records} and some older ones` : records;
}
/** What is left of them in Discord: one application's thread or card, or several. */
const leftovers = (numbers: number[], unnumbered: boolean, total: number) =>
  `${total === 1 && !unnumbered ? "the thread or review card" : "the threads or review cards"} of ${oldApplications(numbers, unnumbered, total)}`;

export const COPY = {
  // The panel (panel.ts).
  panelPosition: (title: string, description: string, count: number) => `**${title}**${description ? `\n${description}` : ""}\n-# ${plural(count, "question")}`,
  apply: "Apply",
  closed: "Closed",
  pickPosition: "Pick a position to apply",
  closedNow: (names: string[]) => `Closed now. ${joinList(names)}.`,
  noneOpen: "No positions are open right now. Check back later.",
  oneAtATime: "You can apply for one position at a time.",

  // Setting up (`apply post-panel`, panel.ts).
  panelUp: "The panel is up",
  reviewMade: (channel: string) => `New applications go to ${channel}. I made it just now, and only the staff can see it. I'll ping you for each one.`,
  reviewSet: (channel: string) => `New applications go to ${channel}. I'll ping you for each one.`,
  reviewNotMade: (reason: string) => `I couldn't make a review channel. Discord said ${reason}. Pick one below.`,
  reviewNone: "Pick a review channel below. New applications wait for one.",
  needsRole: (name: string, count: number) => `**${name}** is open with ${plural(count, "question")}. Accepted members get no role yet, so pick one below.`,
  gives: (name: string, roles: string) => `**${name}** is open. Accepted members get ${roles}.`,
  roleThatGives: (name: string) => `Role that ${name} gives`,
  onlyYou: (owner: boolean) => `${owner ? "Only you can review for now." : "Only you and the owner can review for now."} Pick the roles that review applications.`,
  whoReviews: "Who reviews applications",
  reviewElsewhere: "Review in another channel instead",
  changePositions: "Change positions and questions",
  othersPing: "Other staff can press Ping me for new ones on any application to hear about the next.",
  noThreadSend: "Members can't send messages in threads in this channel, so they couldn't answer. Allow Send Messages in Threads for @everyone here, or post the panel in another channel.",
  panelNotPosted: (why: string) => `I couldn't post the panel here. ${why}`,
  setupSaved: "Saved. I couldn't show the setup card again just now, but nothing needs doing twice.",
  /** The review channel the bot made, when Discord refused to change who sees it (/settings shows it). */
  reviewAccess: (channel: string, notIn: string, stillIn: string) => `I couldn't change who can see ${channel}.${notIn ? ` ${notIn} can't see new applications there.` : ""}${stillIn
    ? ` ${stillIn} can still read new applications there, though they don't review any more.` : ""} Give my role Manage Roles and Manage Channels there, or change it by hand.`,

  // Applying (eligibility.ts, apply.ts).
  notOffered: "That position isn't offered any more.",
  closedFor: (name: string) => `${name} applications are closed right now.`,
  blocked: "You can't apply here right now. Ask the staff if you think that's a mistake.",
  hasRole: (role: string) => `You have ${role} already, so there's nothing to apply for.`,
  needRoles: (name: string, roles: string) => `To apply for ${name} you need one of these roles. ${roles}.`,
  accountNew: (name: string, at: number) => `Your Discord account is too new to apply for ${name}. You can apply ${when(at)}.`,
  joinedRecently: (name: string, at: number) => `You joined the server too recently to apply for ${name}. You can apply ${when(at)}.`,
  draftOpen: (thread: string) => `You have an application open already. Finish or cancel it in ${thread} first.`,
  withStaff: (name: string) => `Your ${name} application is with the staff. You can apply again once they've decided.`,
  withStaffSame: (name: string) => `Your ${name} application is with the staff already.`,
  waitAfterNo: (name: string, at: number) => `You can apply for ${name} again ${when(at)}.`,
  closedForYou: (name: string) => `The staff have closed ${name} applications for you.`,
  restartWait: (at: number) => `You can start again ${when(at)}.`,
  busy: "Lots of people are applying right now. Try again in a few minutes.",
  raid: "Applications are paused for a bit. Try again later.",
  cooldown: (seconds: number) => `One moment. Try again in ${plural(seconds, "second")}.`,
  threadRefused: (reason: string) => `I couldn't open your application. Discord said ${reason}. Please tell the staff.`,
  threadProblem: (channel: string, reason: string) => `I couldn't open an application thread in ${channel}. Discord said ${reason}. The bot needs Create Private Threads there.`,
  ready: (thread: string) => `Your application is ready in ${thread}. Answer the questions there.`,
  goToIt: "Go to it",

  // The thread (thread.ts).
  introTitle: (title: string) => `${title} application`,
  introHi: (user: string) => `Hi ${user}! Only you and the staff can see this thread.`,
  introHow: (count: number, time: string) => `I'll ask ${plural(count, "question")}, one at a time. Answer each one with one message. Your answers save as you go, so you can stop and come back within ${time}.`,
  introChange: "To change an answer, reply to its question or edit your message. On a computer, Shift+Enter starts a new line.",
  introAi: "The staff may use an AI helper to read your answers. People make the decision.",
  cancelApplication: "Cancel application",
  questionOf: (i: number, count: number) => `Question ${i} of ${count}`,
  changingAnswer: "Changing your answer",
  hintLong: "Send your answer as one message.",
  hintShort: "A short answer, 200 characters at most.",
  hintFile: "Send a picture or file (up to 10 in one message).",
  pickOne: "Pick one",
  pickAny: "Pick any",
  yes: "Yes",
  no: "No",
  skip: "Skip",
  tooLong: "That's a bit long for this one. Please keep it under 200 characters.",
  needsText: "This one needs a written answer.",
  needsFile: (optional: boolean) => `This one needs a picture or file.${optional ? " Press Skip if you'd rather not." : ""}`,
  pickAbove: "Please pick one of the choices above.",
  held: (i: number) => `I didn't save that as your answer to question ${i}. Answer it above when you're ready.`,
  saveHeld: "Save it as my answer",
  notHeld: "That message isn't held any more, so send it again to save it.",
  atCheck: "Press Send application above, or reply to a question to change its answer.",
  changed: (i: number) => `Changed your answer to question ${i}.`,
  alreadySent: "Your application is sent, so its answers can't change now.",
  notYours: (name: string) => `These buttons are for ${name}.`,
  checkTitle: "Check your answers",
  skipped: "Skipped",
  files: (count: number) => `📎 ${plural(count, "file")}`,
  shortened: "Long answers are shortened here. The staff get them in full.",
  pressSend: "Press Send when you're happy. You can't change answers after that.",
  sendApplication: "Send application",
  cancel: "Cancel",
  changeAnswer: "Change an answer",
  sentAt: (at: number) => `Sent ${when(at)}.`,
  sent: "✅ Sent! The staff will read it soon, and you'll hear back in this thread.",
  withdraw: "Withdraw",
  waiting: "Thanks. The staff will answer here once they've read your application. Until then, they may not see messages here.",
  nudge: (user: string, name: string, at: number) => `${user}, your ${name} application isn't finished. Answer the question above to keep going. If you don't, it's deleted ${when(at)}.`,
  expired: "This application ran out of time, so your answers are deleted. Press Apply on the panel to start again.",
  cancelAsk: "Cancel this application? Your answers and this thread will be deleted.",
  yesCancel: "Yes, cancel",
  keepGoing: "Keep going",
  keptGoing: "Nothing changed. Your application is still open.",
  cancelled: "Cancelled. This thread is deleted in a minute. You can apply again in 10 minutes.",
  withdrawAsk: "Withdraw your application? The staff won't see it any more, and your answers and this thread will be deleted.",
  keep: "Keep it",
  keptIt: "Nothing changed. The staff still have your application.",
  withdrawn: "Withdrawn. This thread is deleted in a minute.",
  gone: "This application isn't kept any more.",

  // The result in the thread (decide.ts).
  accepted: (user: string, name: string) => `🎉 ${user}, you've been accepted as **${name}**!`,
  youHave: (roles: string) => `You now have ${roles}.`,
  denied: (user: string, name: string) => `${user}, thanks for applying for **${name}**. The staff decided not to go ahead this time.`,
  againOn: (at: number) => `You can apply again ${day(at)}.`,
  againNow: "You can apply again whenever you like.",
  againNever: (name: string) => `You can't apply for ${name} again.`,
  interview: (user: string, reviewer: string) => `${user}, the staff would like to talk with you before deciding. ${reviewer} is here now, so reply in this thread.`,
  reopened: (user: string) => `${user}, the staff are looking at your application again.`,

  // The review card (views.ts).
  statusNames: { waiting: "Waiting", interview: "Interview", accepted: "Accepted", denied: "Denied", withdrawn: "Withdrawn" } as Record<string, string>,
  facts: (user: string, age: string, joined: string | null, earlier: string) => `${user} · account ${age} old${joined ? ` · joined the server ${joined} ago` : ""} · ${earlier}`,
  firstApplication: "first application",
  appliedBefore: (count: number, outcome: string, at: number) => `applied ${plural(count, "time")} before, last ${outcome} ${day(at)}`,
  finishedIn: (time: string) => `Finished in ${time}.`,
  newHere: "In the server for less than a day.",
  aiNotes: (fit: number, toCheck: number) => `**AI notes** · fits what you look for ${fit} of 5${toCheck ? ` · ${plural(toCheck, "thing")} to check` : ""}`,
  aiOnly: (toCheck: number) => `**AI notes**${toCheck ? ` · ${plural(toCheck, "thing")} to check` : ""}`,
  aiCaveat: "AI notes help you read faster. They can be wrong, and they never decide.",
  aiReading: "**AI notes** · reading…",
  aiMissing: (why: "budget" | "time") => `**AI notes** aren't here. ${why === "budget" ? "The bot's AI budget for today is used up." : "The AI didn't answer in time."}`,
  fits: ["doesn't answer it", "weak", "fair", "strong"],
  flagNames: { short: "very short", lowEffort: "low effort", notOwnWords: "may not be their own words", concern: "worth a closer look", steers: "tries to steer the AI notes" } as Record<string, string>,
  sameAs: (name: string, at: number) => `same as ${name}'s answer (${day(at)})`,
  cutToFit: "Answers are cut to fit. Full answers has all of them.",
  votes: (up: number, upNames: string, down: number, downNames: string) => `**Votes** 👍 ${up}${up ? ` (${upNames})` : ""} · 👎 ${down}${down ? ` (${downNames})` : ""}`,
  noVotes: "**Votes** No votes yet.",
  notes: (lines: string[], more: number) => `**Notes** ${lines.join("\n")}${more ? `\n+${more} more` : ""}`,
  noNotes: "**Notes** No notes yet.",
  decidedBy: (status: string, reviewer: string, at: number) => `${status} by ${reviewer} ${when(at)}.`,
  reopenedBy: (reviewer: string, at: number) => `Reopened by ${reviewer} ${when(at)}.`,
  withdrawnBy: (user: string, at: number) => `Withdrawn by ${user} ${when(at)}.`,
  gave: (roles: string) => `Gave ${roles}.`,
  tookAway: (roles: string) => `Took away ${roles}.`,
  noRoleSet: (name: string) => `No role is set for ${name}, so I gave none.`,
  leftServer: (user: string) => `${user} has left the server, so I gave no role.`,
  roleFailed: (role: string) => `⚠️ I couldn't give ${role}. Drag my role above it in Server Settings › Roles, then press Give role.`,
  roleTakeFailed: (roles: string) => `⚠️ I couldn't take ${roles} away. Drag my role above it in Server Settings › Roles, then press Try again.`,
  grantFailed: "Verification couldn't let them in. Check /verify lookup.",
  threadGone: (user: string) => `I couldn't tell ${user}. Their thread is gone.`,
  answersDeleted: (at: number) => `Answers deleted ${day(at)}.`,
  pinged: (mentions: string) => `🔔 Pinged ${mentions}.`,
  nobodyPinged: "🔔 Nobody was pinged.",
  accept: "Accept", deny: "Deny", interviewButton: "Interview", joinThread: "Join thread",
  voteFor: "👍 For", voteAgainst: "👎 Against", note: "Note", fullAnswers: "Full answers",
  tryRoles: "Try again",
  tryAgain: "Try AI notes again", pingMe: "Ping me for new ones", stopPinging: "Stop pinging me", reopen: "Reopen", giveRole: "Give role",

  // Reviewers' replies (decide.ts, votes.ts, pings.ts).
  notReviewer: "Only reviewers can do that. Nothing was changed.",
  ownApplication: "You can't review your own application.",
  timedOut: "You're timed out in this server, so you can't review applications until it ends.",
  decidedAlready: (reviewer: string, status: string, at: number) => `${reviewer} ${status} this ${when(at)}.`,
  acceptedDone: (user: string) => `Accepted. ${user} has been told.`,
  deniedDone: (user: string) => `Denied. ${user} has been told.`,
  interviewDone: (user: string, thread: string) => `${user} has been asked to talk in ${thread}.`,
  reopenedDone: "Reopened. It's waiting again.",
  cantReopen: "Only a decision whose answers are still kept can be reopened.",
  noteAdded: "Note added.",
  inThread: (thread: string) => `You're in ${thread} now.`,
  noThread: "That thread is gone.",
  pingOn: "You'll be pinged for new applications.",
  pingOff: "You won't be pinged any more.",
  reminder: (user: string, name: string, waited: string, mentions: string) => `⏰ ${user}'s ${name} application has waited ${waited}. ${mentions}`.trim(),
  openIt: "Open it",
  answersGone: (at: number, kept: string) => `The answers were deleted ${day(at)}, ${kept} after the decision.`,
  roleProblem: (roles: string) => `I couldn't give ${roles} to an accepted member. Drag my role above it in Server Settings › Roles.`,
  roleTakeProblem: (roles: string) => `I couldn't take ${roles} away from an accepted member. Drag my role above it in Server Settings › Roles.`,
  /** A Reopen that couldn't change roles back (/settings and the reopen's reply): role mentions, "" for none. */
  reopenRolesProblem: (user: string, kept: string, notBack: string, all: string) => [
    kept && `I couldn't take ${kept} back from ${user} when their application was reopened.`,
    notBack && `I couldn't give ${notBack} back to ${user} when their application was reopened.`,
    `Give my role Manage Roles and drag it above ${all} in Server Settings › Roles, then change their roles by hand.`,
  ].filter(Boolean).join(" "),
  /** The same line for several members: up to a few named (mentions), then how many more. */
  reopenRolesMany: (users: string, more: number) => `I couldn't change roles back for ${users}${more ? ` and ${more} more` : ""} when their applications were reopened. Give my role Manage Roles and drag it above those roles in Server Settings › Roles, then change their roles by hand.`,
  /** Recheck on that line: nothing is retried by itself. */
  rolesBackRecheck: "Cleared. I don't take those roles back again by myself, so change their roles by hand if you haven't.",
  /** Recheck on the review channel's line: the sync ran again, whole or not. */
  reviewAccessFixed: "Checked again. The review channel lets in exactly who reviews now.",
  reviewAccessStill: "Checked again. Discord still refused some of it, so the line is back.",
  reviewAccessBusy: "Discord is busy, so I'll check again in a minute. The line stays until then.",
  pingRoleOff: (role: string) => `${role} can't be pinged: it isn't mentionable. Turn on Allow anyone to @mention this role in its settings (Server Settings › Roles), or pick another role.`,

  // The builder (`apply positions`, builder.ts).
  positionsTitle: "Positions",
  onlyManagers: "Only staff with Manage Server can change positions and questions.",
  positionsText: "Members apply for these on the panel.",
  positionLine: (title: string, open: boolean, count: number, gives: string, waiting: number) =>
    `${title} · ${open ? "open" : "closed"} · ${plural(count, "question")} · gives ${gives}${waiting ? ` · ${waiting} waiting` : ""}`,
  noRole: "no role",
  changePosition: "Change a position",
  newFrom: "New position from…",
  maxPositions: "25 positions is the most a server can have.",
  positionTitle: (title: string, open: boolean) => `${title} · ${open ? "open" : "closed"}`,
  givesLine: (gives: string, takes: string) => `**Gives** ${gives} · **Takes away** ${takes}`,
  nothing: "nothing",
  reviewersLine: (roles: string, channel: string) => `**Reviewers** ${roles} · **Review channel** ${channel}`,
  usualRoles: "the staff roles",
  usualChannel: "the usual one",
  whoLine: (rules: string) => `**Who can apply** ${rules}`,
  anyone: "anyone",
  accountAtLeast: (days: string) => `account ${days} old`,
  inServer: (days: string) => `in the server ${days}`,
  needs: (roles: string) => `needs ${roles}`,
  lookFor: (criteria: string) => `**What staff look for** ${criteria || "nothing yet, so the AI notes only judge effort"}`,
  questionsTitle: "Questions",
  questionLine: (i: number, text: string, kind: string, optional: boolean) => `${i}. ${text} · ${kind}${optional ? " · optional" : ""}`,
  noQuestions: "No questions yet. Add one below.",
  closeApps: "Close applications", openApps: "Open applications", addQuestion: "Add a question", nameAndDescription: "Name and description",
  whoCanApply: "Who can apply", back: "Back", rolesItGives: "Roles it gives", changeQuestion: "Change a question",
  cameWithBot: "This position came with the bot. Editing it here gives this server its own copy.",
  ownCopy: "This server uses its own copy of this position, so changes to the bot's version don't reach it.",
  botChanged: "⚠️ The bot's version of this position has changed since it was edited here. This server still uses its own copy.",
  removePosition: "Remove position", undoChanges: "Undo my changes", useNewVersion: "Use the bot's new version",
  needsTheseRoles: "Needs one of these roles", accountAge: "Account at least", memberAge: "In the server at least",
  otherReviewers: "Reviewers instead of the usual ones", otherChannel: "Review in this channel instead", takesAway: "Roles it takes away on accept",
  ageChoices: { 0: "Any age", 7: "7 days", 30: "30 days", 90: "90 days", 365: "1 year" } as Record<number, string>,
  memberChoices: { 0: "Any time", 1: "1 day", 7: "7 days", 30: "30 days", 90: "90 days" } as Record<number, string>,
  questionPageTitle: (i: number, count: number) => `Question ${i} of ${count}`,
  required: "required", optional: "optional",
  choicesLine: (choices: string[]) => `Choices. ${choices.join(" · ")}`,
  goodLine: (good: string) => `What a good answer says. ${good}`,
  moveUp: "Move up", moveDown: "Move down", changeIt: "Change it", makeOptional: "Make optional", makeRequired: "Make required", remove: "Remove",
  badChoices: "Pick one needs 2 to 25 choices, one per line.",
  tooManyQuestions: (name: string) => `${name} has 25 questions, the most it can have.`,
  needsWords: "A new question needs its words.",
  needsName: "A new position needs a name.",
  managedRole: (role: string) => `${role} is a bot's or an integration's role, so nobody can give it or take it away.`,
  everyoneRole: "@everyone can't be given or taken away.",
  /** Needs one of these roles, and Reviewers instead. */
  everyoneRule: "Everyone has @everyone, so it can't be a role to apply or review with. Pick another role.",
  roleAboveBot: (role: string) => `${role} is above my role, so I can't give or take it. Drag my role above it in Server Settings › Roles, then pick it again.`,
  robloxRole: (role: string) => `${role} follows Roblox ranks. Turn on Rank from accepted applications on the Roblox page, or pick another role.`,
  removeAsk: (name: string) => `Remove ${name}? It leaves the panel. Applications already sent stay in records.`,
  useBotsAsk: (name: string) => `Use the bot's version of ${name}? The changes made here to its name, description, what staff look for and questions go. Its roles, who can apply and its reviewers stay.`,
  useBots: "Use the bot's version", keepMine: "Keep mine",

  // Records and status (records.ts).
  recordsOf: (name: string) => `${name}'s applications`,
  recordLine: (title: string, number: number, outcome: string) => `${title} · #${number} · ${outcome}`,
  outcomeBy: (status: string, reviewer: string, at: number) => `${status} by ${reviewer} ${day(at)}`,
  canApplyAgain: (at: number) => ` · can apply again ${day(at)}`,
  noRecords: "No applications here.",
  keptFor: (answers: string) => `Answers are kept ${answers} after a decision. Outcomes are kept a year.`,
  answersLeft: (numbers: number[], unnumbered: boolean, total = numbers.length) => `I couldn't delete ${leftovers(numbers, unnumbered, total)}. Give my role View Channel in the review channel and Manage Threads in the panel's channel, then press Recheck. Or delete them yourself.`,
  recheckingLeft: "I'll try again. This line goes away once they're all cleaned up.",
  openOne: "Open one",
  deleteRecords: (name: string) => `Delete ${name}'s records`,
  deleteAsk: (name: string) => `Delete everything about ${name}? Their applications, answers, votes, notes, review cards and threads go. This can't be undone.`,
  deleted: (name: string, n: number) => `Deleted ${name}'s records, ${plural(n, "application")} in all. Their threads and review cards are deleted over the next few minutes. If Discord refuses any, /settings says so.`,
  onlyStaffDelete: "Only the staff can delete records.",
  ownRecords: "You can't delete your own records. Ask someone else on the staff.",
  notesHere: "The AI notes are already here.",
  onlyReviewers: "Only reviewers can see records.",
  applicationsTitle: "Applications",
  waitingTitle: "Waiting",
  waitingLine: (title: string, user: string, waited: string) => `${title} · ${user} · waiting ${waited}`,
  nothingWaiting: "Nothing is waiting.",
  lastDays: (days: number, sent: number, accepted: number, denied: number, withdrawn: number) => `**Last ${days} days** ${sent} sent · ${accepted} accepted · ${denied} denied · ${withdrawn} withdrawn`,
  byPosition: "By position",
  positionCounts: (title: string, sent: number, accepted: number, waiting: number) => `${title} · ${sent} sent · ${accepted} accepted · ${waiting} waiting`,
  days30: "30 days", days90: "90 days", aYear: "A year",
  noCards: (count: number) => `${plural(count, "waiting application")} ${count === 1 ? "has" : "have"} no review card.`,
  postAgain: "Post them again",
  postedAgain: (count: number) => `Posted ${plural(count, "card")}.`,
  statusTitle: "Your applications",
  statusWaiting: (at: number) => `waiting since ${when(at)}`,
  statusInterview: "in interview",
  statusAccepted: (at: number) => `accepted ${day(at)}`,
  statusDenied: (at: number, again: string) => `denied ${day(at)}${again}`,
  statusAgain: (at: number) => `, you can apply again ${when(at)}`,
  notApplied: "You haven't applied for anything here.",
  noneOpenShort: "No positions are open right now.",
  openNow: (names: string[], channel: string) => `${joinList(names)} ${names.length === 1 ? "is" : "are"} open now. Apply on the panel${channel ? ` in ${channel}` : ""}.`,
  outcomes: { accepted: "accepted", denied: "denied", withdrawn: "withdrawn", cancelled: "cancelled", expired: "expired", waiting: "waiting", interview: "in interview", drafting: "not sent yet" } as Record<string, string>,
  inServerOnly: "Applications are per server. Use this in one.",
  settingsLine: (command: string) => `Positions, their questions, roles and who can apply: /${command}.`,
};

/** Times on the page are words ("3 days ago"): a page shows no Discord timestamp. */
const ago = (ms: number) => `${inWords(Math.max(0, ms))} ago`;
const upper = (text: string) => text.replace(/^./, first => first.toUpperCase());
const times = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);

/**
 * The dashboard's words (page.tsx, dashboard.ts), in the cards' voice. Plain text only: no mention, channel, timestamp
 * or slash-command markup, as the page shows words as written. Names come cleaned (dashboard.ts), times as lengths.
 */
const KIND_NAMES: Record<string, string> = { long: "Long answer", short: "Short answer", one: "Pick one", many: "Pick several", yesno: "Yes or no", file: "Picture or file" };

export const PAGE = {
  allPositions: "All positions", member: "Member", role: "a role", deletedRole: "a deleted role", someone: "someone",
  // Discord's markup in what people wrote, as words (the page's cleaner).
  markup: { user: "@someone", role: "@role", channel: "#channel", id: "an ID", date: "a date" },
  date: (d: Date) => `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`,
  // The tiles, the line under them, the notice and Waiting's switch.
  inInterview: (n: number) => `${n} of them in interview`,
  pastReminder: "Past the reminder",
  noneWaiting: (interviews: boolean) => (interviews ? "Only interviews are open" : "Nothing is waiting"),
  denied: (n: number) => `${n} denied`,
  usualTime: "Usual, last 30 days",
  noDecisions: "Nothing decided in 30 days",
  /** `records`: the records command, left out where the page can't know it (a new server's first answer). */
  help: (records?: string) => `Reviewers who can't open this page keep using the review cards${records ? ` and /${records}` : ""} in Discord.`,
  /** `unset`: no review channel is set for them, so picking one posts them. */
  noCards: (n: number, unset: boolean) => `${plural(n, "waiting application")} ${n === 1 ? "has" : "have"} no review card. ${unset
    ? `No review channel is set. Pick one on the Settings tab, and ${n === 1 ? "it's" : "they're"} posted there.`
    : `If ${n === 1 ? "it's" : "they're"} still missing in a minute, give the bot's role Send Messages and Embed Links in the review channel, then press Post the review cards.`}`,
  pingHint: (most: number) => `The bot pings you by name for each new application you can review, and for its reminder. Only the first ${most} people who turned it on are pinged.`,
  removed: (title: string) => `${title} (removed)`,
  // Problems in the page's words: the module's own, and core.post's by their kind.
  problem: {
    answersLeft: (numbers: number[], unnumbered: boolean, total = numbers.length) => `The bot couldn't delete ${leftovers(numbers, unnumbered, total)}. Give the bot's role View Channel in the review channel and Manage Threads in the panel's channel, then press Recheck on this line in Discord's /settings. Or delete them yourself.`,
    /** A post core.post couldn't make, by its kind, in the page's words (never Discord's). */
    post: (kind: string, purpose: string) => {
      const there = purpose === "announce" ? "the welcome channel" : purpose === "panel" ? "the panel's channel" : "the review channel";
      switch (kind) {
        case "not_added": return `The bot isn't added to ${there}. Add it there, or pick another channel.`;
        case "no_permission": return `The bot can't post in ${there}. Give its role Send Messages and Embed Links there.`;
        case "no_access": return `The bot can't see ${there}. Give its role View Channel there.`;
        case "gone": return `${upper(there)} was deleted. Pick another channel.`;
        default: return `Discord refused a post in ${there}. Check the bot's permissions there, then try again.`;
      }
    },
    roles: (name: string, take: boolean) => `The bot couldn't ${take ? "take a role away from" : "give a role to"} ${name} when it accepted them. Move the bot's role above it in Server Settings, then open their application in History and press ${take ? "Take the role away again" : "Give the role again"}.`,
    thread: "The bot couldn't open a private thread for someone who pressed Apply in the channel. Give the bot's role Create Private Threads there, and they can apply again.",
    /** A Reopen that couldn't change their roles back: role names, "" for none (`all`: every one of them). */
    reopenRoles: (name: string, kept: string, notBack: string, all: string) => [
      kept && `The bot couldn't take ${kept} back from ${name} when their application was reopened.`,
      notBack && `The bot couldn't give ${notBack} back to ${name} when their application was reopened.`,
      !kept && !notBack && `The bot couldn't change ${name}'s roles back when their application was reopened.`,
      `Give the bot's role Manage Roles and move it above ${all || "them"} in Server Settings, then change their roles by hand.`,
    ].filter(Boolean).join(" "),
    /** The same for several members: names, then how many more. */
    reopenRolesMany: (names: string, more: number) => `The bot couldn't change roles back for ${names}${more ? ` and ${more} more` : ""} when their applications were reopened. Give the bot's role Manage Roles and move it above those roles in Server Settings, then change their roles by hand.`,
    /** Role names, "" for none: the roles who review that can't see the channel, and those that left that still can. */
    reviewAccess: (notIn: string, stillIn: string) => `The bot couldn't change who can see the review channel it made.${notIn ? ` ${notIn} can't see new applications there.` : ""}${stillIn
      ? ` ${stillIn} can still read new applications there, though they don't review any more.` : ""} Give the bot's role Manage Roles and Manage Channels there, or change it by hand.`,
  },
  noPanel: "There's no panel yet, so nobody can apply. Post it on the Positions tab.",

  // A row's tag and its small lines: short phrases, as the page joins them with dots. A waiting row's tag is how long.
  tag: { waiting: "Waiting", interview: "Interview", accepted: "Accepted", denied: "Denied", withdrawn: "Withdrawn" } as Record<string, string>,
  votes: (up: number, down: number, notes: number) => [
    up || down ? `${up} for, ${down} against` : notes ? "No votes yet" : "No votes or notes yet", notes ? plural(notes, "note") : "",
  ].filter(Boolean).join(", "),
  aiRow: (fit: number | undefined, toCheck: number) => fit === undefined
    ? (toCheck ? `AI found ${plural(toCheck, "answer")} to check` : "AI found nothing to check")
    : `AI rates it ${fit} of 5${toCheck ? `, ${toCheck} to check` : ""}`,
  aiReadingRow: "AI is reading the answers",
  aiMissingRow: (why: "budget" | "time") => (why === "budget" ? "No AI notes, today's AI budget ran out" : "No AI notes, the AI didn't answer in time"),
  waitingRow: "Still waiting for a decision",
  beforeRow: (n: number, outcome: string, ms: number) =>
    `Applied ${times(n)} before${outcome ? `, ${n === 1 ? "" : "the last one "}${outcome}${ms > 0 ? ` ${ago(ms)}` : ""}` : ""}`,

  // The application's window: its words in sentences.
  waitingFor: (wait: string) => `Waiting ${wait}`,
  aiFit: (fit: number, toCheck: number) => `AI rates it ${fit} of 5.${toCheck ? ` ${plural(toCheck, "answer")} to check.` : ""}`,
  aiOnly: (toCheck: number) => (toCheck ? `AI found ${plural(toCheck, "answer")} to check.` : "AI found nothing to check."),
  aiReading: "AI is reading the answers…",
  aiMissing: (why: "budget" | "time") => `No AI notes. ${why === "budget" ? "The bot's AI budget for today was used up." : "The AI didn't answer in time."}`,
  firstTime: "First application here.",
  before: (n: number, outcome: string, ms: number) =>
    `Applied ${times(n)} before.${outcome ? ` The last one was ${outcome}${ms > 0 ? ` ${ago(ms)}` : ""}.` : ""}`,
  outcomes: { accepted: "accepted", denied: "denied", withdrawn: "withdrawn", waiting: "still waiting", interview: "in interview" } as Record<string, string>,
  /** A History row's line is the window's sentence without its period (`row`). */
  decided: (status: string, ms: number, row = false) => `${upper(status)} ${ago(ms)}${row ? "" : "."}`,
  reopened: (ms: number, row = false) => `Reopened ${ago(ms)}${row ? "" : ". It waits for a decision again."}`,
  withdrawn: (ms: number, row = false) => `They withdrew it ${ago(ms)}${row ? "" : "."}`,
  answersDeleted: (ms: number) => `Answers deleted ${ago(ms)}`,
  answersDeletedKept: (ms: number, kept: string) => `Answers deleted ${ago(ms)}, ${kept} after the decision. The outcome and its reason are kept a year.`,

  withdrewKept: "They withdrew it, so their answers aren't kept.",
  finished: (time: string, newHere: boolean) => `Finished in ${time}.${newHere ? " In the server for less than a day." : ""}`,
  fits: ["AI says it doesn't answer the question", "AI says weak", "AI says fair", "AI says strong"],
  flags: { short: "very short", lowEffort: "low effort", notOwnWords: "may not be their own words", concern: "worth a closer look", steers: "tries to steer the AI notes" } as Record<string, string>,
  sameAs: (name: string) => `copied word for word from ${name}'s answer`,
  /** An answer's fit, muted: "AI says fair." */
  fitLine: (fit: string) => `${fit}.`,
  /** An answer's flags, in amber: "To check. Low effort and copied word for word from Cy's answer." */
  flagsLine: (flags: readonly string[]) => `To check. ${upper(joinList([...flags]))}.`,
  question: (i: number, text: string) => `${i}. ${text}`,
  files: (n: number) => `${plural(n, "file")}. Open the message in Discord to see ${n === 1 ? "it" : "them"}.`,
  voteFor: "For", voteAgainst: "Against",
  voteCount: (up: number, down: number) => (up || down ? `${up} for, ${down} against.` : "No votes yet."),
  youVoted: (up: boolean, change = true) => `You voted ${up ? "for" : "against"}.${change ? " Press it again to take it back." : ""}`,
  forLabel: (mine: boolean) => (mine ? "👍 Take back my vote" : "👍 Vote for"),
  againstLabel: (mine: boolean) => (mine ? "👎 Take back my vote" : "👎 Vote against"),
  again: {
    on: (wait: string) => `They can apply for it again in ${wait}.`,
    now: "They can apply again whenever they like.",
    never: (name: string) => `They can't apply for ${name} again.`,
  },
  againChoices: (wait: string) => [{ label: `After the usual wait (${wait})`, value: "wait" }, { label: "Now", value: "now" }, { label: "Not for this position", value: "never" }],
  againChoicesNoWait: [{ label: "Whenever they like", value: "now" }, { label: "Not for this position", value: "never" }],
  gave: (roles: string) => `Gave ${roles}.`,
  tookAway: (roles: string) => `Took away ${roles}.`,
  noRoleSet: (name: string) => `No role is set for ${name}, so none was given.`,
  leftServer: "They had left the server, so no role was given.",
  roleRefused: (roles: string) => `Discord refused ${roles}. Move the bot's role above it in Server Settings, then press Give the role again.`,
  takeRefused: (roles: string) => `Discord refused to take ${roles} away. Move the bot's role above it in Server Settings, then press Take the role away again.`,
  grantFailed: "Verification couldn't let them in. Check their verification in Discord.",
  notTold: "They weren't told. Their thread is gone.",
  recordsLine: (name: string, n: number) => `The bot keeps ${plural(n, "application")} from ${name} here.`,
  others: (lines: readonly string[]) => `They also applied for ${joinList([...lines])}.`,
  /** `ms`: since it was decided, or undefined while it's open. */
  other: (title: string, outcome: string, ms?: number) => `${title} (${outcome}${ms === undefined ? "" : ` ${ago(ms)}`})`,
  missing: {
    reviewer: (position: string) => `You can read this, but only ${position} reviewers can act on it. Reviewer roles are on the Settings tab, and a position's own on the Positions tab.`,
    own: "This is your own application, so you can't act on it, and its votes, notes and AI notes are hidden from you.",
    timedOut: "You're timed out in this server, so you can't act on applications until it ends.",
    notStaff: "Only the staff roles and the server's owner can delete someone's records.",
  },
  // A decision's window: its button's first sentence ("They're told in their thread.") is said before these.
  acceptLine: (position: string, gives: string, takes: string, lock: boolean, welcome: boolean) => [
    `They're accepted as ${position}.`,
    gives ? `They get ${gives}${takes ? ` and lose ${takes}` : ""}.` : `${position} gives no role, so they get none.`,
    lock ? "The thread is locked." : "The thread is archived, so they can still say thanks.",
    welcome ? "A welcome post goes up too." : "",
  ].filter(Boolean).join(" "),
  /** A role the position gives that's at or above the bot's own role (the role's name, cleaned). */
  cantGiveYet: (role: string) => `The bot can't give the ${role} role yet. Move the bot's role above it in Server Settings, then accept.`,
  denyLine: (lock: boolean) => `Your reason goes with it if you write one. The thread is ${lock ? "locked" : "archived"}.`,
  interviewLine: "Nobody decides yet. It stays open until someone accepts or denies.",
  /** `gave` and `took`: role names joined ("Moderator and Helper"), `many` when more than one. */
  reopenLine: (name: string, gave: string, gaveMany: boolean, took: string, tookMany: boolean, welcome: boolean) => [
    gave ? `${gave} ${gaveMany ? "are" : "is"} taken back.` : "",
    took ? `${took} ${tookMany ? "are" : "is"} given back.` : "",
    welcome ? "The welcome post is deleted." : "",
    `${name} is told in their thread that staff are looking again.`,
  ].filter(Boolean).join(" "),
  forgetLine: (name: string, n: number) => `${name}'s ${plural(n, "application")}, with their answers, votes, notes, review cards and threads, all go.`,
  giveAgain: "Give the role again",
  takeAgain: "Take the role away again",

  // Positions and settings.
  presets: { blank: "Blank", staff: "Staff", helper: "Helper", host: "Event host", partner: "Partnership", department: "Roleplay department", creator: "Content creator" } as Record<string, string>,
  full: "25 positions is the most a server can have.",
  // A position's row (phrases, as a row's small lines are joined with dots).
  positionFacts: (questions: number, gives: string, waiting: number) =>
    [plural(questions, "question"), gives ? `gives ${gives}` : "gives no role", waiting ? `${waiting} waiting` : ""].filter(Boolean).join(", "),
  whoCanApply: (rules: readonly string[]) => (rules.length ? `Needs ${joinList([...rules])}` : "Anyone can apply"),
  accountAge: (days: string) => `an account at least ${days} old`,
  inServerFor: (days: string) => `at least ${days} in the server`,
  needsRole: (roles: string, many: boolean) => (many ? `one of the roles ${roles}` : `the ${roles} role`),
  botChangedRow: "The bot has a newer version",
  cameWithBot: "This position came with the bot. Saving what it says gives this server its own copy.",
  ownCopy: "This server uses its own copy of this position, so changes to the bot's version don't reach it.",
  botChanged: "The bot's version of this position has changed since it was edited here. This server still uses its own copy.",
  useNew: "Use the bot's new version",
  undoMine: "Use the bot's version",
  undoLine: "Its name, description, what staff look for and questions go back to the bot's version.",
  removeLine: (waiting: number) => `${plural(waiting, "application")} waiting for it can still be decided.`,
  kindNames: KIND_NAMES,
  // A question's row: its kind under its words ("Long answer, optional"), then these.
  kindLine: (kind: string, required: boolean) => `${KIND_NAMES[kind] ?? KIND_NAMES.long}${required ? "" : ", optional"}`,
  choicesLine: (choices: readonly string[]) => `The choices are ${joinList(choices.map(choice => `“${choice}”`))}`,
  /** `settings`: the settings command, left out where the page can't know it (a new server's first answer). */
  general: (settings?: string) => `Staff roles and the time zone are on the General page of ${settings ? `/${settings}` : "the bot's settings command"} in Discord.`,
  /** None with one panel: its Open the panel link says it. */
  panelLine: (panels: number) => (panels === 1 ? "" : panels ? `The panel is up in ${panels} channels.` : "No panel yet. Post it so members can apply."),
  /** A new server's welcome preview, before anyone is accepted. */
  newMember: "a new member",
  pingRoleOff: (role: string) => `${role} can't be pinged, because it isn't mentionable. Turn on Allow anyone to @mention this role in its settings, or pick another role.`,

  // Done: what happened, shown to whoever pressed.
  done: {
    accepted: (name: string) => `Accepted. ${name} was told in their thread.`,
    acceptedUntold: "Accepted. Their thread is gone, so they weren't told.",
    denied: (name: string) => `Denied. ${name} was told in their thread.`,
    deniedUntold: "Denied. Their thread is gone, so they weren't told.",
    interview: (name: string) => `${name} was asked to talk in their thread. You're in it now.`,
    reopened: (name: string) => `Reopened. It waits again, and ${name} was told.`,
    roles: "Done. Their roles are right now.",
    voted: (up: boolean) => `Voted ${up ? "for" : "against"}.`,
    unvoted: "Took back your vote.",
    note: "Note added.",
    joined: "You're in their thread now. Open it in Discord.",
    reading: "Reading the answers again. The AI notes show up here in a moment.",
    pingsOn: "You'll be pinged for new applications.",
    pingsOff: "You won't be pinged any more.",
    posted: (n: number) => (n ? `Posted ${plural(n, "review card")}.` : "No card went up. If they're still missing in a minute, give the bot's role Send Messages and Embed Links in the review channel, or pick another on the Settings tab."),
    forgot: (name: string, n: number) => `Deleted ${name}'s ${plural(n, "application")}. Their threads and review cards are deleted over the next few minutes. If Discord refuses any, Needs fixing lists them.`,
    made: (name: string) => `Made ${name}. It's open on the panel.`,
    saved: "Saved.",
    savedOwn: "Saved. This server now has its own copy of this position.",
    nothing: "Nothing changed.",
    opened: (name: string) => `${name} is open.`,
    closed: (name: string) => `${name} is closed.`,
    removed: (name: string) => `Removed ${name}. Applications already sent stay in History.`,
    undone: (name: string) => `${name} uses the bot's version again.`,
    panel: (made: boolean, threads: boolean) => [
      "Posted the panel.", made ? "The bot made a private review channel, staff-applications, for the reviewers." : "",
      threads ? "" : "Members can't send messages in threads there, so they couldn't answer. Allow Send Messages in Threads for @everyone in that channel.",
    ].filter(Boolean).join(" "),
    questionAdded: "Added the question.",
    questionSaved: "Saved the question.",
    required: (on: boolean) => (on ? "It's required now." : "It's optional now."),
    questionRemoved: "Removed the question.",
    order: "Saved the order.",
  },

  // Saying no: what happened, and what to do next (200 characters at most).
  refusal: {
    reload: "This page is out of date. Reload it and try again.",
    gone: "That application isn't kept any more. Reload the page.",
    reviewer: (position: string) => `Only ${position} reviewers can do that. Reviewer roles are on the Settings tab.`,
    own: "You can't review your own application.",
    ownRecords: "You can't delete your own records. Ask someone else on the staff.",
    timedOut: "You're timed out in this server, so you can't review until it ends.",
    rank: "Reopening changes their roles, and your highest role isn't above theirs. Ask someone higher up to reopen it.",
    decided: (status: string, ms: number) => `It was ${status} ${ago(ms)}. Reload to see it.`,
    notWaiting: "It isn't waiting any more. Reload to see where it stands.",
    cantReopen: "Only a decision whose answers are still kept can be reopened.",
    noRoles: "There's no role left to give. Reload to see where it stands.",
    noteGone: "Its answers were deleted, so notes can't be added any more.",
    writeNote: "Write a note first.",
    noThread: "Their thread is gone.",
    notesThere: "The AI notes aren't missing. Reload to see them.",
    notReviewer: "Only reviewers are pinged. Give yourself a reviewer role on the Settings tab first.",
    allCards: "Every waiting application has its review card.",
    notStaff: "Only the staff roles and the server's owner can delete records.",
    positionGone: "That position isn't there any more. Reload the page.",
    needsName: "A position needs a name.",
    full: "25 positions is the most a server can have.",
    everyone: "@everyone can't be given or taken away. Pick another role.",
    everyoneRule: "Everyone has @everyone, so it can't be a role to apply or review with. Pick another role.",
    managed: (role: string) => `${role} is a bot's or an integration's role, so nobody can give it or take it away. Pick another role.`,
    above: (role: string) => `${role} is above the bot's role, so it can't give or take it. Move the bot's role above it in Server Settings, then save again.`,
    roblox: (role: string) => `${role} follows Roblox ranks. Turn on Rank from accepted applications on the Roblox page, or pick another role.`,
    questionsFull: (name: string) => `${name} has 25 questions, the most it can have.`,
    needsWords: "A new question needs its words.",
    badChoices: "Pick one and Pick several need 2 to 25 choices, 1,000 characters at most in all.",
    questionGone: "That question isn't there any more. Reload the page.",
    order: "The questions changed since this page loaded. Reload it and try again.",
    notCode: (name: string) => `${name} was made in this server, so there's no bot's version to go back to.`,
    unchanged: (name: string) => `${name} already uses the bot's version.`,
    panel: "The bot couldn't post there. Check it can see that channel and send messages in it, or pick another.",
    setting: (label: string) => `That doesn't fit ${label}. Change it and save again.`,
    roleGone: "That role isn't in this server. Pick another and save again.",
    channelGone: "That channel isn't in this server. Pick another and save again.",
    discord: "Discord didn't answer. Try again in a minute.",
  },
};
