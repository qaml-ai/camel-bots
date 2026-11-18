# Logs

A server log in a channel staff pick ("Server log" in /settings; off until set). It shows deleted messages with what
they said, bulk deletes as one entry with a .txt of them, edited messages (before and after, only when the text
changed), joins and leaves (only new accounts by default), role changes, staff's bans, kicks and timeouts in Discord,
and server changes (channels, roles, permissions, webhooks, bots). Entries are posted within 5 seconds, 10 to a
message. It never logs bots, a channel the log posts in, "Channels the log skips", this bot's own actions, or a
deleted message it didn't see.

## How it works

- **Four groups** (`GROUPS` in `entries.ts`): messages (deleted and edited), joins and leaves, roles and staff
  actions, server changes. Each posts in its own channel when one is set ("Channel for messages" and so on), else in
  the server log. Nothing is logged without a server log. Each channel posts with its own `core.post` purpose (`log`
  for the server log, `log-messages`, `log-joins`, `log-roles`, `log-server`), so one channel's refusals don't stop
  the others. An entry buffered before groups posts in the server log.
- **With moderation in the bot**, moderation keeps the message cache and tells the log (`moderation:deleted`,
  `moderation:edited` on the bus). Messages moderation deleted itself aren't logged (its cards cover them).
- **Alone**, it keeps what people say for "Keep message text for" (24 hours) in `logs_messages`, only while a log
  channel is set: without one, a message costs nothing here.
- Joins and leaves need Discord's Server Members intent (`members`); role, staff and server changes need View Audit
  Log (`audit`). It reads nothing else and sends only to the log's channels (`core.post`): no DMs, kicks or bans, so
  Camel's app limits (`docs/operations/camel-app-rules.md`) never refuse it.
- **After a settings change** (`settingsChanged` in `entries.ts`, run by /settings and by the dashboard): a new Keep
  message text for moves the kept messages' `until` (from when each was sent), and a log channel moved, cleared or
  set clears the log's problems (each was about the channel it had; the next entry tries the new one).
- **Recheck** on a log channel's problem in /settings posts what waited at once (`recheckLog`, the dashboard's Post
  them now for that channel).

## Where to change what

1. **What's logged by default**: the toggles and choices in `settings.ts`.
2. **What an entry says**: `copy.ts` (`LOG`), and the names of server changes (`SERVER_CHANGES`). Each entry's embed
   is built in one place, `ENTRY` in `entries.ts`; the dashboard's samples are built there too.
3. **Which audit changes are logged**: `logAudit` in `entries.ts`; add an action to `SERVER_CHANGES` in `copy.ts`.
4. **"New account" for joins**: `NEW_ACCOUNT_MS` in `entries.ts` (7 days).
5. **Which group an entry is in**: the group `entry()` is given in `entries.ts`.
6. **How long text is kept** (alone): `keepText` in `settings.ts`. With moderation, its own setting is the one used.

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `copy.ts`)

`page.tsx` is a bot's `ui/logs.tsx`, "Server log". Server managers open it (`access="guildAdmin"`, and every handler
needs `manageServer`). The log itself stays in its channel: staff read it there, under the channel's own
permissions, and the page never shows what a message said or a staff reason. Volunteer staff without Manage Server
keep reading the channel.

One column, from the top: a line saying so, and Open the server log (a link into Discord, once there is one); a
notice while there's no log channel, with Pick a log channel (the one way in then: the Server log card shows once
there is one); Needs fixing, whenever a channel the log posts in now refused (each in `PAGE.problem` words, with the
channel by its id and the steps to fix it in Discord, `PAGE.steps`, by the problem's kind; its description says what
to press after the fix: Post them now while entries wait, else Send a test entry); a notice while entries are stuck
waiting to post (the oldest over a minute old), with Post them now; then the sections.

