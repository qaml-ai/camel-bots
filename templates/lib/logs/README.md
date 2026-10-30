# Logs

A server log in a channel staff pick ("Server log" in /settings; off until set). It shows deleted messages with what
they said, bulk deletes as one entry with a .txt of them, edited messages (before and after, only when the text
changed), joins and leaves (only new accounts by default), role changes, staff's bans, kicks and timeouts in Discord,
and server changes (channels, roles, permissions, webhooks, bots). Entries are posted within 5 seconds, 10 to a
message. It never logs bots, the log channel itself, "Channels the log skips", this bot's own actions, or a deleted
message it didn't see.

## How it works

- **With moderation in the bot**, moderation keeps the message cache and tells the log (`moderation:deleted`,
  `moderation:edited` on the bus). Messages moderation deleted itself aren't logged (its cards cover them).
- **Alone**, it keeps what people say for "Keep message text for" (24 hours) in `logs_messages`, only while a log
  channel is set: without one, a message costs nothing here.
- Joins and leaves need Discord's Server Members intent (`members`); role, staff and server changes need View Audit
  Log (`audit`). It reads nothing else and sends only to the log channel (`core.post`, purpose `log`).

## Where to change what

1. **What's logged by default**: the toggles and choices in `settings.ts`.
2. **What an entry says**: `copy.ts` (`LOG`), and the names of server changes (`SERVER_CHANGES`).
3. **Which audit changes are logged**: `logAudit` in `entries.ts`; add an action to `SERVER_CHANGES` in `copy.ts`.
4. **"New account" for joins**: `NEW_ACCOUNT_MS` in `entries.ts` (7 days).
5. **A second log channel** (say, edits apart): a new channel setting in `settings.ts`, and `flush` in `entries.ts`
   posts those entries there.
6. **How long text is kept** (alone): `keepText` in `settings.ts`. With moderation, its own setting is the one used.

## For other modules

- `core.module("logs")`: `joinLog(guild)` (`"all"`, `"new"` or `"off"`: welcome leaves out its own join lines when
  this is `"all"`) and `channel(guild)`.
- The bus: it answers `logs:use-channel` `{ guild, channel }` (moderation's setup makes #server-log) and listens to
  `moderation:deleted` and `moderation:edited`.

## Tables

`logs_messages` (its own cache, alone only) and `logs_buffer` (entries waiting to post, an hour at most).
