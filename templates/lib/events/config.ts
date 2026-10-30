// Events' code defaults: the words people see (TEXT), the switches camel-builder flips, limits and timings. What a
// server's staff change themselves (the events channel, the reminder before events, the ping role) is in settings.ts.
// `{name}` in a text is filled in when it's sent; translate the bot by translating TEXT.

/** New event cards may ping a role (the Ping a role setting). Adds `mentionRoles: true` (founder decision #16). */
export const ROLE_PINGS = false;
/** Ping a role may be @everyone. Adds `mentionEveryone: true`: servers are asked for Mention Everyone. */
export const EVERYONE = false;
/** Who may use plan and manage (Discord hides them from others; admins change it in Server Settings > Integrations). [] lets everyone host. */
export const HOSTS = ["manageMessages"] as const;
/** How long an event lasts when its time gives no length. */
export const EVENT_LENGTH = 2 * 3_600_000;
/** The time of a day given without one ("nov 15"). */
export const DEFAULT_TIME = "09:00";
/** Upcoming events a server may have at once. */
export const MAX_EVENTS = 50;
/** Time between host pings for one event. */
export const PING_COOLDOWN = 5 * 60_000;
/** How late into an event its reminder ping still goes ("has started"); later, it's skipped. */
export const REMINDER_LATE = 15 * 60_000;
/** New alerts to staff a server gets in an hour (a deleted card, a refused ping). */
export const ALERTS_PER_HOUR = 3;

