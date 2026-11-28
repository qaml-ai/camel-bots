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
(staff: one member, or Update everyone), `status [member]` (staff: read-only diagnostic showing configured group,
bindings, Discord Manage Roles permission and role hierarchy, last successful sync or "never run", optional ranking
credentials state, profile link for manual review, and next step when blocked), `rank [member] [username] [reason]`
(staff and Can change ranks; with `RANKING`), `setup` (Manage Server). A bot of this module alone has them without the
group (`/verify`).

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

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `config.ts`)

`page.tsx` is a bot's `ui/roblox.tsx`. Server managers open it (`access="guildAdmin"`, and every handler needs
`manageServer`). From the top: four tiles (Linked members, Held back, Rank changes this week, Ranking), a Not set up
notice, a Needs a fix notice (the key refused or paused, and the module's /settings problems in fixed words; a role
the bot couldn't give names the bot's role and since when, with two Discord reads while that problem stands), and five
tabs. `help_line` (/… setup for the group and the binds) is in the data, not on the page: the Roles tab and Settings
say it where it applies.

- **Members**: everyone linked here, held back first, with filters (held back, let in by staff, not in the group,
  unlinked with roles kept) and a search by Roblox or Discord name. A held member's Status is the reason itself
  (Account too new, Not in group, Banned on Roblox, Shared account). A row opens the **Member** window: their account,
  rank, dates, why they are held (a warning box), who let them in, and Update roles, Let in anyway (it says what the
  rule would have done) and Change rank (the ranks this server's members hold or held, as the group's ladder, opening
  on the next rank up, below the viewer's own stored rank, which it names; it says when another member here uses the same Roblox account, whose rank changes too; and a reason). Each window says in one line
  why a button is missing (`missing_line`).
- **Roles**: each bind (one rank by its name) with its problem (deleted, above the bot, a role with Administrator or
  other strong permissions) and how many members it fits now, the bot's role named in the notice, a line when the
  roles were moved since a check stored "role refused", the ranks members hold that give no role, and Update everyone
  with its progress and when it last ran (`everyone_done_at` in `roblox_counters`). Update everyone clears the stored
  "role refused" problem as it starts, as every member is checked again; a role still above the bot sets it again.
- **Rank log**: every rank change, newest first, with filters (promotions, demotions, by staff, from applications,
  made on Roblox) and a search by name or reason.
- **Game**: the status post's numbers as the post last showed them, a link to it, Post the game status when it is
  gone, and the Game and Game status channel settings.
- **Settings**: the module's settings in five parts (Role for linked members, Who gets roles, Keeping roles up to
  date, Logs, Ranking), and the ranking key's state. The group, the binds and the Key name stay in /… setup and
  /settings.

