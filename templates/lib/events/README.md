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
4. "Ping @Raiders when an event is posted": `ROLE_PINGS = true`, then the Ping a role setting (`mentionRoles`); @everyone: `EVERYONE = true`.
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
