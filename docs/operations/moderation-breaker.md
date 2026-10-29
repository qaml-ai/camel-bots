# The moderation breaker: a hard stop on a bot's destructive actions

For operators. Code: src/discord/breaker.ts and `#guard` in src/discord/host.ts. Tables:
migrations/066_moderation_breaker.sql.

A bot with `moderation` can ban and kick. The `mass_moderation` finding only tells us afterwards. The breaker stops a
bot while it is still going: the host counts each bot's destructive actions when they are called, and past a limit it
refuses them for a cool-off.

## What happens

- **Counted** (in a rolling 10 minutes, per bot, across all its servers): members banned or kicked, channels deleted
  that the bot didn't make (`deleteChannel` with `manageChannels`), roles deleted that it didn't make (`deleteRole`
  with `manageRoles`; ledger action `deleteServerRole`), emojis and stickers deleted that it didn't make
  (`deleteEmoji`/`deleteSticker` with `manageExpressions`; `deleteServerEmoji`, `deleteServerSticker`), scheduled events
  deleted that it didn't make (`deleteScheduledEvent` with `manageEvents`; `deleteServerEvent`), and other people's messages deleted
  (`deleteMessage` one, `deleteMessages` each of its messages), and people added to servers (`addToServer`, own apps
  with `joinServers`: not destructive, but pulling people in en masse is that feature's abuse), and members moved or
  disconnected in voice (`moveMember` with `moveMembers`; ledger actions `moveMember`, `disconnectMember`), and Roblox group
  ranks changed (`ctx.roblox.setRank` with `robloxRanks`; ledger action `robloxRank`, target `group:user`), and ER:LC
  bans, kicks and unbans run (`ctx.roblox.erlc().command` with `erlcCommands`; ledger action `erlcBan`; other commands
  are `erlcCommand`, ledgered, not counted). Timeouts, roles, unbans, nicknames, DMs (their own 10
  a minute), locking, hiding, copying and editing channels, sends, replies and deletes of the bot's own messages and
  channels are never counted and never stopped.
- **The limits**: 20 members, 5 channels, 5 roles, 10 emojis and stickers, 5 scheduled events, 500 messages, 50 people added (`MODERATION_BREAKER_JOINS`), 60 voice
  moves and disconnects (`MODERATION_BREAKER_VOICE`), 60 Roblox rank changes (`MODERATION_BREAKER_RANKS`), 20 ER:LC bans, kicks and unbans (`MODERATION_BREAKER_ERLC`). The call that would pass one trips the breaker (a bulk delete is refused
  whole).
- **Tripped**, for 30 minutes:
  - every destructive call throws a HostError and nothing is sent to Discord: "camel bots stopped this bot's bans and
    kicks, deletes of channels, deletes of roles, deletes of other people's messages, adding people to servers, moving and disconnecting members in voice, Roblox rank changes and ER:LC bans, kicks and unbans for 30 more min (until …): more than 20 members
    banned or kicked in 10 minutes, its limit against runaway bots. Everything else still works (messages, timeouts,
    roles). Its owner can raise the limit for this bot in its settings (Safety limits)" (the kinds listed are those the ledger counts, `breakerMessage` in src/discord/breaker.ts; the reason is
    the one that tripped);
  - the bot can catch it and tell its users; uncaught, it is the event's error in the owner's logs. The trip is in the
    logs either way;
  - the owner is told once per trip, by DM and by email when we have one (src/ops/owner-notices.ts; off with
    `OWNER_NOTICES=off`, and for owners who turned notices off);
  - the watcher opens `moderation_breaker:<bot>` until the stop ends: `user_fault` for a bot on its own app,
    `platform_fault` (emailed at once) for a bot on the shared camel app, whose actions Discord holds camel to.
- **After the cool-off** the bot starts from zero: actions from before the stop don't count again.

The count is the ledger's (`discord_actions`, summing its `n`), read just after the action's row goes in and before
Discord is asked. Calls made at once can't all slip under the limit: each sees the others' rows. A refused action's row
is taken back.

## Why these numbers