- **Server log** (once there's a log channel): its channel, and Send a test entry.
- **Messages**: the deleted and edited switches, then (while either is on) Post in (The server log, or Its own channel
  and its picker), Channels the log skips, and Keep message text for (alone only: with moderation, a line says
  moderation's is used).
- **Joins and leaves**: a switch (off is Off; on keeps the choice it had, or Joins of new accounts), then, while it's
  on, one form: What to log (Joins of new accounts, Every join and leave) and Post in.
- **Roles and staff actions** (one switch for both: its hint says off also stops bans, unbans, kicks and timeouts),
  **Server changes**: a switch, and Post in while it's on.
- Each group folds out a sample of what it posts ("What it looks like"), built by the log's own entry code (`ENTRY`)
  with the viewer as the one who acts, a plain name (`PAGE.sample.member`) as the one acted on, and sample words
  (`PAGE.sample`): what lands in the channel, as Discord draws it.
- **Stop logging**, last.

Phase 2's tabs (an event index) can wrap this column later. Before the module's tables exist (nothing happened in the
server since logs was added) the page gets `empty`: every setting at its default, the no-log-channel notice, nothing
waiting, and no samples (they show the viewer). A press brings the tables up, as any method does.

Data (read-only, SQL only, no Discord call; a field that doesn't apply is left out, never null):

- `logs_overview`: no args. `waiting` (entries in the buffer), every setting the page edits (`logChannel?`,
  `logDeletes logEdits logRoles logServer logJoins logSkip keepText`, each group's own channel `messagesChannel?
  joinsChannel? rolesChannel? serverChannel?`), where each group posts (`messages_to joins_to roles_to server_to`:
  `log` or `own`), `keep_shown` (the Messages form with Keep message text for: messages on, logs alone) or
  `keep_line` (messages on, with moderation: the form without it, and the line), `joins_on`, `unset_line?` (no log
  channel; it says the channels picked below get nothing either when a group that's on has one), `problems?` (each
  channel the log posts in now that refused, from `core.problems`, newest first: `{ text, steps, channel? }`, `text`
  in `PAGE.problem` words, `steps` in `PAGE.steps` words by kind, `channel` the id core recorded), `problems_hint?`
  (with `problems`: what to press after the fix), `waiting_line?` (the oldest entry waited over a minute), and `samples` (`messages joins roles server`: each a message as `core.post` sends it, for
  `<Message>`). `empty`: `EMPTY` in `dashboard.ts`, from the settings' defaults.

Methods (both `needs` Manage Server, asked of Discord on every press; a timed-out manager is told so by camel, as
Discord leaves them no Manage Server). Logs' settings are Manage Server's, as /settings: there's no staff level, so
every manager may change them. Done answers `{ done }`:

- `logs_settings`: `action`:
  - `switch`: `key` (`logDeletes logEdits logRoles logServer`, or `logJoins`: off sets Off, on keeps the choice or
    sets Joins of new accounts) and `on`. The cards' switches.
  - `save`: `group` `log` (`logs_logChannel`), or a group (`messages joins roles server`) with `post` (`log` or
    `own`) and its channel `logs_messagesChannel logs_joinsChannel logs_rolesChannel logs_serverChannel` (needed with
    `own`; a picker `post` hides isn't sent, so `log` clears the group's own channel), `logJoins` (joins: the form sends
    it with `post`; an older tab sends it alone, which leaves the channel as it is, or sends Off), and `logs_logSkip` and
    `logs_keepText` (messages; with moderation in the bot a change to Keep message text for is refused, the same value
    is let through). Only changed keys are written. The forms.
  - `off`: the server log set to none. Stop logging.

  As /settings: every value checked first, a channel with `core.checkSettingIn` (it must be one of this server's),
  the rest with `core.checkSetting` (one that doesn't fit is refused in `PAGE.refusal` words: a channel the bot
  can't find, Keep message text for's range; nothing is written), each changed key written with `core.setSetting`, then logs' `settingsChanged` with the
  changed keys, the function /settings calls. Picker fields are named `logs_<key>` (one type per name across a bot's
  pages); the method maps them back.
- `logs_post`: `action` `now` (Post them now: each log channel's stop cleared, as /settings' Recheck clears it, then
  the flush the next entry would run: `postWaiting` in `entries.ts`, which Recheck runs too) or `test` (Send a test entry: one to the server
  log and to each on group's own channel, each stop cleared first: `sendTest`), once a minute per server
  (`core.cooldown` with a fixed key, so another manager waits too: a press within the minute posts nothing and its
  done words say when; a test that posts nothing is refused, which undoes the cooldown). Both need a log channel. When nothing
  posted, the press is refused and every write undone (the stops and their counts stay as they were); when some did,
  the done words name what still waits and why, in `PAGE.why` (`PAGE.problem` and a short fix; never Discord's or
  core's own words).

Safe to change: the page's layout and fixed words (each true for every case it shows on), the order of the sections, the sample words (`PAGE.sample`), and the words in `PAGE`.

Not safe to change, as bots keep old copies of the page: a released handler's name, args and fields (add-only: new
names, optional args and fields are free); `needs` (only grows); `guild_id = ?` on every read; data stays read-only
and asks Discord nothing (a busy server's live tab reads it every 2 seconds); the settings method checks with
`core.checkSettingIn` (channels: one of this server's) or `core.checkSetting`, writes with `core.setSetting` and runs
`settingsChanged`, never core's tables; a refusal goes through `who.refuse` with `PAGE` words. The names
`logs_events` and `logs_person` are kept for a later event index (recent entries and one person's, with the tabs in
front of these): don't use them for anything else.

## For other modules

- `core.module("logs")`: `joinLog(guild)` (`"all"`, `"new"` or `"off"`: welcome leaves out its own join lines when
  this is `"all"`) and `channel(guild)`.
- The bus: it answers `logs:use-channel` `{ guild, channel }` (moderation's setup makes #server-log) and listens to
  `moderation:deleted` and `moderation:edited`.

## Tables

`logs_messages` (its own cache, alone only) and `logs_buffer` (entries waiting to post, an hour at most; each row's
`data` holds its embed, a bulk delete's file, and its group, `to`).
