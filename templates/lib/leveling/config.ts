// Copy and code limits. Server choices and defaults are in settings.ts.
export const MAX_XP = 10_000_000;
export const MAX_REWARDS = 50;
export const DIRECT_ROLES = 5;
export const WALK_ROLES_A_RUN = 20;
export const WALK_READS_A_RUN = 150;
export const RESET_BATCH = 20_000;
export const RESET_BATCHES_A_RUN = 3;
export const ROLES_FRESH_MS = 15 * 60_000;
export const HEAL_MS = 60_000;
export const RAID_WAIT_MS = 5 * 60_000;
export const WALK_MS = 60_000;
export const WALK_START_MS = 1_000;
export const MIN_CALLS_LEFT = 100;
export const MIN_TIME_LEFT_MS = 16_000;
/** How long a reward role Discord refused is skipped, never asked again. Nothing clears it sooner: not Check reward roles, /settings' Recheck or a change of that reward. */
export const REFUSED_MS = 10 * 60_000;
/** The page's gap between one person's XP changes, Check reward roles or reward changes. */
export const PRESS_GAP_MS = 3_000;
export const PAGE_SIZE = 10;
export const POWERS: readonly string[] = ["administrator", "manageServer", "manageRoles", "manageChannels", "manageMessages", "kick", "ban", "timeout", "mentionEveryone", "manageNicknames", "manageThreads"];

export const TEXT = {
  noGuildXp: "XP is kept per server. Use this in one.",
  noGuildRewards: "Rewards are per server. Use this in one.",
  noGuildLevels: "Levels are kept per server. Use this in one.",
  pickMember: "Pick a member. Reset with nobody picked resets everyone.",
  botsNoXp: "Bots don't earn XP.",
  badAmount: "Type a whole number from 0 to {max}.",
  xpResult: "{user} now has {xp} XP. That's level {level}.",
  resetTitle: "Reset everyone's XP?",
  resetText: "Every member of this server goes back to level 0, and reward roles are taken back a few each minute. This can't be undone.",
  resetDoneTitle: "XP reset",
  resetDone: "{members} back to level 0.",
  resetGoing: "{members} are going back to level 0 over the next few minutes.",
  resetRoles: "Reward roles come off about {rate} a minute.",
  nobodyToReset: "Nobody had XP to reset.",
  onlyManageServer: "Only people with Manage Server can do this.",
  badLevel: "Pick a level from 1 to 1,000.",
  everyoneRole: "Everyone already has that role. Pick another one.",
  rewardTaken: "{role} is already the reward for level {level}. Remove it there first.",
  tooManyRewards: "A server can have {max} role rewards. Remove one first.",
  belowYours: "You can only pick roles below your own highest role.",
  managedRole: "{role} belongs to Discord or a bot. Nobody can give it, so pick another role.",
  aboveBot: "{role} isn't below the bot's role, so the bot can't give it. Move the bot's role above it in Server Settings, or pick a lower role.",
  powersRole: "{role} has staff powers, so chatting shouldn't earn it. Pick another role.",
  staffRole: "{role} is a staff role, so chatting shouldn't earn it. Pick another role.",
  verifiedRole: "{role} is the Verified role, so chatting shouldn't earn it. Pick another role.",
  busy: "Discord is busy. Try again in a moment.",
  rewardSet: "Members reaching level {level} get {role}. Keep my role above {role} in Server Settings > Roles, or I can't give it.",
  rewardCleared: "Level {level} gives no role now.",
  rewardWalk: "Members already past that level are updated at about {rate} roles a minute.",
  cantGive: "I couldn't give {role}. Make sure I have Manage Roles, and move my role above {role} in Server Settings > Roles.",
  cantTake: "I couldn't take back {role}. Make sure I have Manage Roles, and move my role above {role} in Server Settings > Roles.",
  rewardGone: "The role for level {level} was deleted, so that level gives no role now.",
  panelTitle: "**Role rewards**",
  panelHowTo: "-# Set them with `/{command}`.",
  panelNone: "None yet.",
  panelMore: "and {count} more",
  panelChannels: "XP counts only in channels the bot is in. To see every message, the bot must be in all channels. Pick All channels on its page at bots.camelai.com.",
  noXpYet: "Chatting in this server earns it.",
  nextReward: "Next reward: **{name}** at level {level}.",
  ignoredHelp: "Messages here earn nothing (a spam or bot channel). Threads in those channels still earn XP.",
  roleMissing: "That role is gone. Pick another one.",
  // Existing copy, kept here so changing the words needs only this file.
  recheckPost: "Cleared. The bot tries again next time.",
  recheckWalk: "Checking members now, about {rate} role changes a minute.",
  // Added to recheckWalk while a reward role is marked (rewards.ts's roleRun): Recheck never clears a mark.
  recheckMarked: "A role Discord refused in the last 10 minutes is tried again after that.",
  belowYoursOld: "That reward is a role above your own highest role, so you can't change it.",
  title: "Leveling", description: "XP for chatting, levels, role rewards and a leaderboard.",
  resetButton: "Reset everyone", thatMember: "That member", member: "member",
  noRank: "No XP yet", noBoard: "Nobody has XP yet", boardTitle: "Leaderboard",
  rank: "**Level {level}** · Rank #{rank}", totalXp: "-# {xp} XP in all",
  progress: "{bar} {into} / {needed} XP", boardLine: "**{place}.** {name} · Level {level} · {xp} XP",
  memberName: "Member …{id}", boardFooter: "{members} with XP", panelReward: "Level {level}: {role}",
  giveReason: "Leveling: level reward", takeReason: "Leveling: reward no longer earned",
  commands: {
    rank: "Your level and XP, or a member's", member: "Whose rank", leaderboard: "The server's top members by XP",
    xp: "Give, take, set or reset a member's XP", action: "What to do", give: "Give", take: "Take", set: "Set", reset: "Reset",
    who: "Who. With Reset, leave empty for everyone.", amount: "How much XP",
    reward: "Give a role at a level. Leave the role empty to remove it.", level: "The level", role: "The role it gives",
  },
  settings: {
    announce: "Level-up messages", announceHelp: "Say so when someone reaches a new level.",
    announceLevels: "Which levels get a message", every: "Every level", five: "Every 5 levels", rewards: "Only levels with a reward role",
    message: "Level-up message", messageDefault: "🎉 {user} reached **level {level}**!", messageHelp: "{user} mentions them, {name} is their name, {level} the new level.",
    cooldown: "XP cooldown", cooldownHelp: "After earning XP, how long until a message earns more.",
    xpMin: "Least XP a message", xpMax: "Most XP a message", channel: "Level-up channel", channelEmpty: "Where they leveled up",
    channelHelp: "Where level-up messages go. The bot must be added there.", rewardMode: "Reward roles kept",
    stack: "Every reward role earned", replace: "Only the highest reward role",
    bonusRoles: "Bonus XP roles", bonusHelp: "Members with one of these earn more XP (server boosters, say).",
    multiplier: "Bonus XP multiplier", multiplierHelp: "Bonus roles earn this many times the XP.",
    ignoredChannels: "No-XP channels", ignoredRoles: "No-XP roles", ignoredRolesHelp: "Members with one of these earn nothing.",
  },
} as const;

