# Events

Events with sign-ups: a game night, a raid or a meeting, planned in Discord with a preview and checked before it
posts. The card has Going, Maybe and Can't go, spots and a waiting list; the people going are pinged before it starts;
it turns green when it's on and says when it ended; a weekly one posts next week's card at the end. It has no message
handler, so chat costs it nothing. Scheduled posts and reminders are the `announce` module.

## Commands (group `events`)

- `plan` (Manage Messages): opens the event form (Name, When, Where, Details, Spots). Its preview shows the card as it
  will look, where it posts, the reminder before it (a select), and whether the bot can post there. Then Post it.
- `manage` (Manage Messages, private): upcoming events and those of the last 7 days. Pick one for its Who's going card
  with the host's buttons.
- `upcoming` (anyone, private): the next events here, with links.

## How it works

- **When** is read by core's `parseWhen` in the server's zone; an hour without am or pm is PM (8 is 8 PM), with Make it
  8:00 AM. "for 3h", "2-5pm" or "8pm until 11pm" give the length (else `EVENT_LENGTH`, 2 hours). "every friday 8pm"
  makes it weekly; other repeats are refused (a repeating post does those).
- **The card** (views.ts `eventCard`): 30 names a line, mentions that never ping (edits don't). A Discord event link in
  Where shows as a Discord event ↗ button. Each press edits the card through the click and answers privately.
- **Spots**: when full, Going puts people on the waiting list; when someone going leaves (or spots go up), the first
  waiting is in and pinged in the event's channel.
- **Steps** (timeline.ts): one timer an event, for its next step: r1 and r2 (the pings before it, by the Event reminder
  setting), start, end. A ping more than 15 minutes into the event is skipped. The start emits `events:started`; the first time a person goes
  emits `events:going` (kept in their sign-up row; waiting-list promotions do not emit). The end posts a weekly event's next card; refused, the series pauses and the host is
  told, with Resume (and `/settings` > Recheck, purpose `event-<id>`).
- **A deleted card**: edits stop, the event goes on, and the host is told once with Post the card again (it posts with
  names, not mentions, so nobody is pinged again).
- **The host's buttons** (Who's going): ping everyone going, change (a new time on a weekly event asks Only this one or
  Every week, and pings those going), cancel (a weekly one: this one, or this one and stop repeating), stop repeating.
  The host or the server's staff (`core.isStaff`), checked on every press; under `manage`, any staff.
- **Host pings**: one per event every `PING_COOLDOWN` (5 minutes). The words and mentions are separate queued
  messages, 80 people at a time, continuing from a saved cursor. Waiting-list promotions also run in small batches.
- The hourly sweep (sweep.ts) sets again any step more than 10 minutes late, and once a day deletes events 30 days over.

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `config.ts`)

`page.tsx` is a bot's `ui/events.tsx` (`access="member"`, `order={42}`). **Members open it too**: everyone in the server sees
the tab **Coming up** (the events announced in channels they can see) with their own answer on each and Going / Maybe /
Can't go buttons, and a window per event with its fixed facts. Nothing else reaches them: the tiles, **Plan an event**,
**Past** and **Settings** need Manage Server, and the window's who's-going table, Add someone, Message, Change it and
Cancel buttons are left out of what a member is sent. Staff (Manage Server, plus Manage Messages: `HOSTS`) also get four
tiles (Coming up, Going, Waiting for a spot, Need a look), the "These need a look" list (a paused weekly series: Start
it again; a deleted card: Post the card again), and the other tabs. A bot whose builder set `HOSTS = []` has admin
actions for Manage Server alone. The host of an event who lacks those permissions keeps the card's buttons in Discord;
the page offers them nothing more.

