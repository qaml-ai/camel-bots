// Announce's code defaults: the words people see (TEXT), the switches camel-builder flips, posts written in code,
// limits and timings. What a server's staff change themselves (channels, the post look, the ping role) is in
// settings.ts. `{name}` in a text is filled in when it's sent; translate the bot by translating TEXT.

/** Reminders by DM too (a `privately` option on remind). Adds `messages: true`: servers are asked for Manage Messages. */
export const DMS = false;
/** Posts may ping a role (the Ping a role setting), and role mentions in a post ping. Adds `mentionRoles: true` (founder decision #16), which makes every module's role mentions ping. */
export const ROLE_PINGS = false;
/** Ping a role may be @everyone, and @everyone in a post pings. Adds `mentionEveryone: true`: servers are asked for Mention Everyone. */
export const EVERYONE = false;
/** Who may use post and posts (Discord hides them from others; admins change it in Server Settings > Integrations). [] lets everyone. */
export const HOSTS = ["manageMessages"] as const;
/** Read a reminder's time with AI when code can't (other languages), 100 characters at most. */
export const AI_TIMES = true;
/** "order" posts a post's variants in turn; "random" picks one each time. */
export const ROTATION: "order" | "random" = "order";
/** The time of a day given without one ("tomorrow", "nov 15"). */
export const DEFAULT_TIME = "09:00";

/**
 * Posts made from code, for "post a good morning at 8 every day in #general". The hourly sweep makes and updates them
 * (by `key`; one staff deleted stays deleted). `when` is written as in the form, read in the server's time zone;
 * `texts` are variants, one each time (with ROTATION).
 */
export const CODE_POSTS: ReadonlyArray<{ key: string; guild: string; channel: string; when: string; title?: string; text?: string; texts?: readonly string[]; picture?: string }> = [];

export const LIMITS = { posts: 100, memberReminders: 25, serverReminders: 2_000 } as const;
/** How late each may be and still go: a repeating post (or a quarter of its interval when shorter), a one-off post, and a reminder's "late" note. */
export const LATE = { repeating: 2 * 3_600_000, oneOff: 2 * 3_600_000, note: 5 * 60_000 } as const;
/** The waits between a refused post's tries; the third refusal pauses it (or gives up on a one-off). */
export const TRIES = [10 * 60_000, 3_600_000] as const;
/** New failure alerts a server gets in an hour; past that, one "More posts" line. */
export const ALERTS_PER_HOUR = 3;

