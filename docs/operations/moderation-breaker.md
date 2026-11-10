# The moderation breaker: a hard stop on a bot's destructive actions

For operators. Code: src/discord/breaker.ts and `#guard` in src/discord/host.ts. Tables:
migrations/066_moderation_breaker.sql and 202611092100_public_links.sql.

A bot with `moderation` can ban and kick. The `mass_moderation` finding only tells us afterwards. The breaker stops a
bot while it is still going: the host counts each bot's destructive actions when they are called, and past a limit it
refuses them for a cool-off.

## What happens

- **Counted** (in a rolling 10 minutes, per bot, across its owner servers): members banned or kicked, channels deleted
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
  channels are never counted and never stopped in owner servers. Other servers also count the actions below.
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

## Other servers

An other server (a `bot_public_servers` row) has its own counter and stop per bot and guild. Its default limits,
10-minute window and 30-minute stop apply regardless of the owner's settings or node overrides. Its actions do not
count toward the owner's servers' counter, and its stop does not stop the bot in another server.

In addition to the actions above, these count there: timeouts and nickname changes as members (20); role removals
and roles created or edited with permissions as roles (5); setPermissions, lock/unlock, hide/unhide and channel
renames as channels (5). A stop refuses all these actions there. Owner servers retain the original action list.

Only trips in at least two different other servers within 24 hours turn off the public link and discard pending adds.
Owner-scope trips never turn it off, and repeated trips in one other server do not suffice. Existing bindings remain.
This is not a team block: the owner can turn it on in Settings. The trip notice says so.
`moderation_breakers.scope` is the other server's id, or an empty string for the owner's servers. Use both bot and
scope when lifting one stop. `link_off` records what the trip notice should say. `discord_actions.public_server`
keeps each action in its original counter even after the bot leaves. The watcher uses `moderation_breaker:<bot>:<guild>`
for an other server, so simultaneous trips stay separate.

## Why these numbers

| kind | limit in 10 min | a nuke without the breaker | why a moderation bot stays under it |
|---|---|---|---|
| members banned or kicked | 20 | 1,200 (moderation's 120 a minute; 3,000 at the camel app's highest, 10,000 at an own app's) | Outside a raid, a server bans a handful of people a day. In a raid, timeouts stop the raiders and aren't counted; the bans can follow at 20 per 10 minutes. Most servers here have under a few hundred members, so a higher limit would let a nuke empty one. |
| channels deleted (not the bot's own) | 5 | 1,200 | Nobody deletes six of a server's channels in ten minutes on purpose; a /nuke of one channel is one delete. Deleted channels can't be restored. |
| roles deleted (not the bot's own) | 5 | 1,200 | As channels: a cleanup of a few old roles fits, emptying a server's roles doesn't. A deleted role's members and permissions can't be restored. |
| emojis and stickers deleted (not the bot's own) | 10 | 1,200 | A cleanup of a few old ones fits; a server has 50 to 250 emoji slots and 5 to 60 sticker slots, so more would empty one. Deleted ones can't be restored. |
| scheduled events deleted (not the bot's own) | 5 | 1,200 | Servers schedule a handful at a time; their interested lists go with them. |
| other people's messages deleted | 500 | 60,000 (60 bulk deletes a minute) | Five full purges of 100, or an automod deleting 50 messages a minute for ten minutes. |
| members moved or disconnected in voice | 60 | 1,200 (moderation's 120 a minute) | An AFK mover or a "move everyone to the stage" moves tens; disconnecting a server's calls over and over is the abuse. |
| ER:LC bans, kicks and unbans run | 20 | 120 (PRC's 1 command per 5 s per server) | A staff command bans or kicks one player at a time; a script banning a server's players is the abuse. |
| Roblox group ranks changed | 60 | 1,200 (moderation's 120 a minute) | Promotions by staff commands, or a sync after a shift: tens. Demoting a whole group (a bad sync, a hijacked key) is the abuse, and the group's owner fixes each by hand. |

A /nuke of a channel (`cloneChannel`, then `deleteChannel`) counts as one channel: the copy is a create.

## Owners' raised limits

A bot's owner can change its limits for that bot alone on its page (Settings → Safety limits; `PUT /api/bots/{id}/safety-limits`;
src/shared/safety-limits.ts). Each breaker kind's limit goes up to 5 times its default (100 members, 25 channels, 25 roles, 50 emojis and stickers, 25 scheduled events, 2,500 messages, 250 people added, 300 moved in voice). Its moderation and role actions a minute (120 by default) go up to 300 on the shared camel app, whose bots share one Discord budget, and 1,000 on its own Discord app; the page offers 120 and 300, and on an own app 600 and 1,000.
A bot that moves to the shared app with more set is held to 300 from its next event (`moderationRate`, when it is read, and on the page, which says so); the stored value stays until its owner saves there.
"Wait instead of failing" is on by default: an action past the rate waits for room while its event has time, instead of throwing. It holds the bot's turn while it waits, so it gives up at once when a command, a click, a message addressed to the bot or an agent waits behind it, and after 2 s when 10 events do; its refusal says it couldn't wait. An owner can turn it off.
Saving a raise first shows a warning (what a nuke or raid could do, and that Discord's own rate limits still apply). They are
kept with who set them and when (`bot_safety_limits`), and every change in `bot_safety_limit_changes`. The host reads
them at an event's first moderation action; a limit the owner raised takes the higher of theirs and the node's (a rate stored below today's default is read as the default), the
others stay the node's. camel-builder can explain and link the setting but has no tool to change it. The watcher's
`raised_safety_limits` finding (quiet) and the digest's safety section list bots with raised limits (not a bot that only turned waiting off).

```sql
-- Bots with raised limits, and their history.
select bot, limits, set_by, set_at from bot_safety_limits order by set_at desc;
select * from bot_safety_limit_changes where bot = '<bot>' order by at desc;
-- Set a bot back to the defaults (for one built to wreck servers; pause it too).
delete from bot_safety_limits where bot = '<bot>';
```

Environment overrides (whole numbers above 0): `MODERATION_BREAKER_MEMBERS`, `MODERATION_BREAKER_CHANNELS`, `MODERATION_BREAKER_ROLES`, `MODERATION_BREAKER_EXPRESSIONS`,
`MODERATION_BREAKER_EVENTS`, `MODERATION_BREAKER_MESSAGES`, `MODERATION_BREAKER_JOINS`, `MODERATION_BREAKER_VOICE`, `MODERATION_BREAKER_RANKS`, `MODERATION_BREAKER_ERLC` and `MODERATION_BREAKER_COOLOFF_MIN`. They apply in owner servers; other servers keep the defaults. To set one in production,
add it to `app_env`'s default in infra/terraform/variables.tf by PR (not in prod.tfvars: a map there replaces the whole
default), then `infra/apply.sh` and a roll ([README.md](README.md#changing-production-settings-infraapplysh)).

## Looking at one, and lifting it early

```sql
-- Tripped now, or lately: what tripped it, how many against which limit, until when, and how the owner was told.
select * from moderation_breakers order by tripped_at desc;
-- What it did (the ledger keeps 30 days).
select action, n, guild, target, reason, done, at from discord_actions where bot = '<bot>' order by at desc limit 100;
-- Lift the stop now. Its earlier actions don't count again.
update moderation_breakers set until = now() where bot = '<bot>' and scope = '<guild>';
-- Use scope = '' for the owner servers' stop.
```

Lift one only when the owner's use is real (a big cleanup they asked for). For a bot built to wreck servers, leave it
stopped and pause the bot.
