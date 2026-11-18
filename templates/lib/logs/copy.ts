// Every text the server log shows. Plain words; {…} parts are filled in.
import { plural } from "../core/index.ts";

/** How long ago, in words: "2 days ago". */
export function agoWords(ms: number): string {
  const units: Array<[number, string]> = [[365 * 86_400_000, "year"], [30 * 86_400_000, "month"], [604_800_000, "week"], [86_400_000, "day"], [3_600_000, "hour"], [60_000, "minute"]];
  for (const [size, unit] of units) if (ms >= size) return `${plural(Math.floor(ms / size), unit)} ago`;
  return "just now";
}

/** A code block whose text can't close it, so mentions and links in it stay inert. */
export const quoted = (text: string) => `\`\`\`\n${(text || " ").replace(/```/g, "ˋˋˋ")}\n\`\`\``;

export const LOG = {
  deleted: "Message deleted", edited: "Message edited", bulk: (n: number, channel: string) => `${n} messages deleted in ${channel}`,
  goTo: (link: string) => `[Go to it](${link})`,
  joined: "Joined", left: "Left", joinLine: (who: string, made: number) => `${who} · account made ${agoWords(Date.now() - made)}`,
  roles: "Roles changed", staffTitle: (what: string) => `Member ${what.toLowerCase()}`, gave: (by: string, to: string, role: string) => `${by} gave ${to} **${role}**.`, took: (by: string, from: string, role: string) => `${by} took **${role}** from ${from}.`,
  staffAction: (what: string, who: string, by: string, reason: string | null) => `${what} in Discord. ${who}, by ${by}${reason ? `, who said '${reason}'` : ""}.`,
  server: (what: string, name: string, by: string) => `${what}. ${name}, by ${by}.`,
  someone: "someone",
  // A test entry from the dashboard: who sent it, and what posts in that channel.
  test: "Test entry",
  testLine: (by: string, rest: string) => `${by} sent this from the dashboard. ${rest}`,
  gets: (groups: readonly string[]) => `This channel gets ${groups.length > 1 ? `${groups.slice(0, -1).join(", ")}, and ${groups[groups.length - 1]}` : groups[0]}.`,
  ownChannels: "Nothing else posts here now. Each kind that's on has its own channel.",
  allOff: "Nothing is logged now. Every kind is switched off.",
  group: { messages: "deleted and edited messages", joins: "joins and leaves", roles: "role changes and staff actions", server: "server changes" },
  // /settings' Recheck on a log channel's problem: it posts what waited, as the dashboard's Post them now does.
  recheck: {
    posted: (n: number, left: number) => `Posted ${plural(n, "waiting entry", "waiting entries")}.${left ? ` ${plural(left, "entry is", "entries are")} still waiting.` : ""}`,
    still: "It still can't post there. Fix what the problem says, then press Recheck again.",
    busy: "Discord asked the bot to wait, so the waiting entries post in a minute.",
    dropped: "Discord refused the waiting entries as they were written, so they were dropped.",
    none: "Cleared. The next entry tries again.",
  },
};

/** Staff's own actions in Discord, by audit action. */
export const STAFF_ACTIONS: Readonly<Record<string, string>> = { ban: "Banned", kick: "Kicked", unban: "Unbanned" };
/** Server changes, by audit action. */
export const SERVER_CHANGES: Readonly<Record<string, string>> = {
  channelCreate: "Channel created", channelDelete: "Channel deleted", channelUpdate: "Channel changed", roleCreate: "Role created", roleDelete: "Role deleted",
  roleUpdate: "Role changed", permissionCreate: "Permissions changed", permissionUpdate: "Permissions changed", permissionDelete: "Permissions changed",
  webhookCreate: "Webhook made", botAdd: "Bot added", serverUpdate: "Server changed",
};

/** Each group as the dashboard's sentences name it, and each channel the log posts in (by core.post's purpose). */
const GROUP_NAMES = { messages: "Deleted and edited messages", joins: "Joins and leaves", roles: "Role changes and staff actions", server: "Server changes" } as const;
const WHERE: Readonly<Record<string, string>> = {
  log: "the server log", "log-messages": "the channel for messages", "log-joins": "the channel for joins and leaves",
  "log-roles": "the channel for roles and staff actions", "log-server": "the channel for server changes",
};
const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const where = (purpose: string) => WHERE[purpose] ?? WHERE.log!;

/**
 * The dashboard's words (dashboard.ts; page.tsx keeps its fixed labels). Plain and short, as the log's own. The page
 * never shows what a deleted message said or a staff reason: those stay in the log channel.
 */
