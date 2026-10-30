# Announcements

Posts staff write in Discord, sent now, later or on a rhythm in the server's time zone, and members' reminders. It
never posts into the void: a channel is checked before anything is saved there, a refusal reaches a person at once, and
a post that keeps failing pauses and says why. It has no message handler, so chat costs it nothing. Events with
sign-ups are the `events` module.

## Commands (group `announce`)

- `post` (Manage Messages): opens the composer form. Its preview shows the post exactly as it will look, where and
  when it goes, how often, and whether the bot can post there. Then Post now or Schedule it.
- `posts` (Manage Messages, private): scheduled, paused and recently sent posts. Pick one to change, pause, resume,
  post now, copy or delete it, or to edit or delete a sent one's message.
- `remind when what` (anyone, private): a reminder for yourself ("in 2 hours", "tomorrow 9am", "every day 8pm"),
  posted where it was set (public: the answer says so). Snooze 10 minutes, an hour or until tomorrow; Done. Staff
  can stop any reminder. Turning reminders off ends repeats, while existing one-offs still arrive.
- `reminders` (anyone, private): your reminders, delete one or all, and your own time zone.

Copy names commands with `core.command(...)` (`named()` in views.ts), so they read right flat or grouped.

## How it works

- **Times** are read by core's `parseWhen` (lib/core/when.ts) in the server's zone (a member's own zone for their
  reminders). Repeats are wall-clock times in a named zone, so 9:00 stays 9:00 across daylight saving. Posts read an
  hour without am or pm as written (9 is 9:00 AM), with a Make it 9:00 PM button; reminders ask `ctx.decide` once,
  then take the sooner, with Make it … to switch. A time code can't read (another language) goes to `ctx.ai`
  (`AI_TIMES`), checked, and the answer says so.
- **The check** (channels.ts): reading one message back (`history: true`) tells whether the bot is added there, can
  see it, and whether it still exists. Saved for 10 minutes; Check again and Resume read it fresh. Busy waits and
  checks again in a minute; nothing is saved unchecked.
- **Failures** (deliver.ts): a refused post alerts staff at once (Staff alerts, else where the post was made), tries
  again 10 minutes and an hour later, editing that one alert, then pauses (repeating) or gives up (one-off). A deleted
  channel goes there at once, with a channel select. Busy waits a minute and tries again. 3 alerts a server
  an hour, then one "More posts" line. `/settings` shows each failure (purpose `post-<id>`) with Recheck.
- **Late**: a repeating post later than 2 hours (or a quarter of its interval) is skipped and noted, never posted in a
  burst; a one-off later than 2 hours is missed and staff are told. Reminders always come, marked late past 5 minutes.
- **Timers** (`post <id>`, `remind <id>`) carry the occurrence they are for; a repeating one sets
  the next before it sends. A retry replaces that timer, carrying the original occurrence and retry time. The hourly sweep (sweep.ts) sets again any timer more than 10 minutes late, makes
  `CODE_POSTS`, and once a day deletes old rows. Large scans continue in timers before the call budget runs out.
- **Pings**: the 🔔 ping list (members press 🔔 Ping me for posts; posts mention them after, 80 a message, 400 at most),
  and Ping a role (hidden until `ROLE_PINGS = true`; `mentionRoles`; only roles the server lets everyone mention, unless `EVERYONE`). Each post has its
  own On and Off for both: on for one-offs, off for repeating posts. In a server with other camel bots, posts go out
  under a persona, which pings users only.

## Settings (/settings > Announcements)

Posts channel, Staff alerts, Reminders channel, Members' reminders (on/off), 🔔 Ping list (on/off), Ping a role, Post
look (a card or a plain message). The time zone is core's (General page); the composer's zone select sets it.

## Where to change what

1. "Post a good morning at 8 every day in #general": an entry in `CODE_POSTS` (config.ts): `{ key, guild, channel,
   when: "every day 8am", text }`. The sweep makes it within the hour (fire `core:sweep` in a preview).
2. "Ping @Members / @everyone": set `ROLE_PINGS = true`, then the Ping a role setting. @everyone: `EVERYONE = true` in config.ts (servers are then
   asked for Mention Everyone).
3. "Send reminders by DM": `DMS = true` in config.ts (adds the `privately` option; servers are asked for Manage Messages).
4. "Our time zone is X": `/settings` > General. A zone not in the select: typed in the time ("9am UTC+3:30"), or added
   to `ZONES` in core's panel.ts.
5. "Change what the reminder says", any words, or translating the bot: `TEXT` in config.ts.
6. "A random fact each day": `CODE_POSTS` with `texts: [...]` (the variants) and `ROTATION = "random"`; or staff write
   them in one post, separated by lines of `---`.
7. "Let everyone post": `HOSTS = []` in config.ts, or Server Settings > Integrations (no code).
8. Limits (100 posts, 25 reminders a member, 2,000 a server), late rules and retry waits: `LIMITS`, `LATE`, `TRIES`
   and `ALERTS_PER_HOUR` in config.ts.
9. The post's look (colour, title, picture): `postMessage` in views.ts; the default look is the Post look setting.
10. Settings' defaults and labels: settings.ts.

## Tables (store.ts)

`announce_posts` (guild_id, id: the post, its rule and zone, next_at, state, the last refusal, retry and alert
bookkeeping), `announce_drafts` (the composer's draft, a day), `announce_reminders` (guild_id, id: kept a week after
they go off), `announce_people` (a member's own zone and 🔔), `announce_checks` (the channel check, a day). Add a
column in its one create-table statement while the template is unreleased. Post and reminder ids are never reused.
