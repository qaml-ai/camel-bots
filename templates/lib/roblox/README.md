# Roblox

Members link their Roblox account once on camel's own page (**Link with Roblox**, Roblox's sign-in; the page offers
words in the Roblox profile for anyone the sign-in turns away), and every camel bot in every server they share can use
it. This module turns that link into the server's roles: a Role for linked members, roles from Roblox group ranks that
keep themselves up to date, requirements (account age, in the group, banned on Roblox, one account per member),
`/… whois`, staff rank changes in the group from Discord with a Roblox Open Cloud key, a rank log, and a live game
status post. Nicknames from the Roblox name or rank are a switch in code (`NICKNAMES`). The bot never asks for a
password or a cookie, never checks a profile code itself, and never calls roblox.com with `ctx.fetch` (`ctx.roblox`
only: camel caches it and shares Roblox's limits between bots).

## How it works

- **The check** (`sync.ts`, `checkMember`): every way of being up to date runs it, and it is safe to run twice. Not
  linked: nothing changes (a member who never linked is never touched; someone who unlinked loses their Roblox roles,
  or keeps them with "Leave them until staff update"). Linked: a new account is read once (its age and a Roblox ban),
  the requirements run, then their ranks in every bound group (one read), and the roles that fit are given, the bound
  ones that don't taken (with Take roles that no longer fit). A rank changed on Roblox goes in the rank log.
- **When**: a member who talks and is due (Check ranks every, 12 hours; someone never linked, once a day) is queued,
  for one statement in the message event and no Roblox or Discord call; joins (the joiner is the event's person, so
  their link is free to read); presses; `verification:verified`; the hourly trickle (`SWEEP_PER_HOUR` the oldest);
  Update everyone. Raid mode holds the bulk ones. Roblox busy: said plainly, tried again in about an hour, never a
  failure.
- **The group decides, Discord follows**: a rank only changes through `changeRank` (`ranks.ts`): staff's rank card, an
  accepted application (with Rank from accepted applications), and `custom`'s `roblox:set-rank`. No check reads a
  Discord role to decide a rank, so there are no loops. After the bot sets a rank it trusts setRank's answer for
  `READBACK_HOLD` (10 minutes), as Roblox's public read lags.
- **With verification in the bot**, its Verified role opens the server: Roblox roles and nicknames go only to members
  who have it, the Role for linked members and the panel aren't used, and verification asks `check(guild, user)`.

## Commands (group `roblox`)

`verify` (your account, or the link card), `whois [member] [username]`, `game` (anyone, private); `update [member]`
(staff: one member, or Update everyone), `rank [member] [username] [reason]` (staff and Can change ranks; with
`RANKING`), `setup` (Manage Server). A bot of this module alone has them without the group (`/verify`).

`/… update` and whois's **Update roles** and **Let in anyway** and Update everyone check `core.isStaff`; a button
also accepts the Discord permissions the click carries (Administrator, Manage Server, Manage Messages, Kick, Ban,
Timeout), so an admin whose role was never added as staff can still use an old card. Setup and its pages are Manage
Server's (`event.permissions`). A staff action on another member follows `core.mayActOn` (never the owner, only
members whose highest role is below the actor's); Update on yourself is just your own Update, and Let in anyway is
never on yourself. Rank authority is the Roblox group's (`canRank`): a Discord role or permission doesn't give a rank
the group doesn't.

## Setup

`/… setup`: pick the group (the runner's own groups, a link, or none), pick what the server is for (a military or
staff group, a roleplay server, a game's community: `PRESETS` in config.ts), then the setup card: Group, Roles (each
rank and its role, Add a role, Remove a role, Match by name again, Make roles for the missing), Ranking (the key's
steps, the rank log, ranks from applications), Game, Post the verify panel here, Test it on me, Update everyone.

**The ranking key** (for the bot's owner): sign in to create.roblox.com as the account that should do the ranking (it
can only give ranks below its own, so the group's owner is simplest); Open Cloud, API Keys, a key with the Groups API
(read and write), allowed IP addresses 0.0.0.0/0; add it on the bot's page as the secret named by the Key name setting
(ROBLOX_API_KEY). **camel's breaker is shared**: past 60 rank changes in 10 minutes, rank changes and the bot's bans
and kicks stop for 30 minutes. Before a big promotion day, the owner raises the limit under Safety limits on the bot's
page.

**Only ranking needs a key.** Every other read goes through `ctx.roblox` (camel's own calls): linking, group names and
ranks, requirements, whois, the game status, and the Role for linked members. `ctx.secrets[settings.keyName]` is read
only by `rankingKey` (`reads.ts`). Without a key: `/… rank`, whois's **Change rank** and `roblox:set-rank` answer
"Ranking from Discord isn't set up yet" and change nothing; Rank from accepted applications stays off (an accepted
application logs the warning once and no pending rank is kept); Setup's Ranking page says what is missing. Checks,
roles, nicknames, whois and the game post work as before.

## Settings (/settings, Roblox page)

Your Roblox group, Role for linked members, Roblox account at least, Must be in our group, One Roblox account per
member, Nickname and Leave these nicknames alone (with `NICKNAMES`), Check ranks every, Take roles that no longer fit,
Show rank changes made on Roblox, When someone unlinks, Log channel, Can change ranks, Rank log channel, Rank from
accepted applications, Key name, Game, Game status channel. Problems shown there: `roblox-roles` (the bot's role is
below a bound role), `roblox-nick`, `roblox-group`, `roblox-key`, `roblox-bind:<role>` (a bound role was deleted),
`roblox-game`.

## For other modules (`core.module("roblox")`, the bus)

- `account(guild, user, { live? })` (`{ id, name, displayName, via, inGroup, rank, rankName, checkedAt }`, or null),
  `namesOf(guild, users)` (one query), `check(guild, user)` (read only: keeps this module's row, changes nothing in
  Discord; `{ ok: true, account }` or `{ ok: false, why: unlinked|young|group|banned|shared|busy, text, staffText }`),
  `discordOf(guild, robloxId)`, `boundRoles(guild)` (refuse them as your own roles), `group(guild)`, `ranksFromDiscord(guild)`.
  The types are `RobloxApi`, `RobloxAccount` and `RobloxCheck` in `api.ts`; core's `Apis.roblox` gets the same shape
  when the registry has it (verification's pull request), and until then `api.ts` is the seam.
- Emits `roblox:linked` and `roblox:rank-changed`; answers `roblox:set-rank` (`{ ok, from, to }` or `{ ok: false, text }`)
  and `roblox:sync` (`{ text }`); listens to `verification:verified`, `applications:decided`, `applications:reopened`,
  `roster:changed`. Reads verification's `verifiedRole`, leveling's `rewardRoles`, roster's `rankRoles` and `callsignOf`.

## Tables (`store.ts`)

`roblox_servers` (setup, the game post, Update everyone's progress), `roblox_people` (each member's account, ranks,
flag, nickname; keyed by server and user), `roblox_binds`, `roblox_ranks` (every rank change, a year), `roblox_pending`
(an application's rank waiting, `PENDING_DAYS`), `roblox_cards` (rank cards, 15 minutes), `roblox_counters`.

## Where to change what

1. **Group ranks to roles**: it's the default (setup's Roles page). A range ("officers 200-254"): Add a role, One
   rank or a range. Name matching: `matchKey` in `config.ts`.
2. **Nicknames from the Roblox name or rank**: `NICKNAMES = true` in `config.ts` (it asks servers for Kick, Ban and
   Timeout too, unless the bot already has moderation), then the Nickname setting. Placeholders and shortening:
   `nickname.ts`.
3. **Promote and demote from Discord**: `/… rank` and the key (above). A ranking cooldown or a daily cap per staff
   member: one more rule in `canRank` (`authority.ts`).
4. **Only people in our group / accounts older than 60 days**: the Must be in our group and Roblox account at least
   settings; the checks are `holdFor` in `requirements.ts` (blocking a rival group's members is one more check there).
5. **A role for owning our game pass**: not in this build (in-game events, `GAME_EVENTS` in roblox.md 5.8, were cut
   for size). Without a game script camel can't read game passes yet.
6. **Post our player count and visits**: setup's Game page; the card is `gameCard` in `game.ts` (visit milestones go in
   `gameTimer`).
7. **Update everyone's roles every day**: Check ranks every (1 hour at the least); the trickle's size is
   `SWEEP_PER_HOUR`.
8. **Promote after N hours on duty, or after training**: in the bot's `custom`, listen to `shifts:ended` or
   `events:started` and emit `roblox:set-rank` (`{ guild, user, rank, by, reason, from }`).
9. **Don't touch roles we give by hand**: Take roles that no longer fit, off; or don't bind that role.
10. **The panel's words or picture, or another language**: every text is `TEXT` in `config.ts`; the panel's look is
    `panelMessage` in `views.ts`.

Numbers (cooldowns, the hold, how long rows are kept, `MAX_BINDS` 50, `MAX_GROUPS` 5) and switches (`RANKING`,
`SYNC_ON_CHAT`, `REQUIREMENTS_ONGOING`) are at the top of `config.ts`.