export const TEXT = {
  // The composer (`post`)
  postsIn: "**Posts in** {channel} · **When** {when}", now: "now",
  repeats: " · **Repeats** {rule}",
  zoneLine: "-# {zone} time. On your own clock that's {clock}.",
  noZoneMember: "-# Times are in UTC because this server has no time zone yet. The server's owner sets it in /settings.",
  noZone: "-# Times are in UTC because this server has no time zone yet. Pick yours below. It becomes the server's time zone.",
  canPost: "✅ The bot can post in {channel}.",
  pingsList: "🔔 Pings the {count} on the ping list.", pingsNobody: "🔔 Nobody is on the ping list yet. Members join it with 🔔 Ping me for posts.",
  pingsRole: "📣 Pings the role set in /settings.",
  everyoneText: "-# @everyone and @here show, but don't notify anyone.",
  rolesPing: "-# Role mentions in the text ping those roles.", rolesQuiet: "-# Role mentions show as @role and don't notify anyone.",
  listStill: "-# People on the 🔔 ping list are pinged.",
  badPicture: "⚠️ The picture link must be a web address that starts with https.",
  badText: "Write a message with 1 to 3,000 characters.",
  variantsTip: "-# Tip. To post something different each time, put a line with only --- between the messages.",
  variantsShown: "-# Message 1 of {count} shown. Each post uses the next one, then starts again.",
  discordPicture: "⚠️ That picture is a Discord file link, which stops working after a day. Use a link from somewhere else, or post it now.",
  elsewhere: "Post somewhere else", pickZone: "Pick your time zone",
  schedule: "Schedule it", postNow: "Post now", checkAgain: "Check again", change: "Change", cancel: "Cancel", copy: "Copy the text",
  makeIt: "Make it {time}", oneWeekLater: "One week later", pingList: "🔔 Ping list: {state}", pingRole: "📣 Role ping: {state}", on: "On", off: "Off",
  posted: "✅ Posted in {channel}. [Jump to it]({link})\n-# To pin it, or publish it to servers that follow this channel, do that on the message.",
  scheduled: "✅ Scheduled. Post #{id} goes out in {channel} {when}. Change it any time with `{posts}`.",
  notPosted: "Not posted. Nothing was saved.",
  expired: "This draft has expired. Start again with `{post}`.",
  newer: "You started a newer post, so this one was dropped. Use the newest one.",
  copied: "Here's the text. Copy it, change it, then press Change and paste it in.",
  unclear: "I couldn't tell when that is. Try something like “in 2 hours”, “fri 6pm” or “every monday 9am”.",
  past: "That time has already passed. Did you mean {when}?", yesThat: "Yes, that",
  pastType: "That time has already passed. Did you mean {when}? Type it that way to use it.",
  month: "Write the month as a word, like “Nov 12”, so the day and month don't get mixed up.",
  farPost: "Posts can be scheduled up to a year ahead.",
  oftenPost: "A repeating post can go out once an hour at most.",
  tooManyPosts: "This server has 100 posts already. Delete one with `{posts}` first.",
  pausedNotice: "⚠️ {count} paused. Open `{posts}` to fix it.",
  // The posts list and a post's card
  postsTitle: "Posts", scheduledHeading: "**Scheduled**", sentHeading: "**Sent in the last 30 days**",
  noPosts: "No posts yet. Write one with `{post}`.", pickPost: "Pick a post to change it", back: "◀ Back",
  listNext: "next {when}", listPaused: "Paused. {reason}", listPausedHand: "Paused.",
  postLine: "**Post #{id}** · {rule}", postRepeat: "🔁 {rule}, {zone} time · next {when}", postRepeatPaused: "🔁 {rule}, {zone} time", postOnce: "🕒 {when}",
  madeBy: "Posts in {channel}. Made by {author} {made}.{posted}", postedTimes: " Posted {count}, last {last}.", changedBy: " Changed by {who} {when}.",
  pausedReason: "⏸️ Paused {when}. {reason}", failedReason: "⚠️ Didn't go out {when}. {reason}",
  pausedHand: "⏸️ Paused {when}. It won't post until someone presses Resume.",
  missedCard: "⚠️ Missed {when}. The bot couldn't run then, so it wasn't posted late.",
  gaveUp: "This post has stopped trying. Use Post now in {posts} to send it.",
  missedNote: "-# Missed {when}. The bot couldn't run then.",
  pause: "Pause", resume: "Resume", del: "Delete", editMessage: "Edit the message", deleteMessage: "Delete the message", postAgain: "Post again", remove: "Remove from list",
  notAddedHere: "-# The bot isn't added to {channel}. Edit or delete this message by running `{posts}` in {channel}.",
  confirmDelete: "Delete post #{id}? It won't post again. Messages it already posted stay.", deleteIt: "Delete it", keepIt: "Keep it",
  codePost: "-# This post is set in the bot's code. The bot's owner changes its words and time with camel-builder.",
  paused: "Paused. It won't post until you press Resume.", resumed: "Resumed. Next post {when}.",
  sendNote: "-# If the bot still can't send there, it pauses again and tells you.",
  deleted: "Deleted.", messageGone: "That message was deleted, so there's nothing to edit.",
  timeNotUsed: "That post was sent already, so the time wasn't used. Use Post again for a new one.",
  // The channel check
  notAdded: "⚠️ The bot isn't added to {channel}. Someone who manages the server adds it there with /camel add, or on the bot's page on camelBots. Then press Check again.",
  noAccess: "⚠️ The bot can't see {channel}. Give its role View Channel there, then press Check again.",
  channelGone: "⚠️ That channel was deleted. Pick another one.",
  checkLater: "-# The bot couldn't check {channel} just now. Try again in a minute.",
  checkRetry: "-# The bot couldn't check {channel} just now. It tries again in a minute.",
  busyLater: "Discord is busy. The bot tries again in a minute.",
  checkBusy: "-# The bot couldn't check {channel} just now. Press Check again in a minute.",
  // Alerts to staff when a post fails
  alertFirst: "⚠️ {author} Post #{id} (“{name}”) didn't go out in {channel}. {reason} It tries again {when}.",
  alertSecond: "⚠️ {author} Post #{id} (“{name}”) didn't go out in {channel}. {reason} It tries once more {when}.",
  alertPaused: "⚠️ {author} Post #{id} (“{name}”) didn't go out in {channel}. {reason} It's paused now, so it won't try again until someone presses Resume.",
  alertGaveUp: "⚠️ {author} Post #{id} (“{name}”) didn't go out in {channel}. {reason} The bot tried 3 times and gave up.",
  alertMissed: "⚠️ {author} Post #{id} (“{name}”) was due {when}, but the bot couldn't run then. It wasn't posted late.",
  alertClosed: "Post #{id} was changed, so this alert is closed.",
  alertWorked: "✅ Post #{id} went out in {channel} after all. Nothing to do.",
  alertMore: "⚠️ More posts couldn't go out. Open `{posts}` to see them.",
  somewhereElse: "Post it somewhere else",
  onlyAuthor: "Only {author} or the server's staff can change this post. The server's owner picks staff roles in /settings.",
  /** Why a post didn't go out, one sentence per refusal (alerts). */
  reasons: {
    not_added: "The bot isn't added there.", no_access: "It can't see that channel.", no_permission: "Its role needs Send Messages and Embed Links there.",
    gone: "That channel was deleted.", invalid: "Discord refused the message as written.", other: "Discord said no without saying why.",
  } as Record<string, string>,
  /** The same, with the channel named (the posts list and a post's card). */
  reasonsIn: {
    not_added: "The bot isn't added to {channel}.", no_access: "It can't see {channel}.", no_permission: "Its role needs Send Messages and Embed Links in {channel}.",
    gone: "That channel was deleted.", invalid: "Discord refused the message as written.", other: "Discord said no without saying why.",
  } as Record<string, string>,
  // The post itself, and the 🔔 ping list
  bell: "🔔 Ping me for posts", bellMentions: "-# 🔔 {mentions}", bellMore: "-# 🔔 …and {count} more on the ping list.",
  bellOn: "🔔 You're on the ping list. Posts that ping it will mention you.", bellOff: "🔕 You're off the ping list.",
  // Reminders
  remindSet: "⏰ Got it. I'll remind you {when}. I'll post it here, where everyone in this channel can see it.",
  remindRepeat: "⏰ Got it. I'll remind you {rule}, starting {when}. I'll post it here, where everyone in this channel can see it.",
  remindElsewhere: "⏰ Got it. I'll remind you {when} in {channel}, because the bot can't post here later.",
  remindDm: "⏰ Got it. I'll remind you {when} by DM.",
  remindZone: "-# That's {zone} time, {clock} on your own clock. Wrong? Pick your time zone below.",
  remindUtc: "-# That's UTC, {clock} on your own clock. Wrong? Pick your time zone below.",
  readWithAi: "-# I worked that time out with AI. Check it's right.",
  undo: "Undo", undone: "Deleted. No reminder.",
  unclearRemind: "I couldn't tell when that is. Try something like “in 2 hours”, “tomorrow 9am” or “every friday 6pm”.",
  farRemind: "Reminders can be up to a year ahead.", oftenRemind: "A repeating reminder can go off once an hour at most.",
  tooManyMine: "You have 25 reminders already. Delete one with `{reminders}` first.",
  tooManyServer: "This server has too many reminders waiting. Try again later.",
  remindersOff: "Reminders are turned off in this server.", wait: "One moment. Try again in a few seconds.",
  cantRemindHere: "I can't post in this channel later, so I can't remind you here. Try again in a channel where the bot talks.",
  reminder: "⏰ {user} You asked me to remind you about this.\n> {text}\n-# Set {set}.",
  lateNote: "\n-# This is late. It was due {due}, but the bot couldn't send it then.",
  snooze10: "Snooze 10 min", snooze60: "Snooze 1 hour", tomorrow: "Tomorrow", done: "Done", stopRepeating: "Stop repeating",
  notYours: "This reminder is someone else's.",
  snoozed: "-# Snoozed until {time}.", doneNote: "-# Done ✓", stopped: "-# This reminder won't repeat any more.",
  reminderGone: "This reminder is gone. Reminders are kept for a week after they go off.",
  undelivered: "⚠️ {count} couldn't reach you. “{text}” was due {when}, but the bot can't post in {channel} any more.",
  yourReminders: "Your reminders", reminderLine: "{n}. {when} · {text} · {where}", here: "here",
  yourZone: "-# Your time zone is {zone}.", deleteReminder: "Delete a reminder", changeZone: "Change my time zone",
  deleteAll: "Delete all", confirmDeleteAll: "Delete all {count} of your reminders?", deleteThem: "Delete them", keepThem: "Keep them",
  noReminders: "You have no reminders. Set one with `{remind}`.",
  // The settings page
  roleNotMentionable: "⚠️ The selected role can't be pinged, because the server doesn't let everyone mention it. Turn on Allow anyone to @mention this role in Server Settings > Roles, or pick another role.",
  roleMaybe: "-# The selected role is pinged only if the server lets everyone mention it (Server Settings > Roles).",
} as const;