export const TEXT = {
  pingWait: "You can ping everyone going again {when}. Your message wasn't sent. Here it is to copy.",
  nobodyGoing: "Nobody is going yet, so nobody was pinged.",
  checkPost: "Discord is busy. Press Check again in a minute.",
  // plan's preview
  needName: "Give the event a name.", needWhen: "Say when it is, like “fri 8pm”.", tryAgain: "Try again",
  weeklyOnly: "Events can repeat weekly. For other repeats, plan each one or use a repeating post.",
  unclear: "I couldn't tell when that is. Try something like “in 2 hours”, “fri 6pm” or “every monday 9am”.",
  past: "That time has already passed. Did you mean {when}? Type it that way to use it.",
  month: "Write the month as a word, like “Nov 12”, so the day and month don't get mixed up.",
  far: "Events can be planned up to a year ahead.",
  tooMany: "This server has 50 events coming up already. Cancel one with `{manage}` first.",
  postsIn: "**Posts in** {channel} · **Reminder** {remind}",
  repeats: " · **Repeats** {rule}. Next week's card posts when this one ends.",
  zoneLine: "-# {zone} time. On your own clock that's {clock}.",
  noZoneMember: "-# Times are in UTC because this server has no time zone yet. The server's owner sets it in /settings.",
  noZone: "-# Times are in UTC because this server has no time zone yet. Pick yours below. It becomes the server's time zone.",
  pingsRole: "📣 Pings the role set in /settings.",
  canPost: "✅ The bot can post in {channel}.",
  notAdded: "⚠️ The bot isn't added to {channel}. Someone who manages the server adds it there with /camel add, or on the bot's page on camelBots. Then press Check again.",
  noAccess: "⚠️ The bot can't see {channel}. Give its role View Channel there, then press Check again.",
  channelGone: "⚠️ That channel was deleted. Pick another one.",
  checkLater: "-# The bot couldn't check {channel} just now. Try again in a minute.",
  checkRetry: "-# The bot couldn't check {channel} just now. It tries again in a minute.",
  busyLater: "Discord is busy. The bot tries again in a minute.",
  checkBusy: "-# The bot couldn't check {channel} just now. Press Check again in a minute.",
  postIt: "Post it", change: "Change", cancel: "Cancel", checkAgain: "Check again", elsewhere: "Post somewhere else", pickZone: "Pick your time zone",
  makeIt: "Make it {time}", rolePing: "📣 Role ping: {state}", on: "On", off: "Off",
  notPosted: "Not posted. Nothing was saved.",
  expired: "This draft has expired. Start again with `{plan}`.",
  newer: "You started a newer event, so this one was dropped. Use the newest one.",
  eventUp: "✅ Event #{id} is up in {channel}. [Jump to it]({link})",
  remindChoices: { none: "No reminder", "15m": "15 minutes before", "30m": "30 minutes before", "1h": "1 hour before", "1d": "1 day before", "1d1h": "1 day and 1 hour before" } as Record<string, string>,
  // The card
  spots: "Spots {count}",
  nobody: "Nobody's going yet. Be the first.",
  going: "✅ **Going** ({count}) · {names}", maybe: "🤔 **Maybe** ({count}) · {names}", waiting: "⏳ **Waiting list** ({count}) · {names}", andMore: ", … and {count} more",
  happening: "🟢 Happening now.", ended: "Ended {when}.", nextOne: " Next one {when}. [Sign up]({link})", cancelled: "❌ Cancelled.",
  footer: "-# Hosted by {host}{weekly}{remind} · Event #{id}", weekly: " · Weekly", remindPart: " · Reminder {remind}",
  goingButton: "✅ Going", maybeButton: "🤔 Maybe", noButton: "❌ Can't go", whoButton: "👥 Who's going", whoWent: "👥 Who went", discordEvent: "Discord event ↗",
  // Signing up
  youGoing: "You're going. I'll ping you {remind} before it starts.", youGoingQuiet: "You're going.",
  full: "It's full, so you're on the waiting list, number {n}. If a spot opens up, you're in and I'll ping you.",
  already: "You're already going. Press Can't go if you can't make it.",
  markedMaybe: "Marked as maybe. Only people going are pinged.", notGoing: "Got it. You're not going.",
  over: "This event is over.", wasCancelled: "This event was cancelled.",
  spotOpened: "🎟️ {user} A spot opened up. You're going to **{title}** {when}.",
  // Who's going, and the host's buttons
  whoTitle: "Who's going to {title}", cantGo: "❌ {count} can't go",
  pingGoing: "Ping everyone going", cancelEvent: "Cancel event", stopRepeating: "Stop repeating", postCardAgain: "Post the card again", resume: "Resume",
  moveThis: "{title} is weekly. Move only this one?",
  moveWhich: "{title} is weekly. Move only this one, or every week from now on?", onlyThis: "Only this one", everyWeek: "Every week",
  confirmCancel: "Cancel {title} on {when}? Everyone going is pinged that it's off.",
  cancelIt: "Cancel it", cancelThis: "Cancel this one", cancelStop: "Cancel and stop repeating", keepIt: "Keep it",
  wontRepeat: "{title} won't repeat after {when}.", changed: "Changed.", pinged: "Pinged everyone going.", cardBack: "The card is back.",
  onlyHost: "Only the host or the server's staff can do that. The server's owner picks staff roles in /settings.",
  // Before, at and after
  reminder: "⏰ **{title}** starts {when}.", started: "⏰ **{title}** has started ({when}).", moreGoing: "-# …and {count} more going.",
  moved: "🕒 **{title}** moved to {when}.", isCancelled: "❌ **{title}** is cancelled.", fromHost: "📣 From the host of **{title}**",
  // Alerts to the host
  cardGone: "⚠️ {host} The card for **{title}** in {channel} was deleted, so nobody can sign up. Press Post the card again to put it back.",
  pingFailed: "⚠️ {host} A message for **{title}** didn't go out in {channel}. {reason}",
  seriesPaused: "⚠️ {host} Next week's card for **{title}** couldn't go out in {channel}. {reason} The series is paused until someone presses Resume.",
  reasons: {
    not_added: "The bot isn't added there.", no_access: "It can't see that channel.", no_permission: "Its role needs Send Messages and Embed Links there.",
    gone: "That channel was deleted.", invalid: "Discord refused the message as written.", other: "Discord said no without saying why.",
  } as Record<string, string>,
  // Lists
  comingUp: "Coming up", upcomingLine: "**{title}** · {when} · ✅ {count} going · [Open]({link})", nothingPlanned: "Nothing planned yet.",
  eventsTitle: "Events", pickEvent: "Pick an event to manage it",
  // The settings page
  roleNotMentionable: "⚠️ The selected role can't be pinged, because the server doesn't let everyone mention it. Turn on Allow anyone to @mention this role in Server Settings > Roles, or pick another role.",
  roleMaybe: "-# The selected role is pinged only if the server lets everyone mention it (Server Settings > Roles).",
} as const;
