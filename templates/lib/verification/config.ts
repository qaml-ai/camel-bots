// What camel-builder changes for the bot as a whole: the switches that ask servers for more, the check's numbers, the
// emoji, the AI's questions, and every text members and staff see. Staff change the rest per server in /settings
// (settings.ts). Another language: translate TEXT. Each switch is one line, so a later flip is one line.

const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;

/**
 * Founder decision 7 (docs/templates/decisions.md): off. Servers are asked for Manage Roles only, and setup guides staff
 * through hiding the server in Discord's own screens. On (true): the manifest adds `channels` and `manageChannels`, so
 * servers are asked for Manage Channels, Manage Threads and Create Threads too, and setup gets Make #verify, Use this
 * channel, Keep these open and Hide picked channels (all stored, with Undo).
 */
export const CHANNELS: boolean = false;
/**
 * Off: the bot never kicks, so servers aren't asked for moderation permissions. On (true): the manifest adds
 * `moderation`, and /settings gets "Remove people who haven't verified after" and "Remove people after 6 misses".
 */
export const KICKS: boolean = false;
/** A game account members link in the check: null, or "minecraft" (a name, only claimed). Roblox is the roblox module's. */
export const GAME = null as "minecraft" | null;

/** A check card's life: a tap on an older one says it expired. */
export const ATTEMPT_MS = 15 * MINUTE;
/** A second press of Verify within this gets "One moment"; Done on the Roblox card, within DONE_COOLDOWN_MS. */
export const PRESS_COOLDOWN_MS = 3_000;
export const DONE_COOLDOWN_MS = 5_000;
/** A tap faster than this after the card was made moves them to the question (a careless script's sign). */
export const FAST_TAP_MS = 700;
/** Misses within MISS_WINDOW_MS before a break of MISS_BREAK_MS; misses in a day before staff look (or a day's break). */
export const MISS_LIMIT = 3;
export const MISS_WINDOW_MS = 10 * MINUTE;
export const MISS_BREAK_MS = 10 * MINUTE;
export const DAY_MISS_LIMIT = 6;
/** How long "staff let you in" pings stay in #verify. */
export const UNPING_MS = 5 * MINUTE;
/** Give the Verified role to everyone already here: only below this many members. */
export const GIVE_ALL_MAX = 1_500;
/** The safety check: a server that grew by this much (joins, or Discord's member count) in this many days, with nobody
 * pressing Verify, may have a #verify new people can't see. */
export const SAFETY_DAYS = 2;
export const SAFETY_GROWTH = 3;
/** Role changes wait in the queue's moderation lane: 100 a minute (core's queue.ts, under camel's 120). */
export const ROLE_CHANGES_PER_MINUTE = 100;
/** camel stops a bot's kicks and bans for 30 minutes past 20 in 10 minutes: its own kicks stay under that line. */
export const KICKS_PER_WINDOW = 20;
export const KICK_WINDOW_MS = 10 * MINUTE;

// Raid mode ("Raid mode at" and "Raid mode lasts" are settings): presses counted together, joins counted together
// (with the Server Members intent), the age under which an account counts as new, the any-age multiple (old accounts
// can be bought), and the age under which Stricter holds accounts for staff.
export const RAID_WINDOW_MS = 2 * MINUTE;
export const JOIN_WINDOW_MS = MINUTE;
export const RAID_NEW_ACCOUNT_MS = 30 * DAY;
export const RAID_ANY_AGE = 3;
export const RAID_YOUNG_MS = 7 * DAY;

// How answers are judged (ctx.decide): pass at PASS_AT, miss below MISS_AT, unsure between; `ad` and `hostile` miss at
// BAD_AT. Unsure passes at UNSURE_PASS_AT when no staff look. A name above NAME_AT goes to staff.
export const PASS_AT = 0.7;
export const MISS_AT = 0.3;
export const BAD_AT = 0.5;
export const UNSURE_PASS_AT = 0.5;
export const NAME_AT = 0.8;
/** The AI's "no" to a request beyond the day's budget, in camel's words (the fallback on platforms without
 * `error.limit`): only this skips the name check and lets the free checks judge an answer. A request camel refused (a
 * provider's refusal, which is usually the answer itself) is not the budget: it is a miss. */
export const BUDGET_OR_REFUSED = /AI budget|spending limit/i;

/** What ctx.decide is asked about an answer (and a name). `fits` gets the server's "What counts as a good answer". */
export const ANSWER_QUESTIONS = {
  genuine: "A person wrote this as a sincere answer to the question (not random keys, filler or the question copied).",
  fits: (good: string) => `The answer matches what the server counts as a good answer: ${good}`,
  ad: "The answer advertises something, points elsewhere or is a scam.",
  hostile: "The answer is hateful, harassing, sexual or threatening.",
  name: "This display name advertises something, is a slur, or pretends to be staff, a moderator, the server or Discord.",
};

/** The emoji check's pool: five are shown, the target named in words. One plain word each. */
export const EMOJI: ReadonlyArray<readonly [name: string, emoji: string]> = [
  ["turtle", "🐢"], ["pizza", "🍕"], ["rocket", "🚀"], ["cactus", "🌵"], ["donut", "🍩"], ["octopus", "🐙"], ["balloon", "🎈"],
  ["fox", "🦊"], ["watermelon", "🍉"], ["key", "🔑"], ["moon", "🌙"], ["bee", "🐝"], ["mushroom", "🍄"], ["guitar", "🎸"],
  ["cheese", "🧀"], ["crab", "🦀"], ["bike", "🚲"], ["lemon", "🍋"], ["penguin", "🐧"], ["sunflower", "🌻"], ["present", "🎁"],
  ["owl", "🦉"], ["cookie", "🍪"], ["snowman", "⛄"], ["frog", "🐸"], ["banana", "🍌"], ["butterfly", "🦋"], ["bell", "🔔"],
  ["hat", "🎩"], ["whale", "🐋"],
];

