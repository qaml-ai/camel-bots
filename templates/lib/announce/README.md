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
look (a card or a plain message). Card colour (`postColor`) is on the dashboard only; its default is the same brand
colour as before. The time zone is core's (General page); the composer's zone select sets it.

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `copy.ts`)

`page.tsx` becomes the bot's `ui/announce.tsx`. It opens for server managers (`access="guildAdmin"`, order 40).
Every read needs Manage Server. Every method needs Manage Server and `HOSTS` (Manage Messages by default), checked
fresh by core on every press, including the bot's owner and editors. A manager can change anyone's post here.
The page never reads members' reminder words or lists the people on the ping list: both are counts only.

Four tiles show scheduled and paused posts, repeating posts, posts sent in 30 days (one row per post, not each
occurrence), and people on the ping list. Above the tabs, attention counts failed, missed and paused-by-failure
posts plus other problems from `core.problems(guild)`. A post and its `post-<id>` problem count once. Up to ten
rows appear, posts first. Post rows offer Try again or Post it now, and open the post's window. Other problems are a
second list below them: their reason and channel, no buttons and no window.

- **Coming up**: scheduled, paused, failed and missed posts, soonest first, with search and Show (Everything,
  Repeating, Once, Switched off), 25 per page. Next is shown in the server's time zone (UTC while it is unset), which the
  column names. The On switch is for repeating posts. A one-off that is off can be sent now or given a new time.
- **Write a post**: channel, title, words, picture, now or once or a repeating schedule, and the ping list. The preview
  follows the fields without writing or checking Discord. Clock repeats have their own zone, the Time zone select's (only
  they show it). Once is picked on the server's clock (UTC while unset), which the field names; the unset warning stays
  above the form. In the Post window a post's next time is shown, and a one-off's picked, in the post's own zone; a muted line under Next names it ("New York time", or "UTC"). A two-week repeat keeps its anchor when edited; hourly repeats keep an unchanged
  interval's anchor. A new hourly repeat starts one interval from now.
- **Sent** shows each post's latest send in the last 30 days, newest first, 25 per page. Each row includes its send
  count and a link when the message is still known. Open the row for the saved preview.
- **Settings**: Ping me and Members' reminders switches, then channels, look, card colour and the server's time zone.
  Turning reminders off ends pending repeats; pending one-offs still arrive. Changes call the same `settingsChanged`
  function as /settings, after checked `core.setSetting` writes. Time zone uses `core.setGeneral` and the composer's
  UTC mark. A post's stored zone stays its own until its time is changed.