Times: what members see (Coming up and the window's facts) is in their own time zone, as Discord shows `<t:…>`. Staff
pick and read times in the server's time zone (UTC while it is unset; the Plan tab's unset warning stays): the Plan
form's Starts (`plan_zone`), the Past table's When (`events_list`'s `zone`, which the column names), and for a host the
window's When, its Change it form and its "Change every week" form. Those use the row's `zone`: the zone a change saves
with, the server's (UTC while unset), not the event's stored one, so the window shows the same moment before and after a
save. A muted line under When names it (the row's `zone_label`: "New York time", or "UTC"). A member's row has neither,
so they read their own clock with no line.

Accepted: a member who presses one event id after another can tell a hidden event from a missing one by how long the
refusal takes (two permission reads against none). The words are the same, and nothing says a title, time or channel.
Checking visibility for every id would let made-up ids spend the bot's Discord reads.

Member rules (each has a test): a member only ever sees or answers events in channels they can see (`memberPermissions`
with the event's channel has View Channel; at most 3 distinct channels are read per call (the soonest events' first), rows in further channels
are left out for members, a failed read leaves rows out); an event that isn't announced (a paused series, or no card yet) is not shown to them, but one whose card was deleted is still on, so they can still answer it here (the page drops the link to the card);
`events_signup` checks in this order. The database first, with no Discord read: a missing event, and one that isn't
announced (paused, no card yet, ended, cancelled), are refused with "That event isn't on any more." Then the caller's View
Channel in the event's channel, for everyone (managers too): a hidden event is refused as "That event isn't on any more." for a
member, and no title or other detail leaks; a manager, who sees the event on the page, is told "You need View Channel in its
channel to answer." That refusal costs two Discord reads (the channel, then whether they manage the server). Then someone who
already gave that answer gets it back from the database (one Discord read in all), so a member who lost the channel learns
nothing from pressing again. Only after that, the wait for a changed answer and the timed-out refusal, so neither says an event
exists. The wait reads the caller's own `events_rsvps` rows and writes none: their answer to this event changed under 3 seconds
ago, or any answer of theirs under 1 second ago (an answer's time moves only when its status changes).
**Left over from security round 2:** one member scripting `events_list` or `events_signup` can still fill the bot's page
share of Discord actions (a platform follow-up: a per-viewer cap on page actions, or a short cache of a caller's own
permissions); the module cuts the cost per call (at most 2 Discord reads for a refused signup, at most 4 for a list) but can't close it. Member rows carry no user ids and nobody's answer but their own; `host_name` is there because the posted card says "Hosted by" to everyone.

Data (read-only, `guild_id = ?` first; a field that doesn't apply is left out, never null):

- `events_overview` (Manage Server): no args. `coming going waiting attention`, `attention_rows` (`id line can_resume
  can_repost`, 10 at most), `event_channel alert_channel reminder reminder_choices zone zone_choices plan_line plan_zone` (`plan_zone`: the server's zone, UTC while unset), `plan_hint?` ("Plan one in the Plan an event tab.", only while nothing is planned), and `problem_line?` (the newest problem core knows of for the module, in plain words, from `core.problems`: shown above the tabs). The tiles,
  the look list and the Plan and Settings forms' defaults and choices.
- `events_list` (anyone in the server): `view` (`upcoming`, `past`), `show` (`ended`, `cancelled`), `q`, `page`, `limit`.
  `rows` and `total`, and for `past` the server's `zone` (UTC while unset). `past` is for managers (others are refused: "Only server managers can see past events."): ended or
  cancelled events of the last 30 days, newest first. Row: `id title starts_at ends_at start_iso length place details
  spots? spots_line repeat_line? host_name channel_id message_id? going state_tag? state_tone? mine_tag? mine_tone?
  can_going can_maybe can_no`; for managers who also hold `HOSTS`: `can_host can_edit can_cancel can_stop can_all
  cancel_line zone zone_label` (`zone`: the server's, the zone a change saves with; `zone_label` names it).
- `events_people` (Manage Server): `event`, `page`, `limit` (50 at most). `rows` (`id user_id name avatar status tone at`: going, then
  waiting in queue order, maybe, can't go) and `total`. The window's table pages through every answer, so a 500-person event is never cut.
- `events_preview` (Manage Server): the Plan form's fields. The card as `eventCard` draws it with `preview: true`. No writes.

Methods (each returns `{ done }`, the words shown after the press; every one checks again, fresh):

- `events_save` (Manage Server + `HOSTS`): without `event` the card's Post it (`createEvent`: the 50-event cap, the channel
  check, the card posted, timers armed) plus the caller's View Channel and Send Messages in the channel; with `event` the
  card's Change (`changeEvent`). An edit's omitted `place`, `details` and `spots` mean removed (the form is prefilled);
  `scope: "all"` is the weekly one-day event's "every week from now on" and leaves the details alone. An unchanged time
  (to the minute) moves and pings nobody. An edited title, place or details keeps the saved text's mentions, times and
  links (`restoreMarkup`), and the details keep their line breaks. The page shows a time as its date in UTC (one it can't read as `[a time]`,
  a channel as `#channel`, a role as `@role`, a person as `@user`) and ids inside links as they are. The saved text's cleaned form and the new text are split into their
  common start, the edited middle and their common end: markup in the start and end goes back exactly where it was; in the middle it goes
  back only where its words stand as a whole word, each kind in its saved order and once for each time it was there. A page word never becomes markup anywhere else.
  If you reorder two channels in an edited sentence, they keep their old order (two roles or two people too). Check the result in Discord.
  If the restored text is over the limit (100, 100 and 1,000 characters) it is refused, never cut. A time reads longer on the page
  than in Discord, so saved words near the limit can show cut: editing that field is refused ("With its times this is too long to
  change here. Shorten it in Discord first."), and leaving it as shown keeps it whole.
  An `@everyone` or `@here` the saved words didn't have (each is compared on its own: `@here` swapped for `@everyone` counts) in the title, place, details or a ping needs Mention Everyone in the channel; saved words still save.
  A new event's channel must be one of the server's text or announcement channels (`listChannels`, so no thread): "Pick a channel in this server."
  A listing Discord refuses, here or in `events_settings`, is told in words ("The bot couldn't check that channel. Try again in a minute."); a busy one is thrown, as core throws it.
  An event made on the page never pings the events role (`ping_role` 0). Names on a card (members', and the host's) get a zero-width joiner after each `@`.
- `events_overview.empty` (a server with no tables yet) offers "Not set (UTC)" like the live answer. The Coming up list's
  empty text is "Nothing planned yet."; "Plan one in the Plan an event tab." is a separate line from `events_overview.plan_hint` (manager-only data), so members never see it.
- `events_cancel` (Manage Server + `HOSTS`): `event`, `what` (`this`, `all`, `stop`). The card's Cancel it, Cancel and stop
  repeating, Stop repeating (`cancelEvent`).
- `events_host` (Manage Server + `HOSTS`): `event`, `action` (`ping`, `resume`, `repost`, `answer`), `message`, `events_member`,
  `status`. The card's Ping everyone going (5-minute cooldown), Resume, Post the card again, and answering for someone
  (`answerEvent`); every one needs the caller to see and send in the event's channel, and `@everyone` or `@here` in a ping needs Mention Everyone there. Ping says it is queued; a repost already queued is refused (`core.queue.pending(guild, "repost")`).
- `events_signup` (anyone in the server): `event`, `status` (`going`, `maybe`, `no`), and nothing else: it answers for the
  caller only (`answerEvent`, the card's Going / Maybe / Can't go).
- `events_settings` (Manage Server): `events_event_channel`, `events_alert_channel` (omitted: cleared), `reminder`, `zone`
  (omitted or "" (Not set (UTC), shown while nobody chose a zone): unchanged). The settings page's `core.setSetting`; the zone through `core.setGeneral(guild, "timezone", …)`.
  This module has no `settingsChanged`, so there is nothing more to run.

Fields that are pickers, dates, durations or `multiple` carry the module's id (`events_start`, `events_length`,
`events_days`, `events_channel`, `events_event_channel`, `events_alert_channel`, `events_member`); the methods read them
back as `start`, `length` and so on. They are released names: add-only.

Safe to change: the page's layout and fixed words (keep each true for every case it shows on), page sizes, the words in
`PAGE`. Not safe to change, as bots keep old copies of the page: a released handler's name, args and fields (add-only);
`needs` (only grows); the checks inside each method (the event in this server, its state, the caller's channel
permissions, read fresh); `guild_id = ?` on every read; the member rules above; data stays read-only. A refusal goes
through `who.refuse` with `PAGE` words, never a card's text, which can hold mentions.

## For other modules

On the bus: `events:going` `{ guild, event, title, user, name }` (a first press of Going, not a move up from the
waiting list) and `events:started` `{ guild, event, title, going }` (user ids). Nothing listens by default: reward
attendance in the bot's own `custom` module (an `economy:reward`, say).

## Settings (/settings > Events)

Events channel, Staff alerts, Event reminder (none, 15m, 30m, 1h, 1d, 1d1h), Ping a role. The time zone is core's
(General page); the preview's zone select sets it.

## Where to change what

1. "Our raid is every Friday at 8": staff `plan` with "every friday 8pm"; no code.
2. "Remind 1 day and 1 hour before": the Event reminder setting has it. Other times: a choice in `TEXT.remindChoices`
   (config.ts) and its pings in `REMINDER_TIMES` (settings.ts).
3. "Let members host events": `HOSTS = []` in config.ts, or Server Settings > Integrations (no code).
4. "Ping @Raiders when an event is posted": `ROLE_PINGS = true`, then the Ping a role setting (`mentionRoles`); @everyone: `EVERYONE = true`. That covers
   `/plan` (it has its own On and Off). The page's Plan form pings nobody: to let it, add a Ping field to the form in page.tsx and `events_save`, pass
   `role: pingRoleOf(settings)` only when it is on, and check the caller first as announce's `checkPings` does (Mention Everyone for @everyone or a role
   that isn't mentionable).
5. "Change what the reminder says", any words, or translating the bot: `TEXT` in config.ts.
6. "Events last 3 hours": `EVENT_LENGTH` in config.ts. More upcoming events a server: `MAX_EVENTS`.
7. "Reward people who show up": listen to `events:started` in the bot's `custom` module.
8. The card's look (colours, lines): `eventCard` in views.ts.
9. Settings' defaults and labels: settings.ts.
10. "Our time zone is X": `/settings` > General.

## Tables (store.ts)

`events_events` (guild_id, id: the event, its time, zone, spots, reminder, weekly rule, next step, state),
`events_rsvps` (guild_id, event_id, user_id: going, maybe, no or waiting, when, and whether they have been going), `events_drafts` (plan's draft and
a pending move, a day), `events_checks` (the channel check, a day). Events and their sign-ups go 30 days after the end.

Busy checks wait and retry in a minute. Nothing is saved unchecked. Event ids count up across the bot and are never reused.