| kind | limit in 10 min | a nuke without the breaker | why a moderation bot stays under it |
|---|---|---|---|
| members banned or kicked | 20 | 300 (moderation's 30 a minute) | Outside a raid, a server bans a handful of people a day. In a raid, timeouts stop the raiders and aren't counted; the bans can follow at 20 per 10 minutes. Most servers here have under a few hundred members, so a higher limit would let a nuke empty one. |
| channels deleted (not the bot's own) | 5 | 300 | Nobody deletes six of a server's channels in ten minutes on purpose; a /nuke of one channel is one delete. Deleted channels can't be restored. |
| roles deleted (not the bot's own) | 5 | 300 | As channels: a cleanup of a few old roles fits, emptying a server's roles doesn't. A deleted role's members and permissions can't be restored. |
| emojis and stickers deleted (not the bot's own) | 10 | 300 | A cleanup of a few old ones fits; a server has 50 to 250 emoji slots and 5 to 60 sticker slots, so more would empty one. Deleted ones can't be restored. |
| scheduled events deleted (not the bot's own) | 5 | 300 | Servers schedule a handful at a time; their interested lists go with them. |
| other people's messages deleted | 500 | 60,000 (60 bulk deletes a minute) | Five full purges of 100, or an automod deleting 50 messages a minute for ten minutes. |
| members moved or disconnected in voice | 60 | 300 (moderation's 30 a minute) | An AFK mover or a "move everyone to the stage" moves tens; disconnecting a server's calls over and over is the abuse. |
| ER:LC bans, kicks and unbans run | 20 | 120 (PRC's 1 command per 5 s per server) | A staff command bans or kicks one player at a time; a script banning a server's players is the abuse. |
| Roblox group ranks changed | 60 | 300 (moderation's 30 a minute) | Promotions by staff commands, or a sync after a shift: tens. Demoting a whole group (a bad sync, a hijacked key) is the abuse, and the group's owner fixes each by hand. |

A /nuke of a channel (`cloneChannel`, then `deleteChannel`) counts as one channel: the copy is a create.

## Owners' raised limits

A bot's owner can raise its limits for that bot alone on its page (Settings → Safety limits; `PUT /api/bots/{id}/safety-limits`;
src/shared/safety-limits.ts): each breaker kind's limit, and its moderation and role actions a minute (30), each up to 5
times its default (100 members, 25 channels, 25 roles, 50 emojis and stickers, 25 scheduled events, 2,500 messages, 250 people added, 300 moved in voice; 150 a minute), and "wait
instead of failing": an action past the rate waits for room while its event has time, instead of throwing. Saving a
raise first shows a warning (what a nuke or raid could do, and that Discord's own rate limits still apply). They are
kept with who set them and when (`bot_safety_limits`), and every change in `bot_safety_limit_changes`. The host reads
them at an event's first moderation action; a kind the owner raised takes the higher of theirs and the node's, the
others stay the node's. camel-builder can explain and link the setting but has no tool to change it. The watcher's
`raised_safety_limits` finding (quiet) and the digest's safety section list bots with raised limits.

```sql
-- Bots with raised limits, and their history.
select bot, limits, set_by, set_at from bot_safety_limits order by set_at desc;
select * from bot_safety_limit_changes where bot = '<bot>' order by at desc;
-- Set a bot back to the defaults (for one built to wreck servers; pause it too).
delete from bot_safety_limits where bot = '<bot>';
```

Environment overrides (whole numbers above 0): `MODERATION_BREAKER_MEMBERS`, `MODERATION_BREAKER_CHANNELS`, `MODERATION_BREAKER_ROLES`, `MODERATION_BREAKER_EXPRESSIONS`,
`MODERATION_BREAKER_EVENTS`, `MODERATION_BREAKER_MESSAGES`, `MODERATION_BREAKER_JOINS`, `MODERATION_BREAKER_VOICE`, `MODERATION_BREAKER_RANKS`, `MODERATION_BREAKER_ERLC` and `MODERATION_BREAKER_COOLOFF_MIN`. They apply to every bot. To set one in production,
add it to `app_env`'s default in infra/terraform/variables.tf by PR (not in prod.tfvars: a map there replaces the whole
default), then `infra/apply.sh` and a roll ([README.md](README.md#changing-production-settings-infraapplysh)).

## Looking at one, and lifting it early

```sql
-- Tripped now, or lately: what tripped it, how many against which limit, until when, and how the owner was told.
select * from moderation_breakers order by tripped_at desc;
-- What it did (the ledger keeps 30 days).
select action, n, guild, target, reason, done, at from discord_actions where bot = '<bot>' order by at desc limit 100;
-- Lift the stop now. Its earlier actions don't count again.
update moderation_breakers set until = now() where bot = '<bot>';
```

Lift one only when the owner's use is real (a big cleanup they asked for). For a bot built to wreck servers, leave it
stopped and pause the bot.
