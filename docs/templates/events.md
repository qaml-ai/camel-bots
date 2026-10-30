# Events: scheduled posts, reminders and server events

Implemented as two modules: `announce` (`lib/announce/`, commands `post`, `posts`, `remind`, `reminders`) and
`events` (`lib/events/`, commands `plan`, `manage`, `upcoming`). Each is tier 2 (60 KB target). Historical `events_`
post/reminder tables and `events:` post/reminder customIds below are `announce_` and `announce:` in the code. Command
copy uses `"/" + core.command(name)`, so a bot of one module shows flat names and a composed bot shows groups.

It posts what staff write, when they want it, in the server's time. It reminds members and runs events with sign-ups.
A channel is checked before anything is saved there. A refusal reaches a person at once; repeated refusals pause it.

Built on core v2: the server's time zone, short timer runs, the `recheck` hook for `/settings`, and the event bus.

## 1. Who it's for

**From production** (1,721 published bots, 2026-10-28):

- 222 bots (13%) include announcements (125) or reminders and schedules (112). 82 of them were used by people other
  than their owner last week. Only 20 do nothing else. The rest sit beside moderation (51), staff tools (49), tickets
  (42), games (40), welcome (33), polls (29) and roleplay community tools (23). So it must compose cheaply: no message
  handler, six commands, four forms, eight settings.
- What they ask for: **daily or repeating posts (52%)** and **reminders (40%)**. Then events and sessions with
  sign-ups or attendance (35 bots, 16%; roleplay "sessions" alone 16), daily facts, questions, quotes or motivation
  (31, 14%), announcements "with a title, a picture and pings", previews and edits before posting, time zones named
  outright (5, one "at Brasília time"), tournaments and looking-for-group sign-ups (26). Birthdays: 11 bots on the whole
  platform, 4 of them here, so they come later (§14).
- 125 of the 222 call `ctx.schedule` themselves, which runs into the 25 schedules and 200 alarms a bot has. Core's
  timers remove that ceiling.
- **The top bot error on the platform is a scheduled post the bot can't make.** In the 7 days to 2026-10-28, one
  roleplay bot's session post failed about 1,540 times ("this bot isn't added to channel #session"), a tracker's 979
  times (403 Missing Permissions), two bots' schedules failed 44 times editing a message someone had deleted (10008
  Unknown Message), and two schedules ran `images.generate` until the 30 s limit killed them (58 times). The
  alert-triage agent's top user-fault issue is the same: "Bots fail most of their events because of channel access or
  permission errors", with the note "make the builder check channel binding and permissions before saving".
- Requests in reports: Discord's own scheduled events (twice in 4 days), pinging @everyone (3 people), pinning a post
  (1).

**The jobs it does for a server:** post announcements now or later; post something on a rhythm (good morning, a daily
question, a weekly reset); remind people of things; gather people for a game night, a raid or a meeting, every week if
they like, and make sure they show up.

**Who touches it:**