export const PAGE = {
  unset: "There's no log channel, so nothing is logged. Pick one to start.",
  waiting: (n: number, ago: string) => `${plural(n, "entry is", "entries are")} waiting to post. The oldest is from ${ago}. Entries that can't post within an hour are dropped.`,
  keepModeration: "With moderation in the bot, its own Keep message text for is used. A message deleted or edited after that time isn't logged. Change it in /settings, under Moderation.",
  /**
   * Sample data for the previews. The viewer is the one who acts (they wrote, joined, gave the role, made the channel);
   * `member` is the other person, a plain name, so no sample has the viewer acting on themselves.
   */
  sample: { deleted: "See you all at game night on Friday!", before: "Game night starts at 8", after: "Game night starts at 9", channel: "#general", role: "Event host", reason: "Spamming invites", timedOut: "Timed out", channelName: "announcements", member: "Sam" },

  switched: { logDeletes: "Deleted messages", logEdits: "Edited messages", logRoles: "Role changes and staff actions", logServer: "Server changes" } as Readonly<Record<string, string>>,
  on: (what: string, live: boolean) => live ? `${what} are logged now.` : `${what} are on. Nothing is logged until you pick a log channel.`,
  off: (what: string) => `${what} aren't logged now.`,
  logStarted: "The log is on. Entries post in the channel you picked.",
  logMoved: "Saved. Entries post in the new channel from now on.",
  saved: (group: keyof typeof GROUP_NAMES, own: boolean) => `Saved. ${GROUP_NAMES[group]} post in ${own ? "their own channel" : "the server log"}.`,
  savedOff: "Saved. Joins and leaves aren't logged now.",
  /** The joins choice saved on its own (its Post in is a form of its own, shown while joins are on). */
  joinsSaved: (choice: "new" | "all", live: boolean) => !live ? "Saved. Nothing is logged until you pick a log channel."
    : choice === "all" ? "Saved. Every join and leave is logged now." : "Saved. Joins of new accounts are logged now.",
  nothing: "Nothing changed.",
  stopped: "The log is off. Nothing is logged until you pick a log channel again.",
  posted: (n: number) => `Posted ${plural(n, "entry", "entries")}.`,
  postedMore: (n: number) => `Posted ${plural(n, "entry", "entries")}. The rest follow in a moment.`,
  postedSome: (n: number, left: number, why: string) => `Posted ${plural(n, "entry", "entries")}. ${plural(left, "is", "are")} still waiting. ${why}`,
  nothingWaiting: "Nothing is waiting to post.",
  droppedAll: "Nothing could post. Discord refused those entries as they were written, so they were dropped.",
  testSent: (n: number) => n === 1 ? "Sent a test entry to the server log." : `Sent a test entry to each of the ${n} log channels.`,
  testSome: (sent: number, total: number, why: string) => `Sent a test entry to ${sent} of the ${total} log channels. ${why}`,
  testWait: (seconds: number) => `A test entry went out less than a minute ago. You can send another in ${plural(seconds, "second")}.`,
  /** Why a channel the log posts in refused, by core.post's problem: what to do next. */
  why(problem: string, purpose: string): string {
    const there = where(purpose);
    switch (problem) {
      case "not_added": return `The bot isn't added to ${there}. Add it there, or pick another channel.`;
      case "no_permission": return `The bot can't post in ${there}. Give its role Send Messages and Embed Links there.`;
      case "no_access": return `The bot can't see ${there}. Give its role View Channel there.`;
      case "gone": return `${upper(there)} was deleted. Pick another channel.`;
      default: return `Discord refused the entries in ${there}. Check the bot's permissions there, then try again.`;
    }
  },

  refusal: {
    reload: "This page is out of date. Reload it and try again.",
    noLog: "There's no log channel yet. Pick one first.",
    pickChannel: "Pick a channel for them, or post them in the server log.",
    pickLog: "Pick a channel for the server log.",
    busy: "Discord asked the bot to wait. Try again in a minute.",
    alreadyOff: "The log is already off.",
    keepModeration: "With moderation in the bot, its own Keep message text for is used. Change it in /settings, under Moderation.",
    /** A channel the server doesn't have, the bot can't see, or of another kind (core.checkSettingIn). */
    channel: "The bot can't find that channel in this server. Pick another and save again.",
    channels: "The bot can't find one of those channels in this server. Pick others and save again.",
    keep: (from: string, to: string) => `Keep message text for goes from ${from} to ${to}. Pick another time and save again.`,
  },
};