/** Minecraft Java names (no body or 404 when there's none). Bedrock names are taken as typed. */
export const MOJANG = "https://api.mojang.com/users/profiles/minecraft/";

/**
 * What Deny all and Deny everyone waiting tell people: in raid mode, and on any other day. A denial stands until staff
 * press Reset, so neither promises a try later (TEXT.turnedAway adds "If you think this is a mistake, ask a staff member.").
 */
export const DENY_ALL_REASON = { raid: "Too many new accounts at once.", calm: "Staff turned away everyone who was waiting." };
export const denyAllReason = (raid: boolean) => (raid ? DENY_ALL_REASON.raid : DENY_ALL_REASON.calm);
/** Deny all turns people away in chunks under a query's 10,000 rows, and at most this many a press. */
export const DENY_ALL_CHUNK = 1_000;
export const DENY_ALL_MOST = 20_000;

const quote = (text: string) => `“${text}”`;
/** Who'd count as staff if a staff role were `which` (TEXT.overlap's words): the Unverified role goes to everyone who joins. */
const staffToo = (which: string, would: boolean) => (which === "the Unverified role"
  ? `everyone who joins ${would ? "would count" : "counts"} as staff until they verify` : `everyone who verifies ${would ? "would count" : "counts"} as staff`);
/** A quote that ends a sentence: its own last stop is the sentence's (“Read the rules.”), else one after it (“ok”.). */
const quoted = (text: string) => (/[.!?…][)"'’”]*$/.test(text.trim()) ? quote(text) : `${quote(text)}.`);
const number = (count: number) => count.toLocaleString("en-US");
const they = (count: number) => (count === 1 ? "is" : "are");

/**
 * Every text members and staff see, by where it shows: the panel, the press, the check, Roblox and Minecraft, staff's
 * review card, `pending`, `lookup`, the log (embeds, so nobody is pinged), raid mode, setup and /settings. `{…}` values
 * come in written already (mentions, "in 25 minutes", "5 hours").
 */
export const TEXT = {
  robloxLine: "This server links your Roblox account. It takes about a minute.",
  minecraftLine: "This server links your Minecraft account. It takes about a minute.",
  verify: "Verify", verifyRoblox: "Verify with Roblox", verifyMinecraft: "Verify with Minecraft", help: "I need help",

  cooldown: "One moment. Press again in a few seconds.",
  aiBusy: "The check is busy right now. Press Verify again in a minute.",
  notSetUp: "Verification isn't set up here yet. Ask a staff member.",
  paused: (until: string) => `Verification is paused for a little while because lots of new accounts arrived at once. Please try again ${until}.`,
  already: "You're already verified. 👍",
  alreadyRoblox: (name: string) => `Your Roblox account is **${name}**.`,
  alreadyMinecraft: (name: string) => `Your Minecraft name is **${name}**.`,
  updateRoles: "Update my roles", changeAccount: "Change account", linkOther: "Link a different account", linkMinecraft: "Link my Minecraft name",
  waiting: "Staff haven't looked at your request yet. You'll see the server as soon as they let you in. You don't need to stay here.",
  turnedAway: (reason: string | null) => `Staff couldn't let you in.${reason ? ` They said ${quoted(reason)}` : ""} If you think this is a mistake, ask a staff member.`,
  onBreak: (until: string) => `Take a short break. You can try again ${until}.`,
  welcomeBack: "Welcome back! You're in.",
  beforeSetup: "You're in. Thanks for being here before verification started.",

  quickTitle: "Quick check",
  tap: (target: string) => `Tap the **${target}**.`,
  tapToAgree: (target: string) => `Tap the **${target}** to agree to the rules and get in.`,
  readThenTap: (target: string) => `Read the rules, then tap the **${target}** to agree and get in.`,
  fullRules: (channel: string) => `Full rules are in ${channel}.`,
  notQuite: (target: string) => `Not quite. Here's a new set. Tap the **${target}**.`,
  threeMisses: "That's three misses. Take a short break and try again in 10 minutes.",
  dayMisses: "That's a lot of misses today. Take a break and try again tomorrow.",
  rulesTitle: "The rules", agree: "I agree", notNow: "Not now", maybeLater: "No problem. Press Verify when you're ready.",
  questionTitle: "One more thing",
  questionWhy: {
    new: "Your account is new, so we ask one quick question.",
    everyone: "We ask everyone one quick question.",
    raid: "Lots of new accounts are arriving, so we're asking everyone one question.",
    missed: "You missed once, so we ask one quick question.",
  },
  answer: "Answer",
  answerMiss: "That doesn't seem to answer the question. Try again in your own words.",
  passTitle: "You're in! 🎉",
  sayHi: (channel: string) => `Say hi in ${channel}.`,
  roleRefused: "You passed, but I couldn't give you your role. Staff have been told.",
  roleQueued: "You passed. Your role is on its way. It can take a minute or two when many people join at once.",
  robloxToo: "Link your Roblox account too? It gives you your group roles.",
  staffTitle: "Thanks!",
  staffWait: "A staff member will check and let you in soon. You'll see the server as soon as they do. You don't need to stay here.",
  tooNew: (until: string, age: string) => `Your account is very new. Please come back ${until}, when it's ${age} old.`,
  raidWait: (until: string) => `Lots of new accounts are arriving right now, so new accounts wait a little. Please come back ${until}.`,
  expired: "This check expired. Press Verify again.",
  notYours: "This check isn't yours. Press Verify to get your own.",
  alreadyDone: "Already done.",

  linkTitle: "Link your Roblox account",
  linkText: "This server uses your Roblox account. Press **Link Roblox**, then **Link with Roblox** on camel's page. Come back and press **Done**.",
  linkRoblox: "Link Roblox", done: "Done",
  notLinkedYet: "Your Roblox account isn't linked yet.",
  robloxBusy: "Roblox is busy right now. Try again in a minute.",
  doneCooldown: "One moment. Press Done again in a few seconds.",
  mcTitle: "Your Minecraft name",
  mcText: "This server links Minecraft names. Press **Enter my Minecraft name** to add yours.",
  mcEnter: "Enter my Minecraft name",
  mcNotFound: (name: string) => `There's no Minecraft Java account called ${quote(name)}. Check the spelling and try again.`,
  mcIsThisYou: (name: string) => `Is this you? **${name}** (Java).`,
  yes: "Yes", tryAgain: "No, try again",
  mcBusy: "Minecraft's name lookup didn't answer. Try again in a minute.",
  mcShared: "That Minecraft account is already linked to another member here. If that's wrong, ask a staff member.",
  mcLinked: (name: string) => `Your Minecraft name is now **${name}**.`,

  reviewTitle: (name: string) => `${name} is waiting to get in`,
  reviewWho: (mention: string, made: string, joined: string | null) => `${mention}. Their Discord account was made ${made} ago.${joined ? ` They joined ${joined} ago.` : ""}`,
  reviewWhy: (reasons: string) => `Staff are checking because ${reasons}.`,
  reviewAnswer: (question: string, answer: string) => `They were asked ${quote(question)} and answered ${quoted(answer)}`,
  reviewRoblox: (name: string, rank: string | null) => `Their Roblox account is **${name}**${rank ? `, ${rank}` : ""}.`,
  reviewLeft: "They left the server.",
  reasons: {
    young: (age: string) => `their account is under ${age} old`,
    unsure: "the AI wasn't sure about their answer",
    noAi: "the AI check was skipped, so nobody judged their answer",
    name: "their name looks like it pretends to be staff",
    raid: "raid mode is on",
    everyone: "staff check everyone",
    minecraft: (name: string) => `they say their Minecraft name is **${name}**. Names can't be proven, so please check`,
    mcShared: (mention: string) => `this Minecraft account is already linked to ${mention}`,
    missedTwice: "they missed the question twice",
    manyMisses: "they missed 6 times today",
  },
  signals: {
    misses: (count: number) => `${count} ${count === 1 ? "miss" : "misses"} before this`,
    fast: "answered very fast",
    batch: (count: number) => `made within a minute of ${count} other ${count === 1 ? "account" : "accounts"} that tried to verify today`,
    noAvatar: "no profile picture",
    deniedBefore: "turned away before",
  },
  approve: "Approve", deny: "Deny", more: "More",
  onlyStaff: "Only staff can do that.",
  timedOut: "You're timed out in this server, so you can't do that until it ends.",
  /** The host won't say what the presser holds (a server reached by a public link that allowed neither roles nor moderation): core's page door's words. */
  cantCheck: "The bot can't check your permissions in this server.",
  needKick: "You need Kick Members to remove them from the server. Deny without removing them, or ask someone who has it.",
  ownRecord: "That's your own record. Ask another staff member to do it.",
  /** Deny's "Also remove them" that Camel's app's kick limit stopped: `used` is TEXT.kickLimit's words (kicks.ts, kickLimitWords). */
  deniedNotRemoved: (used: string) => `Turned away, but not removed from the server. ${used}`,
  letIn: (staff: string, when: string) => `✅ ${staff} let them in ${when}.`,
  saidNo: (staff: string, when: string, reason: string | null) => `🛑 ${staff} said no ${when}.${reason ? ` They were told ${quoted(reason)}` : ""}`,
  alreadyLetIn: (staff: string) => `${staff} already let them in.`,
  alreadySaidNo: (staff: string) => `${staff} already said no.`,
  pingLetIn: (user: string) => `${user}, staff let you in. Welcome!`,
  pingLooked: (user: string) => `${user}, staff looked at your request. Press Verify to see what they said.`,
  denyTitle: "Turn them away", denyReason: "Reason (they'll see it)", denyRemove: "Also remove them from the server",

  pendingTitle: (count: number) => `Waiting for staff (${count})`,
  pendingLine: (mention: string, waiting: string, age: string, reason: string) => `${mention}. Waiting ${waiting}. Account ${age} old. ${reason}.`,
  pendingNone: "Nobody is waiting for staff.",
  reviewSomeone: "Review someone",
  denyAll: (count: number) => `Deny all ${count}`,
  denyAllAsk: (count: number, reason: string) => `Deny all ${count}? They'll be told ${quote(reason)}`,
  denyAllYes: "Deny all", cancel: "Cancel",
  deniedAll: (count: number, more: number) => `Turned away ${number(count)}.${more ? ` ${number(more)} more ${they(more)} still waiting. Press Deny all again.` : ""}`,
  cancelled: "Cancelled. Nothing changed.",

  recordVerified: (ago: string, how: string) => `Verified ${ago} ago ${how}.`,
  recordLetIn: (staff: string) => `Let in by ${staff}.`,
  recordWaiting: (since: string) => `Waiting for staff since ${since}.`,
  recordTurnedAway: (staff: string, reason: string | null) => `Turned away by ${staff}.${reason ? ` They said ${quoted(reason)}` : ""}`,
  recordRemoved: "Their verification was removed. They verify again from the start.",
  recordNone: "Hasn't verified.",
  recordMisses: (count: number) => `Misses today: ${count}.`,
  recordRules: (when: string) => `Agreed to the rules ${when}.`,
  recordMinecraft: (name: string, edition: string) => `Minecraft name **${name}** (${edition}, claimed).`,
  recordRoblox: (name: string, rank: string | null) => `Roblox account **${name}**${rank ? `, ${rank}` : ""}. More with /roblox whois.`,
  how: {
    emoji: "by tapping the emoji", button: "by pressing Verify", question: "with an answer", roblox: "with Roblox", minecraft: "with a Minecraft name",
    application: "with an accepted application", "before-setup": "as a member from before verification", returning: "coming back",
  } as Readonly<Record<string, string>>,
  verifyNow: "Verify now", removeVerification: "Remove verification", reset: "Reset", unlinkMinecraft: "Unlink Minecraft",
  verifiedNow: (mention: string) => `${mention} is verified now.`,
  removedNow: (mention: string) => `${mention}'s roles are taken. They verify again from the start.`,
  removedRefused: (mention: string) => `${mention} verifies again from the start, but the bot couldn't take their roles. In Server Settings > Roles, drag the bot's role above them.`,
  resetDone: (mention: string) => `${mention}'s misses, breaks and any denial are cleared.`,
  unlinked: (mention: string) => `${mention}'s Minecraft name is unlinked.`,
  notInServer: "They aren't in the server.",
  noAnswer: "Discord didn't answer. Try again in a minute.",

  log: {
    emoji: (who: string, made: string) => `✅ ${who} verified by tapping the emoji. Account made ${made} ago.`,
    button: (who: string, made: string) => `✅ ${who} verified by pressing Verify. Account made ${made} ago.`,
    roblox: (who: string, name: string) => `✅ ${who} verified with Roblox **${name}**.`,
    question: (who: string, answer: string) => `✅ ${who} verified with an answer. They wrote ${quoted(answer)}`,
    minecraft: (who: string, name: string) => `✅ ${who} verified with Minecraft **${name}** (claimed).`,
    returning: (who: string) => `↩️ ${who} came back and got in with one tap.`,
    beforeSetup: (who: string) => `↩️ ${who} was here before verification and got in with one tap.`,
    application: (who: string) => `✅ ${who} got in with an accepted application.`,
    letIn: (staff: string, who: string) => `✅ ${staff} let in ${who}.`,
    waiting: (who: string, reason: string) => `👀 ${who} is waiting for staff because ${reason}.`,
    missedEmoji: (who: string, until: string) => `❌ ${who} missed the emoji 3 times. They can try again ${until}.`,
    denied: (staff: string, who: string, reason: string | null) => `🛑 ${staff} turned away ${who}.${reason ? ` They said ${quoted(reason)}` : ""}`,
    removed: (who: string, why: string) => `👢 ${who} was removed from the server. ${why}.`,
    /** A removal Camel's app's limit stopped: `used` is TEXT.kickLimit's words (kicks.ts, kickLimitWords). */
    notRemoved: (who: string, used: string) => `⚠️ ${who} wasn't removed from the server. ${used}`,
    noAi: "⚠️ The AI check was skipped because the bot's AI budget ran out. Answers get a simpler check for now.",
    raidMinute: (started: number, passed: number, waiting: number, missed: number) =>
      `In the last minute, ${started} started, ${passed} got in, ${waiting} ${they(waiting)} waiting for staff and ${missed} missed.`,
    raidOther: (who: string) => `Raid mode is on. ${who} started it. Verification is stricter until it ends.`,
  },
  auditPassed: "Verification: passed the check", auditSetup: "Verification: setup", auditTurnedAway: "Verification: turned away by staff",
  kickNoVerify: (after: string) => `Verification: didn't verify within ${after}`,
  kickMisses: "Verification: missed the check 6 times in a day",
  /**
   * Past Camel's app's limit on kicks and bans (kicks.ts, kickLimitWords), with camel's numbers when its refusal gave
   * them. The removal isn't tried again, so the log says what staff can do instead.
   */
  kickLimit: (numbers: { hour: string; day: string } | null) =>
    `This bot has used its kicks and bans for now.${numbers ? ` Bots on Camel's app can do ${numbers.hour} an hour and ${numbers.day} a day.` : ""} Staff can kick them by hand, or move the bot to its own app.`,

  raidTitle: "🚨 Raid mode is on",
  raidWaiting: (count: number) => `${count} ${they(count)} waiting for staff.`,
  raidChanges: {
    stricter: "Until it ends, everyone answers the question, and accounts under 7 days old wait for staff.",
    staff: "Until it ends, everyone waits for staff after the check.",
    pause: "Until it ends, nobody new gets in. Members coming back still do.",
  },
  raidEnds: (when: string) => `It ends by itself ${when} if things calm down.`,
  raidFalseAlarm: "If this was a rush of real people (a stream, a big post), turn it off and raise “Raid mode at” in /settings.",
  raidInvites: "Discord can pause invites too. It's in Server Settings > Invites.",
  endRaid: "End raid mode", keepRaid: "Keep it on for 2 hours", denyWaiting: "Deny everyone waiting",
  raidFromPresses: (count: number) => `${count} new accounts started verifying in 2 minutes.`,
  raidFromAnyAge: (count: number) => `${count} accounts started verifying in 2 minutes.`,
  raidFromJoins: (count: number) => `${count} people joined in a minute.`,
  raidByStaff: (name: string) => `${name} turned it on.`,
  raidOff: (waiting: number) => `Raid mode is off. ${waiting} ${waiting === 1 ? "person is" : "people are"} waiting for staff.`,
  raidOffQuiet: (minutes: number) => `Raid mode ended by itself after ${minutes} quiet minutes.`,
  raidOnUntil: (until: string) => `Raid mode is on until ${until}.`,
  raidIsOff: "Raid mode is off.",
  raidBadLength: "Type how long, like 1h or 2h 30m (5 minutes to 24 hours).",
  raidNowhere: "Raid mode is on, but there's no staff or log channel to say so.",

  setupTitle: "Set up verification",
  setupIntro: "New members will press Verify before they see the rest of the server. This takes about two minutes.\nRun this in the channel where the Verify button should go, like #verify.",
  step1: "**1. The button.** A Verified role, and the Verify button in this channel.",
  step1Channels: "**1. The button.** A Verified role, and a #verify channel with the Verify button.",
  step1Done: (role: string, channel: string) => `**1. The button.** ${role}, and the Verify button in ${channel}.`,
  setUpHere: "Set up here", makeVerify: "Make #verify", useThis: "Use this channel", postAgain: "Post it again",
  rolePicker: "Or use a role you already have",
  step2: "**2. Hide the rest.** People who haven't verified should see only this channel.",
  showMe: "Show me how",
  step3: "**3. Staff.** Where staff let people in and get raid alerts.",
  staffPicker: "Pick the staff channel",
  setupFoot: "Then press Verify yourself to see what new members see. More in /settings > Verification.",
  seesJoins: "The bot sees people join.",
  noJoins: "The bot can't see people join on this app right now. Verification works anyway, because people press Verify. Only a few extras need it (in /settings > Verification).",
  noStaffRoles: "Staff roles (who may let people in) are set in /settings > General. Until then, only the server's owner can.",
  writeRules: "Write your rules in /welcome setup.",
  roleMade: (role: string) => `Made ${role}, with View Channels on.`,
  roleExisting: (role: string) => `Members who already have ${role} count as verified.`,
  roleTest: (role: string) => `Gave you ${role} as a test. It worked.`,
  roleOrder: (role: string) => `My role is above ${role}, so I can give it.`,
  testRefused: (role: string) => `I couldn't give you ${role}. In Server Settings > Roles, drag the bot's role above ${role}, and check it has Manage Roles.`,
  panelPosted: "Posted the Verify button here.",
  panelAlready: "The Verify button is already here.",
  /** I've done it, when Discord said wait before the check: nothing is ticked yet. */
  cantCheckNow: "I couldn't check the channels just now. Press it again to check.",
  panelRefused: "I couldn't post the Verify button here. Add the bot to this channel, then press the button again.",
  notYourSetup: "This setup card is someone else's. Run setup to get your own.",
  setupNeedsManager: "You need Manage Server to use this setup card. Ask someone who has it.",
  /** The checklist couldn't be shown again after a step (the step is kept). */
  setupSaved: "Done. I couldn't show the setup card again just now, but nothing needs doing twice. Run setup again to see where things are.",
  /** Step 1 stopped partway (Discord didn't answer); what it did is kept, so the next press goes on from there. */
  setupStopped: "Discord didn't answer in time, so I stopped there. Press it again to go on. Nothing is made twice.",
  needManageChannels: (setup: string) => `I need Manage Channels to make #verify. You can make it yourself and run /${setup} there.`,
  verifyTopic: "Press Verify to get in.",

  hideTitle: "Hide the rest of the server",
  hideSteps: (verify: string) => [
    "Do these in Discord, in this order. It takes about a minute.",
    `1. In ${verify}, open Edit Channel > Permissions > @everyone. Turn on View Channel. Turn off Send Messages. Leave Send Messages in Threads on.`,
    "2. Open Server Settings > Roles > @everyone. Turn off View Channels.",
    "3. For channels everyone should still see, like #rules, open their permissions too. Turn on View Channel for @everyone.",
    `To check, open Server Settings > Roles, pick @everyone, and use View Server As Role. You should see only ${verify} and the channels from step 3. If you skip step 2, people can see everything before they verify.`,
  ].join("\n"),
  hideNotes: (role: string) => [
    `-# ${role} has View Channels on, so people who pass see the rest. Private channels like #staff stay private.`,
    "-# A role that has View Channels opens the server too. Don't give one out on joining or from a role menu.",
  ].join("\n"),
  tellMembers: "-# Members already here with no other role will see only #verify until they press Verify once. Tell them first.",
  doneIt: "I've done it", headsUp: "Copy a heads-up for members", headsUpShort: "Copy a heads-up",
  headsUpText: "We've added verification to keep out spam accounts. If the server looks empty, open #verify and press Verify. If you were here before, it's one tap.",
  giveAll: (role: string) => `Give ${role} to everyone already here first`,
  giveAllWhy: "Do this before step 2, so nobody here loses sight of the server.",
  giveProgress: (done: number, total: number, minutes: number) => `Given to ${done} of ${total}. About ${minutes} ${minutes === 1 ? "minute" : "minutes"} left.`,
  everyoneSees: "@everyone still has View Channels on, so people who haven't verified can see the server. Turn it off in Server Settings > Roles > @everyone, unless you hid each channel yourself.",
  roleCantView: (role: string) => `${role} can't see the server, so people who pass won't see it either. In Server Settings > Roles, turn on View Channels for ${role}.`,
  verifyHidden: (verify: string) => `People who haven't verified can't see ${verify}, so the server looks empty to them. In ${verify}, open Edit Channel > Permissions > @everyone and turn on View Channel.`,
  grew: (count: number, days: number, verify: string) => `The server grew by ${count} in ${days} days, but nobody pressed Verify. People who haven't verified may not be able to see ${verify}. Check it with View Server As Role on @everyone.`,

  channelsReady: (verify: string) => [
    `${verify} is ready. One step is left that only you can do.`,
    "1. Open Server Settings > Roles > @everyone. Turn off View Channels.",
    "Pick the channels everyone should still see, like #rules, and the bot opens them.",
    "To check, use View Server As Role on @everyone in the same screen.",
  ].join("\n"),
  onboarding: "Discord's Onboarding needs a few channels open to everyone. Keep those open.",
  keepOpen: "Keep these open to everyone", hideInstead: "Hide picked channels instead",
  opening: (count: number) => `Opening ${count} ${count === 1 ? "channel" : "channels"} to everyone. It takes about a minute.`,
  hidePickTitle: "Hide channels until people verify",
  hidePickText: "Pick up to 25 channels or categories to hide from people who haven't verified.",
  hidePreviewTitle: "Hide these until people verify?",
  hidePreview: (count: number, list: string) => `These ${count} will be hidden from people who haven't verified: ${list}.`,
  hidePrivate: (list: string) => `These are private already and stay as they are: ${list}.`,
  hideCategories: "Channels inside a category that don't follow its permissions need picking too.",
  hideThem: "Hide them", undo: "Undo",
  hiding: (count: number) => `Hiding ${count} ${count === 1 ? "channel" : "channels"}. It takes about a minute.`,
  undoing: (count: number) => `Putting back ${count} ${count === 1 ? "change" : "changes"}. It takes about a minute.`,
  nothingToUndo: "There's nothing to undo.",

  pageNotSetUp: (setup: string) => `Not set up yet. Run /${setup} in the channel where the Verify button should go.`,
  pageWeek: (verified: number, waited: number, missed: number) => `This week: ${verified} verified, ${waited} waited for staff, ${missed} missed.`,
  pageWaiting: (count: number) => `${count} waiting for staff now.`,
  pageNeverVerified: (count: number) => `Joined in the last 7 days but never verified: ${count}.`,
  noStaffChannel: (count: number) => `${count} ${count === 1 ? "person is" : "people are"} waiting for staff, and no staff channel is set.`,
  panelGone: (setup: string) => `The bot couldn't change the Verify button's message. Run /${setup} and press Post it again.`,
  roleProblem: (role: string) => `The bot couldn't give ${role}. In Server Settings > Roles, drag the bot's role above it, and check the bot has Manage Roles.`,
  roleTooStrong: (role: string) => `${role} can manage the server or ban people. People who pass would get that too. Choose a role that only opens the server.`,
  roleManaged: (role: string) => `${role} is managed by an integration, so nobody can give it. Choose another role.`,
  roleIsStaff: (role: string) => `${role} is a staff role here. Choose a role that only opens the server.`,
  /**
   * General's staff roles include a role verification gives (/settings can save that, so settingsChanged says it as a
   * problem until they no longer overlap). `which` is "the Verified role", "an Also give role" or "the Unverified role".
   */
  overlap: { verifiedRole: "the Verified role", alsoGive: "an Also give role", unverifiedRole: "the Unverified role" },
  recheckFixed: "Staff roles and the roles verification gives no longer overlap.",
  /** Core's own words for a Recheck with nothing to resume. */
  recheckLater: "Cleared: the bot tries again next time.",
  staffOverlap: (which: string) => `Staff roles include ${which}, so ${staffToo(which, false)}. Pick other staff roles in /settings under General.`,
  roleStaffPowers: (role: string) => `${role} gives staff powers, like kicking, timeouts, or managing messages, roles or channels. People who pass would get that too. Choose a role that only opens the server.`,
};

const and = (words: readonly string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`);
const people = (count: number) => `${number(count)} ${count === 1 ? "person" : "people"}`;

/**
 * The dashboard's words (page.tsx, dashboard.ts): every sentence a handler sends to the page, in the cards' voice. The
 * page's fixed labels are in page.tsx. No Discord markup here: names come in plain, ages and lengths written already
 * ("5 hours"), commands as people type them ("verify pending").
 */
export const PAGE = {
  setup: (setup: string) => `Not set up yet. Run /${setup} in Discord, in the channel where the Verify button should go.`,
  /** A server set up before that lost a part: what's missing, and the next step. */
  stopped: {
    role: (setup: string) => `Verification has stopped. It has no Verified role. Pick one in Settings under Roles, or run /${setup} in Discord.`,
    panel: (setup: string) => `The Verify button isn't posted, so nobody new can verify. Run /${setup} in Discord, in the channel where it should go.`,
  },
  /** A new server's page, before the module's tables exist: the same steps, without the command as this bot names it. */
  setupNew: "Not set up yet. In Discord, run the bot's verification setup command in the channel where the Verify button should go.",
  help: (pending: string, lookup: string) => `Staff without Manage Server use the cards, /${pending} and /${lookup}.`,
  helpNew: "Staff without Manage Server use the cards and the bot's verification commands in Discord.",
  oldest: (wait: string) => `Longest wait ${wait}`,
  never: (count: number) => `${people(count)} joined in the last 7 days and never pressed Verify.`,

  /** "5 minutes ago", or "just now" under a minute: `span` never says less than a minute. */
  ago: (span: string | null) => (span ? `${span} ago` : "just now"),
  raidStarted: (ago: string, reason: string) => `Started ${ago}.${reason ? ` ${reason}` : ""}`,
  raidEnds: (left: string) => `It ends by itself in ${left} if things calm down.`,
  denyAllTitle: (count: number) => (count === 1 ? "Deny the one person waiting?" : `Deny all ${number(count)} waiting?`),
  denyAllLabel: (count: number) => (count === 1 ? "Deny the one person waiting" : `Deny all ${number(count)} waiting`),
  denyAllLine: (reason: string) => `They'll be told “${reason}” Anyone who starts waiting after you opened this keeps waiting.`,
  quietHint: (at: number) => `Raid mode turns on by itself at ${at}.`,
  quietManual: "Raid mode at is 0, so raid mode only turns on when staff turn it on.",

  account: (made: string, joined: string | null) => `Account made ${made} ago.${joined ? ` Joined ${joined} ago.` : ""}`,
  /** Activity's Details, for an account under 30 days old when it happened (the raid rule's new account). */
  youngAccount: (age: string) => `New account, ${age} old.`,
  why: (reasons: string) => TEXT.reviewWhy(reasons),
  roblox: (name: string, rank: string | null) => `Their Roblox account is ${name}${rank ? `, ${rank}` : ""}.`,
  minecraft: (name: string, edition: string) => `${name} (${edition}, claimed)`,
  question: (question: string) => `They were asked “${question}”`,
  misses: (count: number) => `Missed ${count} ${count === 1 ? "time" : "times"} in the last 24 hours`,
  /**
   * Where the misses were, after `misses`: known from their open step while they're part-way (a day at most), for this
   * try's misses. All of them ("…, both at the emoji."), the last few ("… The last 2 were at the emoji."), or not known.
   */
  missesAt: {
    emoji: "at the emoji", question: "at the question",
    all: (count: number, where: string) => `, ${count === 1 ? "" : count === 2 ? "both " : "all "}${where}.`,
    last: (count: number, where: string) => `. ${count === 1 ? "The last one was" : `The last ${count} were`} ${where}.`,
    mixedAll: (emoji: number, question: number) => `, ${emoji} at the emoji and ${question} at the question.`,
    mixedLast: (count: number, emoji: number, question: number) => `. Of the last ${count}, ${emoji} ${emoji === 1 ? "was" : "were"} at the emoji and ${question} at the question.`,
    unknown: ". Which step is kept only while they're part-way, for a day at most.",
  },
  onBreak: (left: string) => `A break after too many misses. They can try again in ${left}.`,
  /** Deny's window when the bot can't remove anyone (no KICKS): how to do it. */
  removeHow: (moderation: boolean) => `Turning them away doesn't remove them from the server. To remove them, right-click their name in Discord and pick Kick${moderation ? ", or use the bot's moderation commands" : ""}.`,
  denials: (count: number) => `Turned away ${count} times.`,
  /** Waiting's row, for someone staff turned away before. */
  denialsBefore: (count: number) => (count === 1 ? "Turned away once before." : `Turned away ${count} times before.`),
  someone: "someone",
  staffMember: "a staff member",
  you: "you",
  unknown: "Unknown member",
  /** Activity's row for someone who joined and has no record (the bot keeps no name for them). */
  joined: "Someone who joined",
  /** The Verify panel's preview on a new server, before the bot has read the server's name. */
  yourServer: "your server",
  staffRoles: "Staff roles",
  /** The module's own problems that the page can fix: the panel's message, and staff roles that overlap (TEXT.staffOverlap). */
  problemPanel: (setup: string) => `The bot couldn't change the Verify button's message. Press Post the Verify button again in Settings, or run /${setup} in Discord.`,
  problemStaff: (which: string) => `Staff roles include ${which}, so ${staffToo(which, false)}. Pick other staff roles in Settings, under Staff.`,
  problemPost: "Discord refused the bot's message in the channel. Check the bot's permissions there, or pick another channel in Settings.",
  /** A refused post's problem line by core's kind, in the page's words (core's own name the channel with a colon join). */
  problemKind: {
    not_added: "The bot isn't added to the channel. Add it there, or pick another channel in Settings.",
    no_permission: "The bot can't post in the channel. Give its role Send Messages and Embed Links there.",
    no_access: "The bot can't see the channel. Give its role View Channel there.",
    gone: "The channel was deleted. Pick another one in Settings.",
  } as Record<string, string>,

  tag: { left: "Left" },
  /** What each kind of event is called in Activity and a member's last 30 days, and the What filter's first choice. */
  what: { all: "Everything", pass: "Got in", staff: "Waited for staff", miss: "Missed", start: "Pressed Verify", join: "Joined", kick: "Removed" },
  /** A member's last 30 days starts with staff's decision on them, from their record. */
  decision: { denied: "Turned away", removed: "Verification removed", letIn: "Let in" },
  byWho: (who: string) => `By ${who}.`,
  /**
   * Where someone stopped (their open step), and the Stopped at filter's choices. A step is kept a day, so with none
   * the row says why: "none" is between steps (under a day) or "old" (no longer kept).
   */
  step: { any: "Anywhere", emoji: "The emoji", question: "The question", agree: "The rules", roblox: "Linking Roblox", minecraft: "Their Minecraft name", break: "Break after misses", none: "Not known" },
  stepCell: { none: "Between steps", old: "Not kept past a day" },
  /** The same steps inside a sentence ("stopped at the emoji"). */
  stoppedAt: { emoji: "the emoji", question: "the question", agree: "the rules", roblox: "linking Roblox", minecraft: "their Minecraft name" } as Record<string, string>,
  by: {
    denied: (who: string) => `Turned away by ${who}.`, removed: (who: string) => `Verification removed by ${who}.`,
  },

  status: {
    /** Why they wait is the window's own line (why_line). */
    /** `wait` is null under a minute. Every `ago` is PAGE.ago's ("5 minutes ago", "just now"). */
    waiting: (wait: string | null) => (wait ? `Waiting for staff for ${wait}.` : "Started waiting for staff just now."),
    denied: (who: string, ago: string) => `Turned away by ${who} ${ago}.`,
    removed: TEXT.recordRemoved,
    verified: (ago: string, how: string) => `Verified ${ago}${how ? ` ${how}` : ""}.`,
    letIn: (who: string, ago: string) => `Let in by ${who} ${ago}.`,
    away: (who: string) => `Let in by ${who} while they were away. They get in with one tap when they come back.`,
    started: (ago: string) => `Pressed Verify ${ago} and didn't finish.`,
    stopped: (ago: string, at: string) => `Pressed Verify ${ago} and stopped at ${at}.`,
    onBreak: (ago: string) => `Pressed Verify ${ago} and missed too many times.`,
    startedOld: (ago: string) => `Pressed Verify ${ago}. Where they stopped isn't kept past a day.`,
    hasRole: "Has the Verified role.",
    none: "Hasn't pressed Verify.",
    notIn: "They aren't in the server.",
    left: (ago: string) => `They left the server ${ago}.`,
  },
  missing: {
    notStaff: "You can read this because you made or edit the bot. To act here, you need Manage Server in this server.",
    kick: "You need Kick Members to remove them from the server too.",
  },

  refusal: {
    staff: "Only verification staff can do that. Staff are people with a staff role or a moderator permission here.",
    timedOut: TEXT.timedOut,
    cantCheck: TEXT.cantCheck,
    kick: TEXT.needKick,
    own: TEXT.ownRecord,
    nothingToReset: "There's nothing to reset for them. Reload the page to see where they are.",
    letIn: (who: string) => `${who} already let them in.`,
    saidNo: (who: string) => `${who} already turned them away.`,
    notWaiting: "They aren't waiting for staff any more. Reload the page to see where they are.",
    notIn: "They aren't in the server any more.",
    verified: "They're verified already.",
    notVerified: "They aren't verified, so there's nothing to remove.",
    noLink: "They have no Minecraft name linked.",
    nobody: "Nobody is waiting for staff now.",
    raidOff: "Raid mode isn't on any more.",
    raidOn: "Raid mode is on already. Press Keep it on for 2 hours to make it longer.",
    length: "Pick a length from 5 minutes to 24 hours.",
    notSetUp: (setup: string) => `Verification isn't set up yet. Run /${setup} in Discord first.`,
    panel: "The bot couldn't post in the verify channel. Add the bot to that channel, then try again.",
    hidden: "This setting isn't used in this bot. Reload the page.",
    role: (why: "staff" | "managed" | "strong" | "powers", name: string | null) => {
      const role = name ? `The ${name} role` : "That role";
      return why === "staff" ? TEXT.roleIsStaff(role) : why === "managed" ? TEXT.roleManaged(role) : why === "powers" ? TEXT.roleStaffPowers(role) : TEXT.roleTooStrong(role);
    },
    /** A staff role that verification gives (security ruling 18): everyone who passes would be staff. */
    staffGiven: (which: string) => `Staff roles can't include ${which}, or ${staffToo(which, true)}. Pick staff roles of their own. Nothing was saved.`,
    staffRoles: "Those staff roles couldn't be saved. Reload the page and pick them again.",
    /** One of the roles verification gives is a staff role now: `which` is TEXT.overlap's. */
    isStaff: (which: string) => `${which.charAt(0).toUpperCase()}${which.slice(1)} is a staff role, so ${staffToo(which, true)}. Pick another role, or other staff roles under Staff. Nothing was saved.`,
    reload: "This page is out of date. Reload it and try again.",
    busy: "Discord didn't answer. Try again in a minute.",
  },
  done: {
    approved: "Approved. They get a ping in the verify channel.",
    queued: "Approved. Their roles are on the way, which can take a minute or two.",
    roleRefused: "Approved, but the bot couldn't give the Verified role. In Server Settings > Roles, drag the bot's role above it.",
    denied: "Turned away. They see your reason the next time they press Verify.",
    deniedRemoved: "Turned away and removed from the server.",
    deniedQueued: "Turned away. They're being removed from the server too.",
    /** Shorter than the card's, so the toast stays under 200 characters with the limit's words (`used`). */
    deniedNotRemoved: (used: string) => `Turned away, but not removed. ${used}`,
    deniedAll: (count: number, more: number, left: number) => `Turned away ${number(count)}.${more ? ` ${number(more)} more ${more === 1 ? "is" : "are"} still waiting. Press Deny all again.` : ""}${left ? ` ${people(left)} who started waiting since ${left === 1 ? "is" : "are"} still waiting.` : ""}`,
    verified: "Verified. They have the Verified role now.",
    verifyRefused: "The bot couldn't give the Verified role. In Server Settings > Roles, drag the bot's role above it.",
    removed: "Their verification is removed. They verify again from the start.",
    removedQueued: "Their verification is removed. Their roles are being taken, which can take a minute or two.",
    removedRefused: "They verify again from the start, but the bot couldn't take their roles. In Server Settings > Roles, drag the bot's role above them.",
    reset: "Reset. Their misses, breaks and any denial are cleared.",
    unlinked: "Their Minecraft name is unlinked.",
    raidOn: (left: string) => `Raid mode is on for ${left}.`,
    raidOff: "Raid mode is off.",
    raidKept: "Raid mode stays on for 2 more hours.",
    posted: "Posted the Verify button again in the verify channel.",
    saved: (labels: readonly string[]) => `Saved ${and(labels)}.`,
    nothing: "Nothing changed.",
  },
};