- **The owner** describes it to camel-builder ("post a daily fact at 8 in #general", "a reminder bot", "weekly raid
  sign-ups"), and sets the server's time zone once.
- **Staff** (anyone with Manage Messages, by default) write, schedule, change, pause and delete posts, and plan events.
- **Members** set their own reminders, sign up for events, join the ping list.

## 2. What's out there

Genre level, from bot listings and docs, Discord's help forums, and our own bots' summaries.

- **Announcement and timed-message features of big multi-purpose bots.** An embed builder (title, text, colour,
  image, a role to ping) on a web dashboard or a long command, and "timers" that repeat a message every X minutes or
  hours. Admins like that it's all in one bot. They complain that the builder is fiddly, the dashboard is hard to find,
  free tiers allow only a few timers or only daily and weekly ones, repeating posts drift an hour at daylight saving
  time, and a post that loses its channel or permission just stops, with nobody told.
- **Reminder bots.** `/remind` with natural times ("in 2 hours", "tomorrow at 3pm", "every friday at 8"), a
  per-person or per-server time zone, delivery in the channel or by DM, snooze buttons, a list to delete from, and
  repeats. Good ones reschedule after a restart and are at most a minute late. Complaints: the time zone setup (typing
  an IANA name), repeats off by an hour after a clock change, premium caps on how many reminders you may have.
- **Event and sign-up bots.** Going, Maybe and Not going (buttons or reactions), a cap on spots with a waiting list,
  role slots (tank, healer), reminders to those who signed up, repeating events (often paid, or capped at a few
  occurrences), calendar export, times shown in each reader's zone. Complaints: setup takes long, the time zone picker
  is awkward, recurring events are behind a paywall, and reminders go to everyone instead of those going.
- **Birthday bots** (later here): a month and day, a channel and hour for the wishes, a birthday role, an upcoming list.
- **Discord itself.** Scheduled Events (the Events tab) have one answer, "Interested", a quiet notification at the
  start, repeats, and a host who must start voice events; no spots, no waiting list, no reminder before it starts.
  Announcement channels can be followed by other servers (a person presses Publish). `<t:…>` timestamps show every
  reader their own local time. Discord has no way to repeat a server message on a schedule.

**How we complement Discord:** every time we show is a Discord timestamp, so time zones are solved for readers; our
events have Going and Maybe, spots, a waiting list, pings before the start and free weekly repeats, which Discord's
lack; an event can link to a Discord event that staff made, so members can also press Interested there.

## 3. Principles

1. **A refusal reaches a person at once, and nothing fails forever.** The channel is checked before a post, event or
   reminder is saved there. When Discord refuses a post later, staff hear at once, in one alert that says what to fix.
   The bot tries twice more (10 minutes later, then an hour later), editing that same alert, then pauses a repeating
   post or gives up on a one-off. `/settings` shows the problem, and its Recheck resumes the post once the channel
   works. A paused post costs nothing. An hourly sweep repairs any timer that didn't run. No event ever fails because
   Discord said no.
2. **Times mean what people meant.** Repeats are kept as a wall-clock time in a named time zone ("Mondays 9:00, New
   York"), so they stay at 9:00 across daylight saving. Every time is shown as a Discord timestamp, in each reader's own
   zone, so people check a time against their own clock. The server's zone is core's, picked from a list that shows
   each zone's time right now ("New York · 3:15 PM"). Code reads the times; `ctx.decide` settles only a reminder's AM or
   PM, and `ctx.ai` reads only what code can't.
3. **See it before it posts, fix it after.** The composer shows the post exactly as it will look, with where, when,
   how often, and the check. A post already sent is edited in place, not posted again.
4. **Late is handled on purpose.** A late reminder still comes, marked late. A repeating post later than its grace is
   skipped, never posted in a burst. A repeating post sets its next time before it sends, so one failure can't end the
   chain. Each occurrence posts once.
5. **Pings that work here.** Camel bots ping people, not roles. So events ping the people going, and members who want
   announcement pings press 🔔 to join the server's ping list. The composer says plainly that role and @everyone
   mentions show but notify nobody.
6. **Free per message, and no scary permissions.** It has no message handler, so chat costs nothing. It needs no
   Manage Roles and no Manage Messages by default; DMs are a code switch. One hourly sweep is its whole background
   cost.

## 4. Out of the box

Added with no setup, it works:

- `/… events post` opens the composer. The post goes to the channel it was written in. While the server has no time
  zone, times are UTC and the composer asks staff for one right there (one select). That sets the server's time zone,
  which core keeps (also in `/settings` > General). Other members see the line directing them to the server's owner.
- `/… events remind` reminds a member in the channel where they set it, pinging them there. Where the bot can't post
  later, it says so instead of saving a reminder that can't arrive.
- `/… events plan` posts an event card where it was planned, with Going, Maybe and Can't go, and pings those going 30
  minutes before. "every friday 8pm" makes it weekly.

Nothing posts until someone asks. The commands that make posts and events are for members with Manage Messages
(server admins can change that in Server Settings > Integrations, Discord's own per-command permissions).

**Setup (about two minutes),** said in the bot's help and the README:

1. Add the bot to the channels it should post in (`/camel add` in that channel, or its page on camelBots). The
   composer tells you when it isn't there.
2. `/settings` > General: the time zone. `/settings` > Events: the posts channel, the events channel, the staff alerts
   channel and the reminders channel.
3. Optional: in Server Settings > Integrations, let members use `plan` to host their own events.

## 5. Members' side and staff's side

Copy below is exact; every sentence lives in `TEXT` (§6). `/…` is the bot's command (`/mochi`). Every time shown to
people is a Discord timestamp: `<t:X:F>` is "Friday, November 6, 2026 9:00 AM" in the reader's zone, `<t:X:R>` is "in
2 days", `<t:X:t>` "9:00 AM".

### 5.1 Commands (group `events`)

| Command | Who | What |
|---|---|---|
| `remind when what` | everyone | A reminder for yourself. `when`: "in 2 hours, tomorrow 9am, every day 8pm". `what`: what to remind you of (500 characters). |
| `reminders` | everyone, private | Your reminders: delete, change your time zone. |
| `post` | Manage Messages, private | Opens the composer form. |
| `posts` | Manage Messages, private | Scheduled and sent posts, and events: change, pause, resume, delete. |
| `plan` | Manage Messages, private | Opens the event form. |
| `upcoming` | everyone, private | The next events here, with links. |

About 350 of the 8,000 command characters.

### 5.2 Scheduled posts (staff)

**The form** `events-post`, title "New post" (`post` opens it):

| Field | Kind | Label / description |
|---|---|---|
| `text` | paragraph, required, 3,000 | "Message". "What to post. Bold, links and emoji work." |
| `title` | short, optional, 100 | "Title". "A heading above it. Leave empty for none." |
| `when` | short, optional, 100 | "When". Placeholder "in 2 hours · fri 6pm · every day 9am". "Leave empty to post now. Start with “every” to repeat it." |
| `channel` | channel select, optional (text, announcement) | "Channel". "Leave empty for the posts channel, or this one if none is set." |
| `picture` | short, optional, 500 | "Picture link". "A link to a picture on the web. It starts with https." |

**The preview** (private, edited in place by every click). Its buttons carry the draft's number
(`events:d:<draft>:<action>`). Two containers. First, the post exactly as it will be sent (§5.2.1). Then the controls,
accent `COLORS.muted`:

- `**Posts in** #news · **When** <t:X:F> (<t:X:R>)` and, when it repeats, ` · **Repeats** every Monday at 9:00 AM`.
- `-# New York time. On your own clock that's <t:X:t>.` While the server has no time zone instead:
  `-# Times are in UTC because this server has no time zone yet. Pick yours below. It becomes the server's time zone.`
  Staff see the select. Other members see `-# Times are in UTC because this server has no time zone yet. The
  server's owner sets it in /settings.`
  Picking one reads When again in that zone (6 PM stays 6 PM, now New York's).
- The check line (§5.2.3): `✅ The bot can post in #news.`, or the problem. With the 🔔 list on:
  `🔔 Pings the 12 people on the ping list.` With nobody on it: `🔔 Nobody is on the ping list yet. Members join
  it with 🔔 Ping me for posts.`
- With a role ping on: `📣 Pings the role set in /settings.`
- With role mentions and role pings off: `-# Role mentions show as @role and don't notify anyone.`
  With @everyone or @here and everyone pings off: `-# @everyone and @here show, but don't notify anyone.`
  When this post pings a non-empty list, once: `-# People on the 🔔 ping list are pinged.`
  With role pings on, role mentions instead say `-# Role mentions in the text ping those roles.`
- When it repeats: `-# Tip. To post something different each time, put a line with only --- between the messages.`
  With variants instead: `-# Message 1 of 7 shown. Each post uses the next one, then starts again.`
- A picture link to Discord's own files on a post more than 20 hours away or repeating:
  `⚠️ That picture is a Discord file link, which stops working after a day. Use a link from somewhere else, or post it
  now.`
- Row: channel select (`defaults` the chosen channel, placeholder "Post somewhere else").
- Row, only while the server has no time zone: core's time zone select (§5.5).
- Row: **Schedule it** (primary), or **Post now** when there's no time; replaced by **Check again** when the check
  failed, except Post now in this same channel, which works because the bot is answering here. **Change** (form
  `events-edit`), **Cancel**.
- Row (secondary): **Make it 9:00 PM** (or AM; only when the hour was ambiguous, §8.2), **🔔 Ping list: On** / **Off**
  (while the ping list setting is on; on by default for one-off posts, off for repeating ones), **Copy the text**.

Answers to the buttons (all private, in place):

- Posted: `✅ Posted in #news. [Jump to it](https://discord.com/channels/…)` and
  `-# To pin it, or publish it to servers that follow this channel, do that on the message.`
- Scheduled: `✅ Scheduled. Post #3 goes out in #news <t:X:F> (<t:X:R>). Change it any time with /… events posts.`
- Cancel: `Not posted. Nothing was saved.`
- A draft older than a day: `This draft has expired. Start again with /… events post.`
- A draft replaced by a newer one from the same person: `You started a newer post, so this one was dropped. Use the
  newest one.`
- **Copy the text** (a new private message): `Here's the text. Copy it, change it, then press Change and paste it in.`
  and the raw text, as typed, in a code block.

`events-edit` ("Change the post"), every field optional: Message (description `Leave empty to keep it. Press Copy the
text first to get it.`), Title and Picture link (`Leave empty to keep it. Type none to remove it.`), When (`Leave empty
to keep it.`). Forms can't start filled in, so the preview above them shows what each says now.

Errors in the When field, said on the preview in place of the check line:

- `I couldn't tell when that is. Try something like “in 2 hours”, “fri 6pm” or “every monday 9am”.`
- `That time has already passed. Did you mean <t:X:F>?` with a **Yes, that** button (tomorrow, or next week).
- `Write the month as a word, like “Nov 12”, so the day and month don't get mixed up.`
- `Posts can be scheduled up to a year ahead.` · `A repeating post can go out once an hour at most.`
- `This server has 100 posts already. Delete one with /… events posts first.`

#### 5.2.1 What a post looks like

- **Card** (the default, `postStyle`): one container, accent `COLORS.brand`: `## Title` if any, the text, a gallery
  with the picture if any, and, when this post pings the ping list, a row with **🔔 Ping me for posts**
  (`events:bell`).
- **Plain**: the title in bold on its own line, then the text; the picture as an embed image; the 🔔 row the same.
- Placeholders: `{date}` ("Friday, November 6", server zone), `{time}` ("9:00 AM"), `{count}` (which post this is: 1,
  2, 3…, for "Day 12 of the challenge").
- With the ping list on, right after it: `-# 🔔 <@a> <@b> …`, 80 mentions a message, 5 messages at most (400 people).
  Past that: `-# 🔔 …and 52 more on the ping list.`
- **🔔 Ping me for posts** (anyone), private, a toggle: `🔔 You're on the ping list. Posts that ping it will mention
  you.` · `🔕 You're off the ping list.`

#### 5.2.2 The posts list (`posts`)

Private card, newest first, 10 a page:

```
## Posts
**Scheduled**
`#3` 🔁 **Weekly reset** · #news · next <t:X:R>
`#5` 🕒 **Movie night poster** · #events · <t:X:F>
`#2` ⏸️ **Daily fact** · #general · Paused. The bot isn't added to #general.
**Sent in the last 30 days**
`#4` ✅ **Rules update** · #news · <t:X:R>
```

Then a select "Pick a post to change it" (its value the post id), a pager (`events:posts:<page>`), and **Events** (the
same list for events, §5.4.4). Empty: `No posts yet. Write one with /… events post.` A post without a title is named by
its first words. Opening the list also repairs this server's posts that missed their time (§8.6).

**A post's card** (private, in place): the post as it will look, then:

- `**Post #3** · 🔁 Every Monday at 9:00 AM, New York time · next <t:X:F> (<t:X:R>)`
  While paused: `**Post #3** · 🔁 Every Monday at 9:00 AM, New York time` with no next time.
- `Posts in #news. Made by @ada <t:X:R>. Posted 12 times, last <t:X:R>.` (and `Changed by @bo <t:X:R>.` after edits)
- When paused or failed, the reason in its own line: `⏸️ Paused <t:X:R>. The bot isn't added to #news.`
  A pause by hand says only `Paused.` in the list, and `⏸️ Paused <t:X:R>. It won't post until someone presses
  Resume.` on the card.
  A missed post says `⚠️ Missed <t:X:R>. The bot couldn't run then, so it wasn't posted late.`
- A skipped occurrence: `-# Missed <t:X:R>. The bot couldn't run then.` The next successful post clears it.
- Row: **Change**, **Pause** or **Resume**, **Post now**, **Copy the text**, **Delete**. Row: a channel select. Row:
  **◀ Back**.
- A sent one-off post instead: **Edit the message** (form `events-edit`; edits the posted message in place; a When
  typed there isn't used, and the answer says `That post was sent already, so the time wasn't used. Use Post again for a
  new one.`), **Delete the message**, **Post again** (a new draft with its text), **Remove from list**.
- A post made with Post now in a channel the bot isn't added to: `-# The bot isn't added to #x. Edit or delete this
  message by running /… events posts in #x.`
- Delete asks first: `Delete post #3? It won't post again. Messages it already posted stay.` **Delete it** /
  **Keep it**.
- A post from the bot's code (`CODE_POSTS`, §6) says `-# This post is set in the bot's code. The bot's owner changes
  its words and time with camel-builder.` and offers only Pause, Resume and Post now.

Answers: `Paused. It won't post until you press Resume.` · `Resumed. Next post <t:X:R>.` (Resume checks the channel
first, and stays paused with the reason if it still fails; when the reason was Send Messages, which the check can't
see, it adds `-# If the bot still can't send there, it pauses again and tells you.`) · `Deleted.` · `That message was
deleted, so there's nothing to edit.`

#### 5.2.3 The channel check, and what staff hear when a post fails

**When something is saved to a channel** (the composer, the channel select, Check again, Resume, an event, a
reminder), the bot checks the channel (§8.4):

- `⚠️ The bot isn't added to #news. Someone who manages the server adds it there with /camel add, or on the bot's page
  on camelBots. Then press Check again.`
- `⚠️ The bot can't see #news. Give its role View Channel there, then press Check again.`
- `⚠️ That channel was deleted. Pick another one.`
- The check couldn't finish (Discord busy): `-# The bot couldn't check #news just now. Press Check again in a minute.`
  Saving waits; only a truly busy refusal sets a check timer. Other unknown refusals save nothing and do not retry.
  Where there is no Check again button: `-# The bot couldn't check #news just now. Try again in a minute.`
  Resume sets a timer and says `-# The bot couldn't check #news just now. It tries again in a minute.`

**When a post fails later** (§8.5), one alert per post and failure goes to the staff alerts channel (setting), or else
to the channel where the post was made when that is a bot channel and not the failing one. Later tries edit that same
alert. Accent `COLORS.bad`:

- First refusal: `⚠️ <@author> Post #3 (“Weekly reset”) didn't go out in #news. The bot isn't added there. It tries
  again <t:X:R>.` **Post now** (try now).
- Second: the same, ending `It tries once more <t:X:R>.`
- Third, repeating: `⚠️ <@author> Post #3 (“Weekly reset”) didn't go out in #news. The bot isn't added there. It's
  paused now, so it won't try again until someone presses Resume.` **Resume** (`events:p:3:resume`).
- Third, one-off: `⚠️ <@author> Post #5 (“Movie night poster”) didn't go out in #events. It can't see that channel.
  The bot tried 3 times and gave up.` **Post now**.
- A deleted channel goes straight to the third, with `That channel was deleted.` and a channel select "Post it
  somewhere else".
- A later try works: `✅ Post #3 went out in #news after all. Nothing to do.` (accent `COLORS.good`, no Post now
  button). Success clears both alert ids. Pause, Delete, a new time in Change, and a successful Resume close the old
  alert with `Post #3 was changed, so this alert is closed.` (muted, no buttons) and clear both ids. The next
  failure sends a new notification.
- Missed while the bot was down (one-off, more than 2 hours late): `⚠️ <@author> Post #5 (“Movie night poster”) was
  due <t:X:R>, but the bot couldn't run then. It wasn't posted late.` **Post now**.

At most 3 new alerts a server an hour (`ALERTS_PER_HOUR`); past that, one more says `⚠️ More posts couldn't go out.
Open /… events posts to see them.` and the rest of that hour adds none. Every failure also shows in `/settings`
(purpose `post-<id>`) with Recheck, and the next `post` or `posts` command shows `⚠️ 1 post is paused. Open /… events
posts to fix it.` A pause by hand does not show this warning. Recheck on a failed or missed post says
`This post has stopped trying. Use Post now in /… events posts to send it.`

The reason is one sentence per refusal kind, in `TEXT`, so it says what to fix: `The bot isn't added there.` · `It
can't see that channel.` · `Its role needs Send Messages and Embed Links there.` · `That channel was deleted.` ·
`Discord refused the message as written.` · `Discord said no without saying why.`

### 5.3 Reminders (members)

**`remind`** answers privately:

- `⏰ Got it. I'll remind you <t:X:F> (<t:X:R>). I'll post it here, where everyone in this channel can see it.`
- Repeating: `⏰ Got it. I'll remind you every day at 8:00 PM, starting <t:X:F>. I'll post it here, where everyone in
  this channel can see it.`
- Delivered elsewhere (this channel can't be posted in later, and a reminders channel is set):
  `⏰ Got it. I'll remind you <t:X:F> in #bot-commands, because the bot can't post here later.`
- A clock time read in the server's zone for someone without their own: `-# That's New York time, <t:X:t> on your own
  clock. Wrong? Pick your time zone below.` While the server has none: `-# That's UTC, <t:X:t> on your own clock.
  Wrong? Pick your time zone below.` Then the select (§5.5). Picking one moves this reminder and saves their zone.
- AM or PM settled by a guess: **Make it 7:00 AM** (the other one).
- Read with AI: `-# I worked that time out with AI. Check it's right.`
- Always **Undo** (`Deleted. No reminder.`).

Errors (private): `I couldn't tell when that is. Try something like “in 2 hours”, “tomorrow 9am” or “every friday
6pm”.` · `Reminders can be up to a year ahead.` · `A repeating reminder can go off once an hour at most.` · `You have 25
reminders already. Delete one with /… events reminders first.` · `This server has too many reminders waiting. Try
again later.` · `Reminders are turned off in this server.` · `One moment. Try again in a few seconds.` (5 s cooldown) ·
`I can't post in this channel later, so I can't remind you here. Try again in a channel where the bot talks.`

**The reminder** (public, in its channel; `fitText` 500 for the text):

```
⏰ <@user> You asked me to remind you about this.
> check the oven
-# Set <t:created:R>.
```

Late by more than 5 minutes (as giveaways' late note, so a busy minute is never called downtime): `-# This is late. It
was due <t:due:R>, but the bot couldn't send it then.` Buttons: **Snooze 10 min**, **Snooze 1 hour**, **Tomorrow**
(same time tomorrow), **Done**. A repeating one: **Snooze 10 min**, **Snooze 1 hour**, **Stop repeating**. Its owner may press them; staff may also stop or delete a reminder (`This reminder is someone else's.`). Pressing edits it: `-# Snoozed until <t:X:t>.` ·
`-# Done ✓` · `-# This reminder won't repeat any more.`, and the buttons go. A press after it was cleaned up:
`This reminder is gone. Reminders are kept for a week after they go off.`

Mentions of other people inside the text are written without pinging them (`@member`): a reminder can't be used to
ping someone every hour.

**When it can't be posted** (§8.5): it tries the reminders channel (when set and different), then a DM (with `DMS`),
then becomes `undelivered`. A repeating reminder that can't be delivered anywhere stops repeating. Its owner is told
once, at the top of their next `remind` or `reminders`: `⚠️ 1 reminder couldn't reach you. “check the oven” was due
<t:X:R>, but the bot can't post in #x any more.` Staff see it in `/settings`: `Reminders set in #x couldn't be
delivered. The bot isn't added there. Set a reminders channel.`

**`reminders`** (private): `## Your reminders`, then up to 10 a page:
`1. <t:X:R> · check the oven · here`, `2. 🔁 every day 8:00 PM · drink water · #general`, then
`-# Your time zone is New York.`, a select "Delete a reminder", the time zone select "Change my time zone", **Delete
all** (asks: `Delete all 5 of your reminders?` **Delete them** / **Keep them**), and a pager. Empty: `You have no
reminders. Set one with /… events remind.`

With `DMS` on in code (§6), `remind` has a `privately` option (true: by DM), and a DM that fails comes in the channel.

### 5.4 Server events

**The form** `events-event`, "Plan an event" (`plan` opens it; the host's **Change** opens it too, so every field is
optional in the form, and code asks for Name and When on a new event):

| Field | Kind | Label / description |
|---|---|---|
| `title` | short, 100 | "Name". Placeholder "Game night". "Needed for a new event. When changing one, leave empty to keep it." |
| `when` | short, 100 | "When". Placeholder "fri 8pm · nov 15 7pm for 3h · every sat 2-5pm". "Add “for 3h” for how long. Start with “every” to hold it weekly." |
| `where` | short, 100 | "Where". "A voice channel, a place, or a link to a Discord event." |
| `details` | paragraph, 1,000 | "Details". "What to bring or know. When changing, type none to remove it." |
| `spots` | short, 5 | "Spots". "How many can go. Empty for no limit, or none to remove one." |

A new event without them: `Give the event a name.` · `Say when it is, like “fri 8pm”.`, each with **Try again**
(opens the form). Two hours long when no length is given. A repeat other than weekly: `Events can repeat weekly. For
other repeats, plan each one or use a repeating post.` A past-time suggestion without a button (events and reminders)
keeps `That time has already passed. Did you mean <t:X:F>?` and adds ` Type it that way to use it.`

**The preview** (private): the card as it will look, then `**Posts in** #events · **Reminder** 30 minutes before` (and
`· **Repeats** every Friday at 8:00 PM. Next week's card posts when this one ends.`), the same time-zone and check
lines as posts, a channel select, a reminder select (No reminder · 15 minutes before · 30 minutes before · 1 hour
before · 1 day before · 1 day and 1 hour before), and **Post it**, **Change**, **Cancel**. The check has no
same-channel exception here: reminders and the card's changes come later, from timers. Hours without AM or PM are read
as PM for events (8 means 8 PM), with **Make it 8:00 AM**. Posted: `✅ Event #4 is up in #events. [Jump to it](…)`.

#### 5.4.1 The event card (public)

One container, accent `COLORS.brand` (`COLORS.good` while it's on, `COLORS.muted` once over):

```
## Game night
**<t:S:F>** · <t:S:R> · 2 hours
📍 Game Night voice
Bring snacks. We start with a drawing game.
───
✅ **Going** (12 of 20) · @a, @b, @c, … and 3 more
🤔 **Maybe** (2) · @d, @e
⏳ **Waiting list** (1) · @f
[✅ Going] [🤔 Maybe] [❌ Can't go] [👥 Who's going] [Discord event ↗]
-# Hosted by Ada · Weekly · Reminder 30 minutes before · Event #4
```

- Up to 30 names in each line (mentions; edits never ping). Empty lines are left out; with nobody yet:
  `Nobody's going yet. Be the first.` A limit with nobody going also shows `Spots 20`, including in the preview.
- The footer names the host in words and never mentions them. Store their name if the row has none. The
  preview has no event number.
- **Discord event ↗** is a link button, shown when Where has a Discord event link (`discord.com/events/<server>/<id>`
  or an invite with `?event=`). The Where line then shows the rest of the text, or is left out.
- States: on at the start (`🟢 Happening now.` under the time; the buttons stay so late people can join), over
  (`Ended <t:E:R>.`; only **Who went** stays; a weekly one adds `Next one <t:S2:F>. [Sign up](link)`), cancelled
  (`❌ Cancelled.`; only **Who's going** stays).

#### 5.4.2 Signing up

Each press edits the card (through the click) and answers privately:

- Going: `You're going. I'll ping you 30 minutes before it starts.` (`You're going.` with no reminder, after
  the last reminder time, or while live).
- Full: `It's full, so you're on the waiting list, number 2. If a spot opens up, you're in and I'll ping you.`
- Already going: `You're already going. Press Can't go if you can't make it.`
- Maybe: `Marked as maybe. Only people going are pinged.` · Can't go: `Got it. You're not going.`
- Over or cancelled: `This event is over.` · `This event was cancelled.`

When someone going leaves and the waiting list has people, the first moves up, and the event's channel gets
`🎟️ <@f> A spot opened up. You're going to **Game night** <t:S:R>.`

**Who's going** (private, 100 names a page): `## Who's going to Game night`, then Going (with spots), Maybe, Waiting
list (numbered), and `❌ 3 can't go`. For the host or the server's owner it adds **Ping everyone going** (form
`events-ping`, one paragraph field "Message"), **Change** (form `events-event`), **Cancel event**, **Stop repeating**
(weekly ones), and **Post the card again** (when the card was deleted).

- Change on a weekly event, when the time changed: `Game night is weekly. Move only this one, or every week from now
  on?` **Only this one** / **Every week**. Every week is offered only for a one-day rule. A multi-day rule
  says `Game night is weekly. Move only this one?` with only that button.
- Cancel asks: `Cancel Game night on <t:S:F>? Everyone going is pinged that it's off.` **Cancel it** / **Keep it**. A
  weekly one: **Cancel this one** / **Cancel and stop repeating** / **Keep it**. Cancelling only this one still posts
  next week's card on time. A one-off or Cancel and stop repeating clears its next step and time. A stale
  start timer cannot revive it.
- Stop repeating: `Game night won't repeat after <t:S:F>.`

#### 5.4.3 Before, at and after

- **The reminder** (the event's channel): `⏰ **Game night** starts <t:S:R>.` then the people going, 80 mentions a
  message, 5 messages at most (`-# …and 120 more going.`). A reminder that comes after the start (the bot was down)
  but within 15 minutes says `⏰ **Game night** has started (<t:S:R>).`; later than that it is skipped.
- **The start**: the card turns green and says `🟢 Happening now.`; no ping. Core's bus gets `events:started`.
- **The end**: the card says `Ended <t:E:R>.`, and its sign-up buttons go. A weekly event posts next week's card in the
  same channel, with nobody signed up yet, and the old card links to it.
- **Host ping cooldown**: `PING_COOLDOWN`, 5 minutes per event. Its text posts separately from the mentions; queued
  pages of 80 mention everyone going. Reminder pings retain the 400-person cap. Busy retries only the unfinished page.
- **Weekly moves**: Only this one keeps the original series slot and zone for the next occurrence. Every week updates
  the weekly day and hour even when the typed time has no “every”. Only this one may change this event's
  length; next week keeps the series length.
  Moving a live event into the future makes it scheduled and arms reminders again. A length change re-arms its
  end without a move ping.
- **Moved**: the card changes and `🕒 **Game night** moved to <t:S:F>.` pings those going. **Cancelled**:
  `❌ **Game night** is cancelled.` pings them. **Ping everyone going**: `📣 From the host of **Game night**` then the
  message, then the mentions. The answer is `Pinged everyone going.` With nobody going it is
  `Nobody is going yet, so nobody was pinged.` A cooldown says `You can ping everyone going again <t:X:R>.
  Your message wasn't sent. Here it is to copy.`
  followed by the typed message in a code block. Ended and cancelled events refuse stale host actions.
- **A card someone deleted**: the event goes on (reminders still post). The next edit finds it gone, stops editing,
  and alerts the host once (staff alerts channel, else the event's channel): `⚠️ <@host> The card for **Game night** in
  #events was deleted, so nobody can sign up. Press Post the card again to put it back.` **Post the card again** (host
  or owner). The new card is posted with names, not mentions, so nobody is pinged; later edits use mentions.

#### 5.4.4 Lists

- **`upcoming`** (private): `## Coming up`, then up to 10: `**Game night** · <t:S:F> · ✅ 12 going · [Open](link)`.
  Empty: `Nothing planned yet.`
- **`posts` > Events** (staff): upcoming and the last 7 days, 🔁 on weekly ones, with a select to open one; the
  event's card has the host's buttons above, for any staff. Upcoming events come first, nearest first, before
  past events.

### 5.5 Time zones

The server's zone is core v2's (one setting, `/settings` > General, unset until someone picks one; UTC meanwhile),
which staff type as a zone or a city. Core's panel.ts supplies the shared list of 25 zones, each labelled with its
places and its time right now, so people pick the time they see on their own clock (`New York · 3:15 PM`), checked
with core's `canonicalZone`. Both previews show that select only to staff while the server has no zone, and check
`core.isStaff` before saving a pick through `core.setGeneral`. A server that picked UTC on purpose isn't asked again.

Members' own zones, for their reminders only, are kept here (`events_people.zone`) and picked with the same select.
Other zones: typed in the time (`9am UTC+3:30`), or added to core's list by the builder.

The list (labels name the places people know): UTC, Honolulu, Anchorage, Los Angeles, Denver,
Chicago, New York, Mexico City, Bogotá and Lima, São Paulo and Brasília, Buenos Aires, London and Lisbon, Paris, Berlin
and Madrid, Athens, Helsinki and Kyiv, Istanbul, Moscow, Riyadh, Dubai, Karachi, India, Bangkok and Jakarta, China,
Singapore and Manila, Tokyo and Seoul, Sydney, Auckland.

### 5.6 Who may press what, and how it's checked

Buttons have no `requires`. `core.isStaff` (General's staff roles, or the owner) needs no manifest flag, since
`fetchMember` needs none (platform 38c766a0), so the module sets `staff: true` and uses it:

- The composer keeps drafts per author. Every post-panel press and select checks the post's author or
  `core.isStaff`, even under a private command. Private visibility grants no permissions.
- Public staff buttons (an alert's **Resume**, **Post now** or channel select): the post's author or the server's
  staff (`core.isStaff`). Others: `Only <@author> or the server's staff can change this post. The server's
  owner picks staff roles in /settings.`
- An event's host buttons (under Who's going, and the card-gone alert): the host or the server's staff, checked on
  every press; staff also use `posts` > Events. Others: `Only the host or the server's staff can do that. The
  server's owner picks staff roles in /settings.`
- RSVP and 🔔 buttons: anyone. Reminder buttons: the reminder's owner; staff can stop any reminder.

## 6. Settings

In `/settings` > Events (`settings.ts`), in this order. The time zone is core's (General).

| Key | Kind | Default | Label and help | Why |
|---|---|---|---|---|
| `postChannel` | channel | none ("Where it's written") | "Posts channel". "Where new posts go unless the form says another." | Most servers post in one place. |
| `eventChannel` | channel | none ("Where it's planned") | "Events channel". "Where new event cards go." | |
| `alertChannel` | channel | none ("Where the post was made") | "Staff alerts". "Where the bot says when a post couldn't go out." | Failures must reach a person. |
| `reminderChannel` | channel | none ("Where they set it") | "Reminders channel". "Used when the bot can't post where a reminder was set." | Members often run commands where the bot isn't. |
| `eventReminder` | choice | `30m` | "Event reminder". none, 15m, 30m, 1h, 1d, 1d1h as in §5.4. | Long enough to get ready, short enough to remember. |
| `reminders` | toggle | on | "Members' reminders". "Off stops new reminders and repeating ones. Reminders set to go off once still do." | A server may not want them. |
| `pingList` | toggle | on | "🔔 Ping list". "A Ping me button on posts, so members can choose to be pinged." | The only way to ping many people here. |
| `postStyle` | choice | `card` | "Post look". `card` "A card with a coloured bar", `plain` "A plain message". | Some want it to read like a person wrote it. |

**In code** (`config.ts`), what camel-builder changes:

- `ROLE_PINGS = false`: hides Ping a role and its composer toggle. Only an actual ping mentions a role; the
  settings lines use “The selected role”. The preview says `📣 Pings the role set in /settings.`
  The settings lines start `⚠️ The selected role can't be pinged, because the server doesn't let everyone mention it.`
  and `-# The selected role is pinged only if the server lets everyone mention it (Server Settings > Roles).`
- `TEXT`: every sentence above, in one object (translate the bot here).
- `DMS = false`: true adds `messages: true` (servers then grant Manage Messages), the `privately` option on `remind`,
  and DMs for reminders. Off by default because of that permission.
- `CODE_POSTS`: posts defined in code, for "post a good morning at 8 every day in #general" (§9). Each is
  `{ key, guild, channel, when, title?, text?, texts?, picture? }`; `when` is written as in the form ("every day 8am"),
  read in the server's zone; `texts` is a list of variants (60 facts the builder wrote). The sweep makes and updates
  them.
- `LIMITS`: posts a server (100), upcoming events (50), reminders a member (25) and a server (2,000), shortest repeat
  (1 hour), variants a post (50).
- `LATE`: a repeating post's grace (2 hours, or a quarter of its interval when shorter), a one-off post's (2 hours), an
  event reminder's (15 minutes after the start), a reminder's late note (5 minutes).
- `TRIES` (`[10 minutes, 1 hour]`, the waits between a refused post's tries), `ALERTS_PER_HOUR` (3).
- `EVENT_LENGTH` (2 hours), `DEFAULT_TIME` ("9:00", for "tomorrow" with no time), `ROTATION` ("order"; "random" picks
  one at random), `HOSTS` (`["manageMessages"]`, the `requires` of `post`, `posts` and `plan`), `AI_TIMES` (true).

## 7. Data

Discord ids are TEXT and times are epoch ms. Post, reminder and event numbers (`#3`) use
`integer primary key autoincrement`, counting up across the bot and never reusing a deleted number. Every lookup
also checks `guild_id`. Other tables have composite keys beginning with `guild_id`. Each table has one create-table
statement; these unreleased template shapes have no compatibility migrations.

| Table | Key | Columns | Kept |
|---|---|---|---|
| `events_posts` | guild_id, id | channel_id, home_channel_id (where it was made), author_id, title, body, picture, style, rule (JSON, §8.2), zone, next_at, ping_list, state (`scheduled`, `paused`, `sent`, `missed`, `failed`, `deleted` for code posts), reason, fails (refusals in a row), retry_at (when to retry), retry_for (the failed occurrence), posts (times posted), variant, last_at, last_message_id, last_channel_id, alert_id, alert_channel_id, code_key, created_at, updated_at, updated_by | Repeating and paused ones until deleted; one-offs 30 days after `last_at` (sent), or `updated_at` (missed or failed); a deleted code post's row, without its text, while its key is in `CODE_POSTS`. Index (guild_id, state, next_at). |
| `events_drafts` | guild_id, user_id, kind (`post`, `event`, `move`) | id (Date.now(), never a reused row count), data (JSON: the form's values, channel, time, the check), expires_at | A day. A new draft of the same kind replaces the old one. |
| `events_reminders` | guild_id, id | user_id, channel_id (where to post), text, rule, zone, due_at, state (`pending`, `fired`, `done`, `undelivered`), message_id, told, created_at, done_at | Pending ones until they go off (a year at most); then **7 days** (for snoozing), and the text with it. Index (guild_id, user_id, state) and (state, due_at). |
| `events_people` | guild_id, user_id | zone, pings (on the 🔔 list), updated_at | Until they change it; a row with no zone and pings off is deleted. |
| `events_events` | guild_id, id | channel_id, message_id, home_channel_id, host_id, host_name, title, details, place, starts_at, ends_at, zone, spots, remind (choice), rule (weekly JSON, or null), series_id (the first event's id), series_at, series_zone and series_len (the original slot, zone and length when only one occurrence moves), next_step (`r1`, `r2`, `start`, `end`), next_at, state (`scheduled`, `live`, `ended`, `cancelled`, `paused`), card_gone, alert_id, created_at, updated_at | 30 days after it ends or is cancelled, with its sign-ups. |
| `events_rsvps` | guild_id, event_id, user_id | name, status (`going`, `maybe`, `no`, `waiting`), at, went (ever going) | With its event. Index (guild_id, event_id, status, at). |
| `events_checks` | guild_id, channel_id | result (`ok` or a problem kind), at | Trusted 10 minutes (Check again ignores it); deleted after a day. |

Reminder texts are people's own words: they go 7 days after the reminder does. Names are kept only for a card posted
again, where mentions would ping (they're refreshed on each press). The alert cap counts in `ctx.kv`
(`events:alerts:<guild>`, `{ hour, n }`).

**Timers** (`core.timers`): announce has one `post` timer per post id, data `{ at, retry?, busy? }`. `retry` is
`retry_at`; repair uses `retry_for` for the original occurrence. A change replaces that timer and clears the retry.
There is one `remind` timer per reminder. Events has one `event` timer per event id, data `{ step, at }`, plus card-edit,
resume and waiting-list continuation timers. Checks and large sweeps continue in their own timers. Pings, alerts and
busy message edits use core's queue; each job sends one message and retains its progress on busy.

## 8. Using the platform well

### 8.1 The cheap path

The module has **no message handler**: messages cost it nothing, and it never makes a bot read every message. Its
busiest event is a press of Going: three queries (the event, the upsert, the card's lists, 30 names each) and one edit
of the message through the interaction, plus a private line. A reminder going off: two queries and one post.

Manifest flags: `history: true` for the channel check (§8.4), and `messages: true` only with `DMS`. No `roles`, no
`members` (nothing here needs joins), no `channels`.

### 8.2 Times

`when.ts` lives in core (`lib/core/when.ts`), so every module reads typed times the same way; core v2 left it to be
built, and this section is its spec (core's `time.ts` has the `When` type and a TODO pointing here). Events'
implementer builds it there. Pure, tested on its own: text, now and a zone in; `{ at, repeat, zone, ambiguous?,
length? }` or an error out. It is a small tokenizer (numbers, clock times, weekday and month names, `in`, `every`, `at`, `on`, `for`, units,
zone words) and a few rules, about 300 lines; English only, and `ctx.ai` reads the rest. Every row below is a test.

| Written | Means (now Wed Nov 4 2026, 2:20 PM, New York) |
|---|---|
| (empty), `now` | now |
| `in 10 minutes`, `10m`, `in an hour`, `in half an hour`, `in 1h 30m`, `in 2 days` | from now (core's `parseDuration` after "in") |
| `5pm`, `at 17:00`, `5:30 pm`, `noon`, `midnight` | today if still ahead, else tomorrow |
| `tomorrow`, `tomorrow 9am`, `tonight` (8 PM), `tomorrow night` (8 PM) | |
| `24h`, `36h`, `48h`, `1h30` | lengths from now; bare Nh and NhMM are clocks only for hours 5-23 |
| `every night at 9`, `nightly 9` | daily at 9 PM |
| `fri`, `friday 8pm`, `next friday 8pm` | the coming Friday ("next": the same, with a **One week later** button) |
| `nov 15`, `15 nov`, `November 15th 3pm`, `2026-11-15 18:00`, `15/11` (a part over 12) | that date, 9:00 when no time |
| `every day 9am`, `daily at 9` | rule `daily` |
| `weekdays 8:30`, `every weekday 8:30` | `weekdays` |
| `every monday`, `every mon and thu 7pm`, `every 2 weeks fri 8pm`, `every other friday`, `fridays 8pm` | `weekly` (days, every 1 or 2) |
| `every month on the 1st 10am`, `monthly 15th` | `monthly` (day 29-31: the month's last day when shorter) |
| `every 6 hours`, `hourly` | `hours` (anchored at the first time, so it never drifts) |
| `9am EST`, `21:00 CET`, `9am UTC+2`, `9am london` | in that zone (a short table of abbreviations, read as the place's wall clock: EST and EDT are both New York; and core's place names) |
| `fri 8pm for 3h`, `sat 2-5pm`, `8pm until 11pm` | events: a length |
| `11/12` | refused: "write the month as a word" |

- **Repeats are wall-clock times in a named zone**: `{ kind: "daily", time: "09:00" }` with zone `America/New_York`.
  Core's `time.ts` (`Repeat`, `nextRepeat`, `zonedTime`) gives the next occurrence after a moment, through
  `Intl.DateTimeFormat` with `timeZone` (ICU is in the sandbox's V8; a core test pins it); events keeps no `repeat.ts`
  of its own. `Temporal` exists at runtime too, but
  the bot check's library (ES2023) has no types for it, so it isn't used. A time that doesn't exist (2:30 on the
  spring-forward night) moves forward by the gap; one that happens twice is the first. Each post keeps the zone it was
  made in, shown on its card; Change takes the server's current zone when the time changes.
- **AM or PM.** An hour from 1 to 11 without am, pm or a leading zero is ambiguous. Posts read it as 24-hour time (9 is
  9:00 AM: posts are mostly mornings), events as PM (game nights); both show it in the preview with a one-click
  switch. A **reminder** saves at once, with no preview, so it asks `ctx.decide` once:

```ts
const { answers } = await ctx.decide({
  state: { what: "take my meds", when: "at 7", now: "Wednesday 2:20 PM" },
  questions: { half: { type: "choice", instructions: "Which time the person most likely means for this reminder.",
    criteria: { am: "7:00 AM tomorrow", pm: "7:00 PM today" } } },
});
```

  With `confidence` 0.75 or more it takes that one; below it, or when the AI budget is exhausted, the sooner.
  A busy AI service asks the person to retry without saving a guess.
  The other is always a button. About 250 tokens of input, so about $0.00001.
- **What code can't read** (with `AI_TIMES` on, 100 characters or fewer; other languages land here): one `ctx.ai` call
  with `json: true`, given the local time now and the zone, asking for `{ "local": "YYYY-MM-DDTHH:MM" | null, "repeat":
  null | "daily" | "weekdays" | "weekly" | "monthly" | "hours", "days": [..], "every": n }`. Code checks it (ahead,
  within a year, a real rule) and the answer says it was read with AI. On budget exhaustion: the "couldn't tell" message. A busy service asks for retry.
- Discord timestamps carry every reader's own zone, so a time is only ever converted once, when it's read.

### 8.3 Forms and layouts

- Four forms in the manifest (`events-post`, `events-edit`, `events-event`, `events-ping`) of the bot's 25. `post` and
  `plan` open theirs directly (`modal:` on the command). Forms can't start filled in, so change forms keep a field left
  empty, the card above shows what each says now, and **Copy the text** gives the raw text to paste back.
- A form's values go to `events_drafts` (guild, user, kind) with a new draft number; the preview's buttons
  (`events:d:<draft>:<action>`) read it, and a number that no longer matches gets the "newer post" answer. A layout's
  40 components and 4,000 characters: the message field is 3,000 so post and controls fit in one preview.
- A click edits its own message (`ctx.discord.edit(event.message.id, …)` goes through the interaction, so a busy
  event card isn't held up by channel rate limits) and may also answer privately.

### 8.4 The channel check

There's no "can I post there?" call (§11). `channels.ts` asks `ctx.discord.fetchMessages(channel, { limit: 1 })`,
which refuses as a later send would when the bot isn't added to the channel ("this bot isn't added to channel …"), can't
see it (50001) or it's gone (10003), read with core's `classifyRefusal`. Any list back, even an empty one, passes.
Discord's Send Messages and Embed Links can't be checked this way; those show on the first real post (§8.5). A busy
answer waits and checks again in a minute. Nothing is saved unchecked. A successful result is kept in `events_checks` for 10 minutes. `remind` and `plan`
check their channel the same way, and use the reminders channel or refuse (§5.3, §5.4) instead of saving something
that can't arrive.

### 8.5 Posting: `post()`, failures and tries

Everything goes out through `core.post({ guild, channel, purpose }, message)`, which never throws for Discord's
refusals and fits the message to Discord's limits. Purposes: `post-<id>`, `event-<id>`, `reminders-<channel>`,
`staff-alerts`. Card edits use `ctx.discord.edit` in a `try`.

| post() says | A post (repeating or one-off) | Reminder | An event's message (reminder ping, moved, cancelled, spot opened, next week's card) |
|---|---|---|---|
| ok | fails 0, attempt 0, posts + 1, variant + 1; one-off `sent`; an open alert edited to "went out after all" | `fired`, keep the message id | |
| `busy` (slow down, 5xx, timeout) | again in 1 minute; busy never counts as a refusal | same | same |
| `gone`, `invalid` | straight to the last step: paused or `failed`, alert | next place (§5.3) | the event's messages stop there; next week's card pauses the series; host alerted |
| `not_added`, `no_access`, `no_permission`, `stopped`, `other` | alert, try again after `TRIES` (10 minutes, then an hour, or at its next time when sooner); the third refusal in a row pauses it or makes it `failed` | next place | as a post: two more tries, then host alerted (and a weekly series paused) |
| `no_channel`, `empty` | a bug: `failed`, logged | logged | logged |

- The problem post() saved under the same purpose is what `/settings` shows, so the module doesn't overwrite it with
  `core.problem` (which would reset post()'s count). **Resume, Recheck and a good post clear it**
  (`core.problem(guild, "post-<id>", null)`), so post() doesn't keep answering `stopped` for its 6 hours after staff
  fixed the channel. Events Resume also clears `event-<id>` before posting, and returns the actual refusal reason.
- **Recheck** in `/settings` (core v2's `recheck(guild, purpose)` hook): `post-<id>` and `event-<id>` check the
  channel and resume when it passes, else keep the problem with today's reason; `reminders-<channel>` checks and
  clears; `staff-alerts` clears. A refused composer Post now or event Post it clears the problem beside the deleted row.
- **Busy copy** for queued Post now, sent-message edits and deletes, event Resume and repost: `Discord is
  busy. The bot tries again in a minute.`
  Event Post it saves nothing and says `Discord is busy. Press Check again in a minute.`
- A paused post has no timer: it costs nothing until someone presses Resume or Recheck.
- **Alerts** go to the alerts channel, then the home channel; if both refuse, the post's state, `/settings` and the
  posts list still say it. An alert's later steps edit it; an edit that fails sends a new one.
- **Card edits**: `busy` tries once more a minute later (`<id>:card`); 10008, 10003, not added or can't see sets
  `card_gone`, stops edits and alerts the host once (§5.4.3); anything else is logged. None fails the event.
- A reminder that can't be posted tries the next place; with none left it is `undelivered`, and a repeating one stops.

### 8.6 Timers at scale: once, and after downtime

Core keeps any number of timers on one alarm, and core v2 runs them in short alarm runs (about 8 s each), so a send
never starts without time to finish and other events run between bursts. What the module adds:

- **One occurrence, once.** A post's timer carries its occurrence (`{ at }`). The handler runs only when the row is
  still `scheduled` with `next_at = at`; it moves `next_at` to the next occurrence and sets that timer **before** it
  posts, in the same event. Core keeps one timer per kind and key, so a moved timer never fires twice; the check
  also rejects an old retry after a change. The timer has one kind and key; replacing it leaves no old retry behind. A reminder's
  timer checks `state = 'pending'` and `due_at`; an event's checks `next_step` and `next_at`.
- **What the platform guarantees.** An event's writes are saved only if it ends well; Discord actions are not undone.
  When a node dies mid-event, the platform delivers that same event again, and its sends carry the same Discord
  nonce (Discord keeps a nonce a few minutes), so a node dying mid-send doesn't post twice. Core's own recovery is
  different: a timer run cut off by its time limit, or whose save failed, comes back on the alarm core set a minute
  ahead before it started, a new event whose sends carry new nonces. Its writes (the `next_at` move included) were
  undone, so the occurrence check passes again and a send that had gone out posts again. Core v2's short alarm runs
  (8 s of a 30 s event) make that a rare storage error after a send (§11).
- **A handler that throws.** Core deletes the timer before running it, and the throw undoes everything the handler
  wrote, the next occurrence's timer and the `next_at` move included. So the send and anything after it run inside
  a `try`: a refused or failed send is caught and handled (§8.5), and only a bug throws. Then the hourly sweep's
  repair finds the post more than 10 minutes past its time and sets it again, so the occurrence is late, not lost.
- **Late.** `lateness = now - at`. Repeating posts post when late by no more than their grace (§6), else skip that
  one, note it on the post and go on; a backlog is never posted, and the next occurrence is computed from now. Retries
  of a refused occurrence post whenever they come. One-offs post up to 2 hours late, else become `missed` and tell
  staff. Reminders always come, marked late past 5 minutes. Event reminders see §5.4.3; card edits always apply; a
  weekly event's next card always posts (for the next occurrence still ahead).
- **The hourly sweep** (core v2's `sweep` hook, bot-wide, over events' own tables; it has its own schedule, so it
  runs even when core's timer alarm is lost; about 5 queries):
  1. Makes and updates `CODE_POSTS` (by `code_key`; a deleted one stays deleted while its key remains). After
  the walk, removes rows, timers and problems whose guild and key left `CODE_POSTS`, continuing when the call
  budget is low. A new one's channel is checked
     first: one the bot can't post in is saved paused with its reason, and staff are alerted, within the hour.
  2. Repairs: a `scheduled` post, `pending` reminder or upcoming event step more than 10 minutes past its time gets
     its timer set again for a second from now (the same kind and key, so never a second one; this also re-arms core's
     alarm if it was lost). 100 a page, checking `core.callsLeft()` and `core.timeLeft()` and continuing from a cursor in a timer. `posts` does the same for its own server.
  3. Once a day (the sweep with `daily` true, the first of each UTC day): the deletions of §7.

### 8.7 The queue and the bus

- Event pings and waiting-list notifications use core's send queue. Each job posts one message, and a cursor
  continues large pings. Future event reminders by DM would use the dm lane.
- Core v2's bus ([seams.md](seams.md)): `core.emit("events:going", { guild, event, title, user, name })` when someone
  first becomes Going (not a repeat press, not going → maybe → going, not a move up from the waiting list; `went` is kept in the sign-up row) and `core.emit("events:started", { guild,
  event, title, going })` at the start (`event` the event's number, `going` user ids), for the bot's own code to
  reward attendance with XP or coins. Nothing listens by default.

### 8.8 AI and cost

AI only reads times. Posts, reminders and events never wait on it. `ctx.decide` is $0.042 per million input tokens
(camelRun's decisions guide); the `ctx.ai` figure is an estimate (a short prompt and answer on the bot model, about
$0.0001).

| Server | A day | AI | Discord actions | AI cost a day |
|---|---|---|---|---|
| 100 members | 3 reminders, 1 daily post, an event a week | ~0 | ~10 | under $0.0001 |
| 5,000 members | 80 reminders, 5 posts, 2 events with 100 sign-ups | ~8 decides, ~2 ai | ~400 | under $0.0005 |
| 50,000 members | 800 reminders, 10 posts, 5 events with 1,000 sign-ups | ~80 decides, ~15 ai | ~3,000 | under $0.005 |

Plus 24 sweeps a day for the whole bot. **When the AI budget runs out**: AM-or-PM takes the sooner time (the button
still fixes it), and times code can't read get the "Try something like…" answer. Nothing else changes.

## 9. Changes people will ask for

1. **"Post a good morning at 8 every day in #general."** `CODE_POSTS` in `config.ts` (the builder knows the server and
   channel ids); the sweep starts it within the hour, or fire `core:sweep` in a preview. Or staff use `post`.
2. **"Ping @Members / @everyone with announcements."** Set `ROLE_PINGS = true` to show Ping a role and ask for
   `mentionRoles`. `EVERYONE` separately asks for Mention Everyone. Previews and settings name the selected role
   without mentioning it; only the actual ping mentions it.
3. **"Send reminders by DM."** `DMS = true` in `config.ts` (servers grant Manage Messages).
4. **"Our time zone is X."** `/settings` > General; a zone not in the list goes into core's zone list.
5. **"Change what the reminder (or event reminder) says."** `TEXT` in `config.ts`.
6. **"Remind 1 day and 1 hour before events."** The Event reminder setting has it; other times go in its choices in
   `settings.ts` and `REMINDER_TIMES` in `rsvp.ts`.
7. **"Let members host events."** Server Settings > Integrations (no code), or `HOSTS = []` in `config.ts`.
8. **"Post a random fact (or question, or quote) each day."** A `CODE_POSTS` entry whose `texts` the builder writes
   (60 of them), with `ROTATION = "random"`; or staff write them in one post separated by `---`.
9. **"Our raid is every Friday at 8."** `plan` with "every friday 8pm" (v1). Roleplay sessions with votes and a live
   state are rp-community's `sessions`.
10. **"Write the daily post with AI."** Later (§14). Until then, the builder writes the variants in `CODE_POSTS`.

Also likely: translate the bot (`TEXT`), plain posts by default (`postStyle`), a different colour (`views.ts`), staff
birthdays (the later `birthdays` module, §14).

## 10. Edge cases and abuse

**Every failure path, and how it ends:**

| What happens | What the bot does | Who hears | How it ends |
|---|---|---|---|
| Post's channel not added, hidden, or Send Messages taken away | Caught at save when it can be (§8.4). Later: alert, two more tries | Author in the alerts channel at the first refusal; `/settings`; the posts list | Paused (repeating) or `failed` (one-off) after about 70 minutes; no timer; Resume or Recheck |
| Post's channel deleted | Paused or `failed` at once | Same, with a select to pick another channel | Same |
| The bot removed from the server | Every send refused | Alerts can't reach anyone there | Posts pause, reminders go `undelivered` (repeats stop), weekly series pause; the daily cleanup deletes rows on schedule. Nothing runs again |
| Alerts channel refuses too | Alert goes to the home channel; then nowhere | `/settings`, the posts list | As the post |
| Event card deleted, or its channel lost | `card_gone`, edits stop; reminders still post where they can | Host, once, with Post the card again | Card posted again, or the event ends on time |
| A sent post's message deleted | Nothing until someone edits it | `That message was deleted, so there's nothing to edit.` | — |
| Reminder's channel lost | Reminders channel, then DM (with `DMS`), then `undelivered` | The member on their next command; staff in `/settings` | Done; a repeating one stops |
| Discord or camel says slow down, 5xx, timeout | Again a minute later; busy never counts as a refusal | Nobody, unless it becomes a refusal | Posted a few minutes late, or the refusal path |
| The bot down for a while | Alarms fire once, late (§8.6) | One-offs past 2 hours: staff; repeating: a note on the post | Late rules; no burst |
| A timer handler throws (a bug) | Logged with the module's id; the next occurrence was already set | Bot's logs | Next occurrence posts; the sweep repairs a stuck one |
| A run cut off by the 30 s limit | Writes undone; the alarm comes back in a minute | — | Rare double post (§11) |
| Staff press Recheck in `/settings` | `recheck` hook checks and resumes (§8.5) | The panel | Resumed, or the problem stays with today's reason |
| A code post's channel isn't the bot's | Saved paused by the sweep | Staff alert within the hour | Builder or staff fix the channel, then Resume |

**And the rest:**

- **The bot's channels change**: Resume and Check again re-check; the check cache is 10 minutes.
- **Spam**: `remind` has a 5 s cooldown, 25 a member, 2,000 a server, repeats at most hourly, mentions of others
  defused. RSVP presses are cheap and idempotent; one person pressing 50 times changes nothing after the first.
- **Many servers at 9:00**: core v2's short runs; `slow down` is busy and retried in a minute; webhook posting caps
  (about 30 a minute in one channel) do the same. Reminders a minute or two late in a burst are fine; they say late
  only past 5 minutes.
- **Many failures at once** (the bot removed from a channel holding 20 posts): 3 alerts and one "More posts" line an
  hour, never 20.
- **Raids**: nothing here reacts to joins.
- **Wrong reading of a time**: shown before saving with the alternative as a button; Undo on reminders; Change on
  posts and events (those going are pinged when an event moves).
- **Daylight saving and zone changes**: wall-clock rules (§8.2). A server that changes its zone keeps old posts in the
  zone they show; Change with a new time moves one to the new zone.
- **Two staff editing one post**: the last save wins; the card says who changed it. Two previews by one person: only
  the newest works.
- **Event full, then spots raised or lowered**: raising moves people up from the waiting list in order (pinged);
  lowering keeps everyone already going and stops new ones.
- **Huge events**: the card shows 30 names a line, Who's going pages by 100, reminders ping 400 at most.
- **A post with 3,000 characters and a ping list**: the pings are separate messages, so the post itself always fits.
- **Variants**: 50 at most; a variant that's empty after `---` is dropped.
- **Picture links**: validate an HTTP or HTTPS web address before saving or changing a post. The platform accepts
  HTTPS images only, so an HTTP picture is displayed as a link. Invalid: `⚠️ The picture link must be a web address
  that starts with https.` The other fields are kept, and a bad picture keeps the old picture (or none in a new draft).
  Hosts may contain underscores or non-Latin characters.
- **A picture link that dies**: Discord shows no image; the post still goes. The composer warns about Discord file
  links.
- **Role mentions in names**: post names, saved event titles and host ping text replace `<@&id>` with `@role`.
  With everyone pings off, posts defuse @everyone and @here even when another module enables them.
- **An event's host leaves**: the server's owner and staff still manage it.
- **A reminder is public**: the confirmation says so. Members who want private ones need `DMS` (§9).
- **Previews**: the composer and forms run as live; timers fire by hand (`core:timer`), and the sweep by name
  (`core:sweep`).

## 11. Platform gaps

| Wanted | Workaround |
|---|---|
| **Discord's own scheduled events** (create, update, list; Interested). Asked for twice in 4 days. No SDK call. | Our own event cards, Discord timestamps for times, and the Where field takes a Discord event link shown as a button, so a server can have both. |
| **Role and @everyone pings.** Bots may ping users only (3 people asked). | The 🔔 ping list (opt-in users), people going for events; the composer says role mentions don't notify. |
| **A "can I post there?" check** (added, View Channel, Send Messages). | `fetchMessages(channel, { limit: 1 })` with `history: true` catches not added, can't see, deleted. Send Messages shows on the first post, handled by §8.5. |
| **The presser's permissions on a button.** Discord sends them with each interaction; the SDK doesn't pass them. | Public staff buttons check author or owner (§5.6). Ask: `event.member.permissions`, so modules could check Manage Messages without `roles`. |
| **post()'s refusals don't reach the platform's owner notices**, which read failed events. | The module tells staff itself (§5.2.3) and `/settings` shows it. Ask: the platform also reads `core_problems` for owner notices and emails. |
| **Pin, and Publish in announcement channels.** | Staff do it on the message; the "Posted" answer says so. |
| **Pictures uploaded for a later post** (attachment links expire in a day; `ctx.fetch` takes 1 MB and gives a file only for that event). | Pictures by link, with a warning for Discord file links. Ask: a larger `ctx.fetch`, or files a bot can keep. |
| **"Remind me about this message"** (message context menus). | Paste the message link into `what`. |
| **Forms that start filled in.** | Change forms keep empty fields; the card shows what's there now; **Copy the text**. |
| **Manage Events as a command permission.** | `requires: ["manageMessages"]`; admins change it in Integrations. |
| **A member's time zone or locale** (Discord sends a locale with interactions; the SDK doesn't pass it). | The time zone select, labelled with each zone's time now. |
| **`Temporal` types in the bot check** (it runs, but the ES2023 library doesn't declare it). | `Intl.DateTimeFormat` in core's `time.ts`. |
| **A deleted message isn't heard** without `edits: true` (an event for every edit and delete in the bot's channels). | Found at the next edit (§5.4.3). |
| **Exactly-once sends** across a run cut off after sending. | Core v2's short runs and the occurrence check (§8.6); the rest is a storage error after a send, rare. |

Uses from core v2 (not gaps): the server's time zone, `time.ts`, short alarm runs, the `recheck` and `sweep` hooks,
the bus. Asked of core v2: a way for a module to set General's time zone (the composer's pick).
`sooner` isn't needed here: every timer has one owner that moves it on purpose.

## 12. Out of scope

- Discord's native events (platform gap), calendar sync and .ics files (not an allowed attachment), a web dashboard.
- Feeds and alerts (YouTube, Twitch, RSS, game news): a social or feed template, with timers like these.
- Role slots (tank, healer), brackets and matchmaking: games and tournaments templates use these events' sign-ups.
- Roleplay sessions with votes, live states and attendance: rp-community's `sessions`.
- "When can everyone make it?" polls: a polls template.
- Countdown channels (renaming a channel, which Discord allows twice in 10 minutes) and channel stats.
- Image generation in posts (the 30 s limit killed such schedules in production).
- Reminders for other people or for roles: a member reminds only themselves; staff remind a channel with a post.

## 13. Acceptance scenarios

Time is real in `TemplateRig`; "due" means the alarm is fired with `rig.alarm()` and, where lateness matters, the row's
`next_at`/`due_at` and timer are moved into the past with `rig.exec` first. Server zone New York unless said; Ada owns
the server, Bo is staff, Cy is a member.

**Posts**

1. **Post now.** Given the composer form with text "Server update", no when, no channel, in #general. When Post now is
   pressed, then one card is sent to #general with "Server update", the preview says "Posted in", and `events_posts`
   has it `sent`.
2. **Schedule, then send once.** Given "every monday 9am" in #news (bot channel). When saved, then `core_timers` has
   `(events, guild, post, <id>)` due at the next Monday 9:00 New York (not decades out); when it fires, one message is
   sent, `next_at` is a week later, and firing the old timer data again sends nothing.
3. **DST.** A daily 9:00 post in America/New_York from 2026-10-31 (clocks go back on Sunday Nov 1) has occurrences at
   13:00 UTC on Oct 31 and 14:00 UTC on Nov 1 and Nov 2 (core `time.ts` unit test, no rig). A 2:30 daily post on
   2027-03-14 (spring forward) goes at 3:30 that day.
4. **Not added, caught at save.** Given #news not a bot channel (fetchMessages refuses "isn't added"). When the
   composer targets #news, then the preview shows the not-added line, Schedule it is replaced by Check again, and
   nothing is saved.
5. **Check busy.** Given fetchMessages throws "slow down". Then the preview asks for Check again, nothing is saved unchecked, and a timer checks again a minute later.
6. **Refused, tried, paused.** Given a daily post whose channel `refuse`s with 50013. When it comes due, then the
   alerts channel gets one alert pinging its author with "tries again", and its one `post <id>` timer is due in 10 minutes;
   at that retry the alert is edited ("tries once more") and the next is an hour later; at the third refusal the post
   is `paused`, the alert is edited to the paused text with Resume, no `post` timer remains, and `/settings` shows
   `post-<id>`. Exactly one alert message was sent. The next day sends nothing.
7. **Deleted channel pauses at once.** Same with 10003: paused at the first, with a channel select on the alert.
8. **Fixed between tries.** Given the first try refused and the channel then fixed, when the retry runs, then it posts,
   `fails` is 0, and the alert says "went out after all".
9. **Resume.** Given that paused post and the channel fixed. When Ada (the author) presses Resume on the alert, then
   the check passes, the next occurrence is set, the core problem is cleared, and the next due post is sent (not
   `stopped`). Cy pressing it gets `Only <@author> or the server's staff can change this post. The server's
   owner picks staff roles in /settings.`
10. **Recheck.** Given that paused post, when Recheck is pressed in `/settings`, then with the channel fixed the post is
    scheduled again; with it still refused the post stays paused and `/settings` shows today's reason.
11. **Busy is retried.** Given a send that throws "slow down" once. Then its `post <id>` timer runs a minute later and
    posts once; `fails` stays 0; no alert.
12. **Late daily post.** 3 hours late: nothing is sent, the post notes "Missed", and its next occurrence is tomorrow.
    90 minutes late: sent.
13. **Late one-off.** 90 minutes late: sent. 3 hours late: `missed`, staff alerted, a Post now button.
14. **Many at once.** Given 20 posts due at once in 20 servers and a send that takes 1 s (a slow stub). When alarms
    fire until none is due, then all 20 are sent exactly once, each at most one alarm run past its time.
15. **Sweep repairs.** Given a scheduled post with `next_at` 20 minutes ago and no timer (deleted with `rig.exec`).
    When the sweep (`core:sweep`) fires, then a timer is set and the next alarm posts it once.
16. **Variants.** Given text "A\n---\nB\n---\nC", daily. Then the posts go A, B, C, A.
17. **Ping list.** Given 85 members with 🔔 on and a one-off post with the list on. Then the post is followed by two
    messages of mentions (80 and 5). Cy pressing 🔔 twice gets the on, then the off answer.
18. **Two drafts.** Given Bo opens the composer twice, when he presses Schedule it on the first preview, then he gets
    "You started a newer post" and nothing is saved.
19. **Alerts fall back.** Given the alerts channel and the failing channel both refuse, then the alert goes to the
    home channel; with that refusing too, nothing throws and `/settings` shows the post's problem.
20. **Alert cap.** Given 5 posts fail in one hour in one server, then 3 alerts and one "More posts" line are sent.
21. **Code posts.** Given `CODE_POSTS` with one daily post. When the sweep runs twice, then exactly one row and
    one timer exist; after staff delete it, the sweep doesn't make it again. A code post to a channel the bot isn't
    added to is saved paused with its reason, and staff are alerted.

**Reminders**

22. **Relative.** `remind when:"in 2 hours" what:"oven"`: a reminder due in 2 h ±1 s, and the reply says it posts
    here where everyone can see it; when due, a message in the channel pings the user with "oven" and four buttons;
    another user pressing Done is told it isn't theirs.
23. **Snooze.** Pressing Snooze 1 hour sets it pending again, due an hour later, and edits the message.
24. **AM or PM.** `remind when:"at 7" what:"take my meds"` at 2:20 PM: `ctx.decide` is called once; with it failing,
    the reminder is 7:00 PM today and the reply has "Make it 7:00 AM".
25. **Unreadable, budget out.** `remind when:"when the moon is full"` with `ctx.ai` throwing: the "couldn't tell"
    answer, nothing saved.
26. **Where the bot can't post.** In a channel that isn't the bot's, with no reminders channel set: refused with the
    "can't post in this channel later" answer; with one set: saved to post there.
27. **Mentions defused.** `what:"<@other> look"`: delivered text has no `<@other>`.
28. **Undelivered repeat stops.** Given a daily reminder whose channel refuses and no reminders channel. When due,
    then it is `undelivered` with no later due time, and the owner's next `reminders` shows the warning once.

**Events**

29. **Sign-ups and waiting list.** Given an event with 2 spots. When A, B and C press Going, then A and B are going, C
    is waiting number 1; when A presses Can't go, C is going and the channel gets "A spot opened up" pinging C.
30. **Event reminder.** Given 3 going and a 30-minute reminder. When it's due, then one message pings exactly those 3.
    When it fires 20 minutes after the start, nothing is sent.
31. **Weekly.** Given "every friday 8pm" planned. When its end timer runs, then a new card for next Friday 8:00 PM is
    in the same channel with nobody going, its timers are set, and the old card says "Next one". After Cancel this
    one, the next card still posts; after Stop repeating, none does.
32. **Deleted card.** Given the card's edit throws 10008. When the start timer runs, then `card_gone` is set, the event
    doesn't fail, the host gets one alert with Post the card again, and the end timer makes no edit. Pressing it posts
    a new card with names and no mentions, and `card_gone` is 0.
33. **No same-channel exception.** Planning an event in a channel the bot isn't added to shows Check again and saves
    nothing.

**The module**

34. **No message handler.** The composed bot's handlers have no `message` from this module, the manifest has four
    `events-` forms, and draft-lint passes with no warnings.

## 14. Scope

**v1 must have:** the composer (form, preview, check, post now, schedule, the time zone select, Copy the text), once,
daily, weekdays, weekly (days, every 1 or 2 weeks), monthly and every-N-hours repeats in a named zone; the posts list
with change, pause, resume, post now, delete, and edit or delete a sent post; failure handling as §8.5 with one alert
per failure, edited as it goes, the cap and the fallbacks; Resume and `recheck`; late rules; the hourly sweep with
repairs, cleanup and `CODE_POSTS`; `remind` (parser, `ctx.decide` AM/PM, `ctx.ai` fallback, snooze, repeats, the list,
member zones, the reminders channel fallback); events (form, preview, card, Going, Maybe, Can't go, spots, waiting
list, reminder pings, start and end states, change, move, cancel, ping going, Who's going, upcoming, Post the card
again, **weekly repeats**); variants; the 🔔 ping list.

**Later:**

- **Birthdays**, as their own small `birthdays` module (11 bots platform-wide): save a month and day, a daily wish at
  an hour in the server's zone, an upcoming list, and a birthday role behind `roles: true`. Its daily wish pauses after
  3 refused days, as posts do, so a server that dropped the bot isn't tried forever.
- AI-written posts: a "prepare" timer 10 minutes ahead runs `ctx.ai` and stores the text, the post goes on time, and a
  failure falls back to the variants or skips with a note.
- DM reminders for events through the queue; agent tools (`events_remind`, `events_upcoming`) so an AI character can
  set reminders in chat; closing sign-ups by hand; staff seeing and deleting members' reminders; message-link
  reminders; an "Add to Google Calendar" link (a URL, no inbound web); several times a day ("every day 9am and 9pm");
  replacing yesterday's post with today's; picture uploads (§11).

**If v1 must be smaller, cut in this order:** variants; monthly and two-weekly repeats; repeating reminders; the ping
list; the `ctx.ai` fallback (keep `ctx.decide`); Maybe. Never cut the channel check, the alert-and-pause, Resume and
`recheck`, the late rules, the sweep or weekly events: they are why this template exists, or the founder's call.

**Seams with other templates.**

- **Giveaways** share the timer patterns: `new Date(ms)` for every timer, the next step or retry set before acting,
  late notes only past 5 minutes, failures through `post()` and `/settings`. A giveaway can be announced by a
  scheduled post. Giveaways self-heal on read and re-arm a retry first; events do both through the occurrence check
  and the sweep.
- **rp-community**: its `sessions` own a roleplay session's life (start now or a vote, live, full, attendance, end)
  and keep their own card. Events own anything planned for a set time with sign-ups, a planned session included:
  when it's time, the host starts it with `/… session host`, Start now. They share core v2's time zone and the ping
  format (80 mentions a message, 5 messages), and keep separate 🔔 lists.
- **Moderation**: nothing beyond core; staff checks are `core.isStaff` in any bot.
- **Welcome**: its card can point to `upcoming`.
- **Leveling, economy**: attendance rewards through `events:going` and `events:started` on the bus, in the bot's own
  `custom` module (an `economy:reward`, say).
- **Games and tournaments**: sign-ups with spots and a waiting list; a check-in before the start.
- **ai-character, ai-helpdesk**: agent tools, later. **voice-character**: event reminders post in the voice channel's
  text chat. **Applications**: interview times use core's `when.ts`.
- Tickets, store, collecting and verification share nothing but core.

**Catalog entry:** `{ "id": "events", "title": "Events and scheduled posts", "order": 70, "summary": "Posts staff
write in Discord with a preview (now, later, daily, weekdays, weekly, monthly or every few hours, in the server's time
zone), checked before saving, with an alert and a pause if Discord refuses; members' reminders with snooze; events
with Going and Maybe, spots, a waiting list, reminder pings and weekly repeats." }`

**Files** (one job each, as leveling): `index.ts` (module, commands, routing), `settings.ts`, `config.ts` (`TEXT`,
switches, `CODE_POSTS`, limits), `store.ts` (migrations, queries), `channels.ts` (the check),
`deliver.ts` (post() results, tries, alerts, `recheck`), `posts.ts` (composer, list, timer), `reminders.ts`,
`rsvp.ts` (events), `views.ts`, `sweep.ts`, `README.md`.

## Review

Second author's pass, 2026-10-28.

**What changed, and why**

- **Failures reach a person at once.** The original alerted only at the pause: a daily post refused for Send
  Messages paused after 3 days, unseen for two of them. Now every post gets one alert at the first refusal, two more
  tries (10 minutes, an hour), and the same alert is edited to paused or gave up. Plus a fallback when the alerts
  channel fails too, a cap of 3 alerts an hour (a lost channel can't send 20), and the failure walk in §10.
- **Two quiet holes closed.** `/settings`' Recheck only cleared the line, so a paused post stayed paused with no
  problem shown: it now goes through core v2's `recheck` hook. And post() keeps answering `stopped` for 6 hours after 3
  refusals, so Resume now clears post()'s problem; the module no longer overwrites that problem with `core.problem`,
  which would reset post()'s count.
- **The channel check was wrong in two places.** Missing Read Message History makes `fetchMessages` return an empty
  list, not 50013, so any list passes and a busy answer passes softly. The "same channel always works" exception
  stayed for Post now only: events and reminders run later from timers, where it doesn't hold.
- **Weekly events are in v1** (the lead's decision), with Only this one or Every week on a move, Cancel this one, Stop
  repeating, and the next card posted at the end.
- **Birthdays moved to a later module.** 11 bots platform-wide, 4 of them here, and their daily wish was the one path
  that retried forever in a server that dropped the bot. That drops a command, four settings and a timer per server.
- **Aligned with core v2**: the time zone and its select are core's, short runs replace the module's own 18 s rule,
  `recheck` is used, and the bus gets two events. Forms went from 5 to 4 (one Change form instead of Change text and
  Change time), and the event form now handles changes without retyping required fields. Close sign-ups moved to later.
- **Composer**: variants explained only on repeating posts, not in the Message field; **Copy the text**, since forms
  can't start filled in; draft numbers so an old preview can't save a newer draft; the time zone pick reads When
  again; plain copy for "added" ("Someone who manages the server", not "its owner").
- **Smaller fixes**: `new Date(ms)` for timers (giveaways' lesson); `Intl`, since `Temporal` has no types in the
  bot check; repeating posts' grace from 30 minutes to 2 hours (a 45-minute outage no longer costs a weekly post);
  the late note on reminders at 5 minutes, as giveaways'; repeating reminders stop when they can't be delivered; the
  reminder reply says it's public; `ctx.decide` and `ctx.ai` costs corrected (the AI line is now marked an estimate);
  the rp-community seam rewritten to match its spec; a gap for the presser's permissions.

**Seams pass** ([seams.md](seams.md), 2026-10-28): §8.6's nonce line was wrong for core's own retries (a cut-off
run comes back as a new alarm event, with new nonces) and its "set first" doesn't survive a throw (a throw undoes the
handler's writes), so sends are caught and the sweep repairs; `events:start` is `events:started` and both events are
typed; `when.ts` is core's, built from §8.2; the sweep is core's hook; staff checks use `core.isStaff`, which needs no
flag; writing General's time zone from the composer waits on core; the rp-community line matches its spec.

**Judgement on the lead's questions**

- **Airtight?** With the changes above, every path in §10 ends with a person told and nothing retrying forever. The
  one known leak is a run cut off after a send, which can post twice (§11).
- **Time parsing in code** is tractable as a tokenizer of about 300 lines with the §8.2 table as tests; other
  languages fall to `ctx.ai`. The AM/PM `ctx.decide` call is sensible for reminders only, since they save with no
  preview; posts and events use a fixed reading plus a switch.
- **Cost** is zero per message (no handler), cents a month per busy server.

**For the founder or the lead to settle**

1. **Birthdays out of v1**, into a later `birthdays` module? (rp-community's spec doesn't claim them: no module owns
   birthdays in v1, seams.md section 9.)
2. **Reminders are public** in the channel unless `DMS` is on. Fine, or should a reminder show only "your reminder is
   here" with a button that shows the text privately?
3. **`when.ts` and `repeat.ts` in core**: settled. Core v2's `time.ts` has the repeats, and `when.ts` is built in core
   from §8.2 by events' implementer.
4. **One hourly sweep in core**: settled. Core v2's `sweep` hook, one schedule for every module.
5. **Platform asks**: the presser's permissions on interactions, and a way to keep an uploaded picture for a later post
   (owners will paste Discord links, which die in a day).