export const say = (text: string, values: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match));

/**
 * The dashboard's words (page.tsx shows them through dashboard.ts), in the cards' voice. Names, never mentions: a page
 * shows no Discord markup (the Rewards table's role cell alone is a role mention, which the page draws as Discord does).
 * Where a card's sentence holds no mention, the page says the card's own (TEXT).
 */
export const PAGE = {
  noXp: `${TEXT.noRank}. ${TEXT.noXpYet}`,
  rankOf: "of {members}",
  progress: "{xp} XP to level {next}",
  // Markdown: the role's name in bold, escaped (the page's Text shows it as markdown).
  nextReward: "The next reward is **{name}**, at level {level}.",
  nextRewardUnnamed: "The next reward is at level {level}.",
  reached: "Reached",
  toGo: "{levels} to go",
  // A board row's name when it is the viewer's.
  you: "{name} (you)",
  // A reward's Change window (markdown: the role is its mention, drawn as Discord draws it).
  changeLine: "It gives {role} now. {members} reached level {level}.",
  stack: "Members keep every reward role they reach.",
  replace: "Members keep only their highest reward role.",
  // How XP is earned, from the server's settings.
  earns: "Each message earns {xp} XP, at most once {every}.",
  earnsAlways: "Each message earns {xp} XP.",
  bonus: "Members with a bonus role earn {times} times as much.",
  ignoredChannels: "Messages in some channels earn none.",
  ignoredRoles: "Members with some roles earn none.",
  channels: "XP counts only in channels the bot is in. To count every message, pick All channels on the bot's page (only the bot's owner can).",
  announceOff: "Level-up messages are off. Nobody is told when they reach a new level.",
  // The Rewards tab, for staff.
  needRoles: "Changing rewards takes Manage Roles as well as Manage Server.",
  cantCheck: "Couldn't check your permissions. Reload in a minute.",
  full: "A server can have {max} role rewards. Remove one to add another.",
  walking: "Updating members' reward roles now, about {rate} role changes a minute.",
  zeroing: "Everyone's XP is going back to 0 now.",
  cleaning: "Finishing the XP reset.",
  held: "Reward roles are on hold. The bot couldn't give or take one. Move the bot's role above every reward role in Server Settings > Roles, then press Check reward roles.",
  recheckLine: "Moved the bot's role or changed a reward role? Check everyone's reward roles again.",
  // The XP tab, for staff.
  // The stat's own count first, then the people who left ("12 people who left keep theirs").
  resetCount: "{members} XP.",
  resetLeft: "{members} XP, and {left} who left {keep} theirs.",
  // The reset window's line: who it resets, those who left included.
  resetWho: "This resets {members} and {left} who left.",
  resetWhoAll: "This resets {members}.",
  resetWhoLeft: "This resets {left} who left.",
  noReset: "Nobody has XP to reset.",
  noXpRole: "They had a no-XP role at their last message, so it earned nothing.",
  bonusRole: "They had a bonus XP role at their last message.",
  // Done words and refusals.
  xpDone: "{name} now has {xp} XP. That's level {level}.",
  them: "They",
  rewardSet: "Level {level} gives {name} now.",
  rewardMoved: "{name} is the reward for level {level} now, not level {from}.",
  rewardCleared: TEXT.rewardCleared,
  rewardWalk: "Members past it are updated at about {rate} roles a minute.",
  keepAbove: "The bot's role must stay above it in Server Settings > Roles.",
  rewardTaken: "{name} is already the reward for level {level}. Remove it there first.",
  thatRole: "That role",
  rewardGone: "That level has no reward now.",
  changeGone: "That level has no reward now. Add it again with Add a reward.",
  saved: "Saved.",
  unchanged: "Nothing changed.",
  modeWalk: "Their reward roles are updated at about {rate} role changes a minute.",
  announceOn: "Level-up messages are on.",
  announceOffDone: "Level-up messages are off.",
  nothingToCheck: "There are no reward roles to check.",
  notIn: "They aren't in this server.",
  pickMember: "Pick a member.",
  pickRole: "Pick a role.",
  reload: "That didn't work. Reload the page and try again.",
  oneAtATime: "One at a time. Try again in a few seconds.",
} as const;