No data handler calls Roblox (a page read can't: `ctx.roblox` is refused there) or reads `ctx.secrets` (a page read
has none). So the key's state comes from the module's own rows: `roblox_counters` `key_seen:<NAME>` and
`key_missing:<NAME>` (when an event found the secret saved, or not, written only when that changes: each server's own
hourly sweep, or with one database for every server a slice of 50 servers an hour from where the last stopped; a rank
change; a Key name change), `key_refused:<NAME>` (Roblox refused the key; any rank change that goes through afterwards,
the rank moved or not, deletes it) and `key_paused` (camel's breaker paused rank changes, for 30 minutes), and the newest
rank change in `roblox_ranks` made by the bot (`by` not ""). A refused key or a pause at a page press is done words
("The rank didn't change. …"), not a refusal, so these rows are kept. The page never shows the key's value.

**The Key name** must start with ROBLOX_ (and be a secret's name: capital letters, numbers and _), and is never one of
the platform's own names that holds no Open Cloud key (`ROBLOX_GAME_SECRET`, the game's webhook secret). A server's
manager sets it, so it can never name another of the owner's secrets: any other name is ignored everywhere (`validKeyName`),
the page says so, and /settings shows it as a problem (core has no per-setting check to refuse it as typed).

**A server the bot's owner didn't add the bot to** (`ctx.othersServer`: one reached through the bot's public link, or
a stranger's server on its own app) ranks nobody, as the key is the owner's, unless its id is in `RANKING_SERVERS`
(`config.ts`). /… rank, whois (no Change rank), the rank card, the page's Change rank (hidden, with the reason),
`roblox:set-rank`, a pending application rank, and Rank from accepted applications (skipped, said once in the rank log)
all say "Ranking works here only if the bot's owner allows this server. They can ask camel-builder." Before any Roblox
read. The Ranking tile says Not allowed here, Settings and setup say the same line and nothing about the key, the hourly
sweep doesn't look for the key there, and `ranksFromDiscord` answers false. Everything else works there.

**A rank changes only from that server's own event or its own work** (`rankingBlocked` in `reads.ts`, on
`core.eventGuild`), as `ctx.othersServer` is that event's fact. What owners get: anything done in that server (a
command, a button, a page press, a message, a join, an accepted application, and another module's event there, such
as `shifts:ended` for `custom`'s `roblox:set-rank`), and, with a database per server (every new bot), that server's own
timers, queue and hourly sweep, which run as its own work even though no one did anything in Discord. With one
database for every server, timers, the queue and the hourly trickle have no server, so they rank nobody: a pending
application rank waits for a check from something done in that server (Verify, Update roles, a join), and
`roblox:set-rank` from a timer or schedule is refused, as from another server's event ("A rank changes only from
something done in that server, like a command or a button there."). On a lib/core older than `core.eventGuild`
nothing ranks (it fails closed).

**Change rank sends the rank the window showed** (`from`, from `rank_now`), and is refused when Roblox has another
("Their rank changed since you opened this. Open it again."), so an old window never turns a promotion into a
demotion. Within `READBACK_HOLD` of the bot's own change, the rank it set counts as shown.

Data (read-only, `guild_id = ?` first; a field that doesn't apply is left out, never null):

- `roblox_overview`: no args. `linked held ranked_week`, `ranking` (`state text hint line steps_line?`),
  `setup_line?`, `problems?` (`key roles bind group game nick log rank_log`, each a fixed sentence), `everyone?`
  (`done total`, while it runs), `everyone_line raid_line? can_everyone everyone_last?`, `game` (`can_post none_line?
  name? playing? visits? favorites? peak? shown_line? channel_id? message_id? post_line?`), `group_line help_line`,
  and `settings` (each setting's value the Settings tab starts from, `ranking`, `linked_role_used`). No Discord call,
  except while a "role refused" problem stands: then the bot's role and the server's roles (two Discord reads, on
  every refresh of every tab, as the tiles read it), to name the roles above the bot.
- `roblox_members`: `page` (2,000 at most), `limit`, `q`, `show` (all, held, allowed, notin, kept). `rows` (`id
  user_id name roblox_name rank? status tone checked_at?`) and `total`. With `member`: `person` (`account rank_line
  linked_at? checked_at? made_at? why_line? allowed_line? can_update can_let_in let_in_line? can_rank rank_now? rank_now_line? rank_default?
  rank_choices? missing_line?`), for the Member window; someone this server has no linked row for is refused as not
  found. The list asks Discord nothing. The window asks, on each refresh while it is open: the server, both members
  and the roles for the role order (the roles twice for someone held back), the viewer's member for Change rank, and
  the bot's role and the roles again when a bind covers their rank (why no rank role): 4 to 7 reads. In a server
  reached by a public link that hasn't allowed roles, the role order reads fail: the window says so, and Update roles
  and Let in anyway refuse in those words. `rank_now` is the stored rank the window shows; Change rank sends it back.
- `roblox_binds`: no args. `rows` (`id what role_id members problem? tone?`), `about_line empty_line problems?`
  (`below deleted unread fixed`), `linked_role?`, `unbound?` (`id rank members`, 30 at most) and `unbound_more?`. Two
  Discord reads (the roles and the bot's role); on its own tab, so a busy server's refreshes don't multiply them.
- `roblox_ranks`: `page`, `limit`, `q`, `show` (all, up, down, staff, apps, roblox). `rows` (`id name roblox_name? tag
  tone change by group? reason? at`) and `total`. Someone who left and was tidied away is "Roblox account <id>".

Methods (all `needs` Manage Server, asked of Discord at every press; a moderator Discord timed out is refused at the
page's door). Each calls the card's own function, with the card's checks inside. Done answers `{ done }`:

- `roblox_update`: `member`. Update roles on whois and `/… update member`: `checkMember(…, "staff")`, with
  `core.mayActOn` unless it is yourself, and a 5-second cooldown per presser.
- `roblox_let_in`: `member`, `hold` and `roblox` (the hold and the Roblox account the window showed: refused when
  either changed since). Let in anyway on whois: `letIn` (whois.ts), with `core.mayActOn` (never yourself), only while they are held and nobody let them in.
- `roblox_rank`: `member`, `rank` (1 to 254), `reason`, `roblox` (the account the window showed: refused when their
  row or camel's link names another now, before Roblox is asked), `from` (the rank it showed: refused when Roblox has
  another). The rank card: `rankTo` (rankcard.ts), which reads their rank
  and the group from Roblox and runs `canRank` again at the press (staff or Can change ranks by their roles now, the
  key, not yourself, only below the presser's own Roblox rank read now, never the owner's rank, they're in the group),
  then `changeRank`. A Manage Server admin without a staff role or Can change ranks is refused, as on the card. Roblox
  busy after the change keeps the change and its record, and says the roles follow within the hour.
- `roblox_update_everyone`: no args. Update everyone: `startEveryone` (everyone.ts); refused while one runs and before
  setup.
- `roblox_settings`: `action` (linked, roles, checks, logs, ranking, game, post_game) and that part's fields, named
  `roblox_<setting key>`, and `sent`: the fields that Form holds which can be left empty (an empty picker or text
  sends nothing), which are then cleared. Any other field missing from a call stays as it is, so an older copy of the
  page never clears a setting it doesn't show. A save does what /settings does: the same value checks, `core.setSetting` for each changed
  key, then the module's `settingsChanged` (changed.ts). Every channel and role is checked to be this server's
  (`core.checkSettingIn`; ids the setting holds already cost no read), as a bot can have this method without the page,
  where camel's picker check (each picker Field with its setting's own `channelTypes`) never sees the call. A `game` save
  waits `GAME_SAVE_MS` (30 seconds) per presser, as a changed Game asks Roblox for it. A Game that Roblox doesn't find, ER:LC's own place, or Roblox
  busy saves nothing and answers in done words ("Nothing was saved. …"), so the wait is kept and a made-up game can't
  be tried again at once. An empty Game clears it, here and in /settings (`clearGame`: the server forgets
  the game and its post stops updating, so a later channel change posts nothing). `post_game`: setup's Post it again
  (`postGame`), only while the post is gone.

The module sends no DMs and never kicks or bans, so Camel's app's DM and moderation limits (#819) don't reach it.

Safe to change: the page's layout and fixed words (keep each true for every case it shows on), which tabs show and
their order, page sizes (`pageOf`'s most, so a result stays under 64,000 characters), and the words in `PAGE`.

Not safe to change, as bots keep old copies of the page: a released handler's name, args and fields (add-only); its
`needs` (only grows); the checks inside each method (`mayActOn`, `canRank` run at the press, the row read fresh);
`guild_id = ?` on every read; data stays read-only and calls no Roblox. A refusal goes through `who.refuse` with page
words, never a card's text, which holds mentions and slash commands. A field name a picker, duration or `multiple`
uses starts with `roblox_` (one type per name across a bot's pages).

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
   `events:started` and emit `roblox:set-rank` (`{ guild, user, rank, by, reason, from }`). It ranks from that server's
   own events and work (above), in the owner's servers and the ones `RANKING_SERVERS` lists.
9. **Don't touch roles we give by hand**: Take roles that no longer fit, off; or don't bind that role.
10. **The panel's words or picture, or another language**: every text is `TEXT` in `config.ts`; the panel's look is
    `panelMessage` in `views.ts`.
11. **Ranking in a server someone else added the bot to** (through its public link, or to their own server on the
    bot's own app): add that server's id to `RANKING_SERVERS` in `config.ts`. Ranking there uses the owner's key, so
    only the owner asks for it, through camel-builder. Everywhere else such a server ranks nobody (above).

Numbers (cooldowns, the hold, how long rows are kept, `MAX_BINDS` 50, `MAX_GROUPS` 5), switches (`RANKING`,
`SYNC_ON_CHAT`, `REQUIREMENTS_ONGOING`) and `RANKING_SERVERS` are at the top of `config.ts`.