- **Post** window: saved preview, next time, repeat, last message, the repeating post's switch, the Coming up edit
  form (its When choices have no "Post it now"), Post it now (a sent one-off's button says "Post it again"), Delete
  the sent message and Delete this post. Coming up tags a one-off "Once". Code posts say who changes their words and time;
  the form refuses those posts too. Existing intervals the form cannot express (every 3 days or every hour, for
  example) also keep their edits in Discord, with a line saying so; their other controls remain. A paused repeating post stays paused after Post it now or an edit. A paused
  one-off given a new time is scheduled again. A failed or missed post given a new time is scheduled again.

Data (read-only, every query scoped by `guild_id = who.guild.id`, in either storage mode; optional fields omitted,
never null):

- `announce_overview`: no args. `scheduled repeating sent ping_list attention`, `attention_rows` (failed posts: `id
  name reason_line can_resume can_now` and what the post window shows), `problem_rows` (core's problems: `id`, below 1,
  `name reason_line channel?`) and `problem_count`, `post_channel alert_channel reminder_channel style color ping_list_on
  reminders_on reminders_hint zone zone_choices setup_zone setup_zone_choices zone_line`. `setup_zone` is "" while
  the server's zone was never set; its choices then start with "Not set (UTC)", which writes nothing. Channel settings are ids or an empty string; choices
  are `{ label, value }`, with an uncommon current zone first. Core can look up a channel's name for a problem.
- `announce_posts` takes `view` (coming, sent), `show` (all, repeating, once, paused), `q`, `page` (from 1) and
  `limit` (up to 25 for either view). Returns `rows` and the full matching `total`. Search uses a bound, escaped
  LIKE on title and body. Both views return `id name channel_id repeat_line state tone on status_line`, the flags
  `can_switch can_edit can_now can_again can_unsend can_delete`, `repeat_short` for a repeating post, `zone` (the
  post's own, for its window), and `next_at` with `zone_label` (that zone's name, for the line under Next) when scheduled. The answer's `zone` is the server's (UTC while unset), for
  the Next column. Failed posts' `attention_rows` carry `zone` too. Sent adds `posts where` and
  the known `last_at last_channel_id last_message_id`.
- `announce_post` takes one integer `post` for the open window. It returns `title body picture channel_id when
  days day hours time zone zone_choices ping_list ping_role`, plus `at_iso` when a next time is stored and the
  known `last_channel_id last_message_id`. The body holds up to 3,000 characters. A deleted or missing post,
  including an id from another server, returns `{}`. Edit defaults use plain words for Discord mentions and dates.
  Edit defaults show a time as its written date (UTC), a channel as `#…`, a role as `@role`, a person as `@user`
  and a bare id as "[an ID]" (bracketed, so the ordinary words "an ID" never stand for one); web addresses stay as they are. Saving keeps stored notation (`restoreMarkup`): the
  words before and after the edit keep theirs exactly, and in the edited middle a mention, time, command or id goes back
  only where its page form stands as a whole word, in the order it had and as many times as it was there. A page
  word is never turned into notation anywhere else. If you reorder two channels in an edited sentence, they keep their
  old order (two roles or two people too). Check the result in Discord. If the restored text is over 3,000 characters (200 for the
  title) the save refuses; it never cuts. A time reads longer on the page than in Discord, so saved words near the limit can
  show cut: editing that field is refused ("With its times this is too long to change here. Shorten it in Discord first."),
  and leaving it as shown keeps it whole. Line breaks stay.
- `announce_preview`: all save fields optional, or `{ post }` for the saved message. Returns `{ card }`, a
  `postMessage` with `preview: true`, the server's look and colour, count 1, and the bell only when the post and
  setting both use the ping list. Incomplete times preview at now. A missing or other server's post returns the
  same plain missing-post card. No channel check, timer or write.

Methods (each returns `{ done }`, or refuses with a plain sentence through `who.refuse`):

- `announce_save`: `post?`, `announce_channel`, `title?`, `text`, `picture?`, `when` (now, once, daily, weekdays,
  weekly, fortnightly, monthly, hours), `announce_at?` (UTC ISO), `announce_days?` (strings 0–6), `day?`, `hours?`
  (2, 3, 4, 6, 8, 12 as a string), `announce_time?` (HH:MM), `zone?`, `ping_list?`, `ping_role?`. Calls the composer's
  `createPost` for a new post, or `updatePost` for an existing one. An existing post with `when: "now"` (an old
  tab's form) refuses with the reload words; it never ends a repeat. A new post's or a moved post's `announce_channel` must be a text or announcement channel the server lists
  (`core.checkSettingIn`), so a thread or another server's id refuses with "Pick a channel in this server."; a
  saved post's own channel, a thread included, is kept. A listing Discord refuses, here or in `announce_settings`, is told in words
  (`PAGE.channelRead`); a busy one is thrown, as core throws it. Then the method reads the caller's rights there.
  Text, picture, count and time checks match the composer. No author restriction. Sent one-offs and code posts
  cannot be edited with this method; neither can an existing interval outside the approved form's choices. A new schedule for a failed/missed post activates it; editing a paused repeat
  leaves it off. Done is Posted, Scheduled for a plain date and time, or Saved.
- `announce_act`: `post`, `what` (on, resume, now, delete, unsend), `on?` (required for on). Re-reads the post.
  `on: false` calls `pausePost`; `on: true` and resume call `resumePost` for a paused repeat. now calls `postNow`,
  delete calls `deletePost`, unsend calls `unpost` only when a sent message remains. These are the cards' same
  functions. Sent-message deletion leaves the saved post and needs the caller's View Channel in that channel; a
  message that is already gone answers "It was already deleted." Post deletion leaves messages already sent.
- `announce_settings`: `key` (pingList, reminders, form), `on?`, `announce_post_channel?`,
  `announce_alert_channel?`, `announce_reminder_channel?`, `style?` (card, plain), `announce_color?` (integer
  0–16777215), `zone?`. An empty channel clears its setting. The channel pickers' values are checked by the page
  API; the method writes each submitted module setting with the value from `core.checkSetting`, then calls `settingsChanged` once with the written keys.

A stored post's channel the bot's channel list lacks (a thread, or one the bot can't view) is read on its own;
one that names this server carries on and the fresh channel check says what is wrong. A channel that isn't this server's is refused when picked, so it
never reaches this read.

Saving, posting now and resuming ask Discord for the caller's View Channel and Send Messages in the destination.
Each nonempty channel in Settings gets that check too. A failed read refuses. Then the bot's channel is checked
fresh, with `checkChannel` (or the same check inside `resumePost`). With `EVERYONE` on, everyone/here mentions need
the caller's Mention Everyone there. With `ROLE_PINGS` on, role mentions and the selected ping role are checked
against this server's roles; an unmentionable role needs Mention Everyone. These checks also run for a stored post
before Post it now or Resume. With the switches off, the existing sender keeps those pings quiet.

The dashboard sends only to channels. A refused call rolls back the page's database changes, including a retry the
Discord helper prepared. A busy refusal asks the manager to try again. On an immediate send, the queue handles
ping-list messages and edits to old staff alerts so a follow-up refusal cannot send the announcement twice.

To add **Ping the role**: turn on `ROLE_PINGS` in config.ts, add `roles: true` to the manifest in index.ts (the page reads the server's roles to check a role can be mentioned), and pick the server-wide Ping a role in /settings.
Add `<Field name="ping_role" label="Ping the role" type="boolean" default={true} />` to Write a post, and the same
Field with `default={bot.data("announce_post", { post: row.id }).ping_role}` to the window's edit form.
`announce_save` and `announce_preview` already accept it. The role itself is server-wide. Keep the
permission checks. `EVERYONE` is a separate switch for everyone/here.

Safe to change: layout, fixed words (also `PAGE.fixedSentences`), tab order, and page sizes within `pageOf`'s bounds.
All picker, date, time, colour and multiple field names carry `announce_`; map these names in the handlers.

Not safe to change: released handler names, inputs and output fields (add-only), `needs`, fresh caller/channel/ping
checks, post-state checks, `guild_id = ?`, read-only data, the result-size bounds, or settingsChanged after writes.
Never return a raw error or the Discord card's markup as a refusal. No table, column, index or problem-table read
was added for this page.

Core allows page methods to read their caller's permissions. The dashboard needs no `roles` manifest flag.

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
