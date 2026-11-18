# Leveling

Members earn XP for chatting, level up, and get reward roles at the levels a server picks. `/rank` shows someone's
level and next reward. `/leaderboard` shows the top members, 10 a page. With another template module, these commands
are `/level rank` and `/level leaderboard`.

## How it works

- Each person's message in the bot's channels earns a random 15-25 XP, at most once a minute. Bots' messages and DMs
  earn none. A message addressed to another camel bot still counts. Leveling answers no message, so it reads them all.
- XP counts only in channels the bot is in. To see every message, add the bot to all channels. Pick All channels on
  its page at bots.camelai.com. Tell the owner this when setting up a leveling bot.
- Levels follow MEE6's curve (`xp.ts`): level 1 at 100 XP, 5 at 1,150, 10 at 4,675.
- A level-up reads real roles when rewards exist, gives missing earned roles and posts where the server chose. In
  replace mode it gives the highest reward before taking lower ones. A higher reward staff gave by hand stays.
- Most messages cost one query here, after core's two. Bonus or no-XP roles add a query for the cooldown and cached
  flags. Their roles refresh from Discord at most once per 15 minutes, after the cooldown. A role change takes up to
  15 minutes to count. Fresh no-XP flags need no write or Discord read. Role reads for a level-up are separate.
- Leaving hides someone from the board and ranks but keeps their XP. Joining restores their rewards through a heal
  timer, unless verification is in the bot. With verification, their next level-up restores missing rewards. The
  shared Discord app may not have member events; messages also clear the left flag, and absent member reads set it.

## Commands (group `level`)

- `rank [member]`: a level card, including the next reward's name. `leaderboard`: the top members, by XP.
- `xp action member amount` (Manage Server, private): give, take or set XP. Reset with a member resets them; without
  one, it asks for confirmation before resetting the server. The button checks Manage Server again. Reward roles
  follow the current level, including removing higher rewards after a staff reduction.
- `level-reward level [role]` (Manage Roles, private): assign a reward, or leave the role empty to remove it. At most
  50 rewards. Roles must be below the asker's highest role (unless they own the server), unmanaged, without staff
  powers, and neither a staff role nor verification's Verified role. The bot still needs Manage Roles and its role
  above the rewards. The reply explains this.

## Settings (/settings)

Level-up messages (on/off), which levels get a message (every level, every 5, or levels with rewards), message
(`{user}` mentions them, `{name}`, `{level}`), XP cooldown, least and most XP a message, level-up channel (empty means
where they leveled up), reward roles kept (every earned reward, or only the highest), bonus roles and their multiplier,
no-XP channels, no-XP roles. Threads in ignored channels still count. The panel shows rewards and channel coverage.
A jump across a fifth level or a reward level qualifies for that announcement choice. The bus event always fires.

## Role retries and server walks

- A level-up or staff XP change makes at most 5 role changes directly. Busy changes, overflow and raid holds use one
  `heal` timer per member, 60-120 seconds later. It reads their current level and real roles. During a raid it waits
  5 minutes. A refused give leaves their old reward in place and shows Reward roles on /settings.
- A role Discord refuses to give or take is asked for once: the refusal ends that member's role work as "refused"
  (no heal timer, and the walk stops), and the role is marked for 10 minutes (`REFUSED_MS`) in
  `leveling:refused:<guild>` (`{ role: time }`). Until then no level-up, heal, staff XP change or walk asks Discord for
  it: it counts as refused, the member's other roles still go and their takes wait. A mark only runs out: nothing
  clears it sooner, not Check reward roles, /settings' Recheck or a reward change, which staff could press in a loop.
  So a server whose bot role slipped below its rewards asks Discord at most once per reward role every 10 minutes,
  not on every message, heal, walk step or staff press. Check reward roles still clears the problem and walks, and its
  words add "A role Discord refused in the last 10 minutes is tried again after that." while a reward role is marked.
  A reward role at or above the bot's own role (`ctx.discord.botRole`, as economy's shop reads it) can't be picked.
- A reward change, a rewardMode change, or Recheck starts a server walk. It reads members in pages, with no total
  cap. Each run makes at most 20 role changes or 150 member reads, with call and time budgets too, then waits a minute.
  It stops starting work 8 seconds into the event. A very large server's Recheck can take a day or two.
  Raids pause role work for 5 minutes. Busy retries the same member. A refusal ends the timer. Recheck or a later
  success with that role restarts it. A member who needs a role refused before the walk reached them (still marked)
  holds the walk, with its timer set for when that mark runs out; then the walk asks Discord for it once. A deleted
  role is removed from rewards and explained in the panel.
  With verification, walks skip unverified members unless taking roles back during a reset.
- Reset zeros 20,000 rows inline, then at most three such batches per timer event. Old levels stay until the walk
  finishes taking rewards back. Cleanup clears old levels and deletes zero-XP rows in the same batch sizes. A member
  who earns XP after zeroing keeps the new XP and the rewards their current level earns. XP earned during zeroing
  may be zeroed too. Zeroing and cleanup continue during raids. The confirmation says whether XP was zeroed or is
  still being zeroed, plus the role rate. Timers cannot edit that private reply.
- Walk state is `ctx.kv` at `leveling:walk:<guild>` (phase, reset, from, take, after). A new change merges with a walk
  in progress and restarts its cursor. A refused walk keeps its state for Recheck. Failed timers retry from the saved
  cursor; rereading real roles makes repeats safe. No sweep repair is needed.
- Explicit removals pending a member heal are kept in `leveling:heal:<guild>:<user>`. A `leveling:role-problem:<guild>`
  flag holds the refused role's id so another role's success cannot clear its warning. Role work never uses the
  shared queue. Only busy level-up messages use it, as `say` jobs on the send lane.

## For other modules

- `core.module("leveling")`: `levelOf(guild, user)` (`{ level, xp }` or null) and `rewardRoles(guild)`.
- `leveling:level-up` emits `{ guild, user, name, level, from }` when a message earns a new level. Economy pays for
  it. Staff XP changes emit nothing. Announcement settings do not change the event.

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `config.ts`)

`page.tsx` is a bot's `ui/leveling.tsx`. Everyone in the server opens it (`access="member"`), including people in a
server that added the bot through its public link. It doesn't refresh by itself (`refresh="off"`): XP changes on most
messages, so a live board would refetch for every open tab all the time. It still reloads after the viewer's own press.

What members see is what `/rank` and `/leaderboard` already show anyone in the server. From the top: their own card
(level, rank among members with XP, total XP, the bar to the next level, the next reward), or "No XP yet" for someone
with none or who left, as `/rank` says. Then two tabs:

- **Leaderboard**: how XP is earned here, from the settings, naming no channel or role; then everyone with XP, in
  `/leaderboard`'s order (XP, then id), 25 a page, searchable by name. A search keeps each member's place on the board.
  A click opens the member's window from the row alone (no fetch).
- **Rewards**: each reward's level, how far the viewer is ("You", second so a phone shows it), its role (Discord's
  mention, cut at its cell's edge), and how many members here reached it.

Staff (Manage Server) also get, on the same page:

- **Rewards**: one Change button on each row (its window shows the role it gives now and how many reached it; change
  its role, move it to another level, or remove it), Add a reward, the "Keep
  only the highest reward role" switch, the walk's state while it runs, and Check reward roles. Changing rewards takes Manage Roles too; without it the tab says so in one line, and
  when Discord doesn't answer (a rate limit, say) it says the bot couldn't check, to reload in a minute.
- **XP**: three tiles (members with XP, active this week: members who earned XP, and those who left the server, their
  XP kept), a Change someone's XP button (its window: pick a member, give, take, set or reset), the Earning XP
  settings, and Reset everyone's XP, whose line starts from the first tile's count; its window says who it resets
  (`reset_who`: those who left included).
- **Level-up messages**: a warning when Discord refused the last level-up message (/settings' own words, from
  `core.problems`), the on/off switch, which levels get a message, the message, the channel, and a live preview of the
  message as the bot would post it for the viewer.
- The member window's last XP time, why their messages earn more or nothing, and Give, Take, Set and Reset their XP.

Every staff sentence comes from `leveling_admin` (a `_line` field), so a member's page drops the XP and Level-up
messages tabs whole, and keeps only the member parts of Rewards and the member window.

Data (read-only, `guild_id = ?` on every query, in both storage modes; a field that doesn't apply is left out):

- `leveling_board` (needs nothing): `view` card or top.
  - `card`: the caller's own, never anyone else's (it takes no member). `user_id name avatar has_xp level xp into
    needed progress_label how_line`, `rank_label rank_line` (with XP) or `none_line` (without), `next_line` (markdown:
    the role's name in bold), `rewards_line`, and `rewards` (`id level role role_id reached change_line tag tone`; `role`
    is the role's mention, `change_line` the Change window's markdown line). `progress_label` is "1,420 XP to level 23".
    Two counts and one grouped count, no Discord call. Someone who left has no rank, as on `/rank`.
  - `top`: `page` (1,000 at most), `limit` (25 at most), `q` (100 characters; `%` and `_` are letters). `rows` (`id
    user_id place place_label name row_name avatar level xp into needed progress_label next_line`) and `total`;
    `row_name` is the table's, the viewer's own ending in " (you)". Names are the
    table's (rewritten on each XP message), cleaned of control and direction characters, 100 characters at most, or
    "Member …1234" when none was kept. No last XP time, role flags, or anyone who left.
- `leveling_admin` (Manage Server): `view` settings (every setting's value, `channels_line`, `announce_line`,
  `problem_line`: one SQL read, and one channel list only when a problem names a channel; `was.earning` and
  `was.messages`, each form's settings, which it sends back), stats
  (`members active_week left_kept reset_line reset_who can_reset`), rewards (`can_edit`, asked from Discord once, `full`,
  `replace` (the switch: only the highest reward role is kept), `missing_line` when Discord says no, `check_line` when
  it didn't answer, `full_line walk_line recheck_line can_recheck`), member (`member`: `last_at flags_line`), preview (the level-up form's
  values: `what announceLevels message leveling_channel`, and its `was`, unread; `preview.content`, filled as `earn.ts`
  fills it, at the next level that would get a message).

Methods (each asks Discord fresh on every press, owner and editors too; done answers `{ done }`; a refusal says why in
plain words with names, never mentions):

- Each press of `leveling_xp`, `leveling_reward`, the reward-mode switch (`leveling_settings` `rewards`, which shares
  `leveling_reward`'s gap) and Check reward roles takes a 3-second gap per person (`core.cooldown`, `PRESS_GAP_MS`):
  "One at a time. Try again in a few seconds." A refusal undoes it.
- `leveling_xp` (Manage Server): `action` (give, take, set, reset, everyone) with the window's `target`, or the Change
  someone's XP window's `change` with its picked `leveling_member`; `amount` (10,000,000 at most). Reads the member once (in the
  server, not a bot), then `changeXp` in `admin.ts`, what `/xp` calls. `everyone` is `resetEveryone`, what the card's
  Reset everyone calls: the first 20,000 rows now, the rest and the reward roles by the walk.
- `leveling_reward` (Manage Server and Manage Roles): `action` (add, change, remove) or `what` (change, remove), one
  of the two; `level`, `leveling_role`, `new_level`. Add a reward sends `action` "add"; a row's Change sends its `level`
  and its "What to do" pick as `what`, and the role and `new_level` only with change ("Pick a role." without it).
  `setLevelReward`, what `/level-reward` calls, with every check it makes (the role below the bot's role and the
  presser's highest, not a bot's, no staff powers, not a staff or Verified role, not another level's). A `new_level`
  other than the row's moves the reward: `setLevelReward` with no role at the old level, then with the role at the new
  one, each with every check; a refusal of the second undoes the first. A row's Change on a reward removed since is
  refused, never made again.
- `leveling_settings` (Manage Server): `what` (earning, messages, announce, rewards) saves that form's or switch's
  settings only: each value through `core.checkSetting` (/settings' own checks; least XP above most is allowed, as
  there). A form also sends `was`, what it opened with (its part of `leveling_admin`'s `was`; without it, or with
  another form's key, the call is refused in the page's reload words): a setting whose value is as the form opened
  with it is never saved or checked, even where it moved since, so a tab opened before a change in /settings or
  another tab never puts an old value back ("Nothing changed." when none differs). Of the rest, one that differs from
  what is stored now goes through `core.setSetting`, a channel or role first through `core.checkSettingIn` (this
  server's, a channel the bot can see and of the setting's kinds: one read of the channels or roles for each such
  setting that changed, none for one left as it is), then `settingsChanged` (a new reward mode walks). The page's
  pickers check their ids too, but only where this bot's page offers the method: a bot can have the method without the
  page (an update never adds one), so the method checks every call itself. Keep each picker Field's `channelTypes` the
  setting's kinds or fewer (`leveling_channel` and `leveling_ignoredChannels`: text and announcement). An emptied
  field is the setting's default (an emptied channel is "where they leveled up"). The switches send the one value they
  turn to, without `was`: `announce`, and `replace` for the reward mode (true is "replace", false "stack"). `recheck`
  is /settings' Recheck for Reward roles. Bot-wide settings aren't on the page.

Leveling sends no DMs, kicks or bans, on the cards or the page: level-up messages go to a channel through `core.post`,
so Camel's app limits on DMs (docs/operations/camel-app-rules.md) never apply to it.

Safe to change: the page's layout and fixed words (keep each true for every case; the confirm words say "about 20 a
minute", `WALK_ROLES_A_RUN`), which tabs show and their order, and the words in `PAGE`.

Not safe to change, as bots keep old copies of the page: a released handler's name, args and fields (add-only;
`released-ui.json` and `tests/templates-pages-copy.test.ts` guard it); `needs` (only grows); the plain functions'
checks, which the cards share; `guild_id = ?` on every read; the board's bounds (25 a page, page 1,000); data stays
read-only. Field names of pickers, durations and lists carry `leveling_`, so another module's page can't clash.

## Where to change what

| Change | File |
| --- | --- |
| Words, limits, timings | `config.ts` (`TEXT`, `MAX_REWARDS`, `DIRECT_ROLES`, walk and reset limits) |
| Setting defaults or choices | `settings.ts`; labels and help in `config.ts` |
| Level curve | `xpToNext` in `xp.ts`; cards compute levels from XP |
| XP per message, announcements, extra level-up hooks | `rollXp` in `xp.ts`, `earnXp` in `earn.ts` |
| Rank card, board, reward panel | `views.ts` |
| Command definitions; staff actions | `COMMANDS` in `index.ts`; `admin.ts` |
| The dashboard | `page.tsx`; its handlers in `dashboard.ts`; its words in `PAGE` in `config.ts` |
| Earned roles, direct changes and heal timers | `rewards.ts` |
| Server walks and reset phases | `walk.ts` |
| Queries and schema | `store.ts` |

`leveling_members` has guild_id, user_id, name, xp, level, last_at, left_at, was_level, roles_at, no_xp and bonus.
`leveling_rewards` has guild_id, level, role_id and role_name. The XP index is (guild_id, xp desc, user_id), only
for rows with left_at = 0. These tables have shipped (`store.ts` is in `templates/released.json`): append a migration
for a schema change and never edit a released one. The dashboard added no table, column or index, so it keeps no
pictures: a row sends Discord's default avatar for its user id.

## What to test when

Run `tests/templates-leveling.test.ts` one file at a time with the repository's Node 22 and v8-exec test setup.

| You change | Tests to update or inspect |
| --- | --- |
| Copy, settings or command names | Day-one small server, panel in one/two-module bots, reward-pick errors, announceLevels |
| XP curve, cooldown or role flags | Math, steeper curves, three-query messages, role cache and pinned message query counts, rank/board |
| Role rule, errors or limits | Every busy wording, role-specific warnings and resumed walks, Recheck, mode changes, hand-given roles, overflow heals |
| Walk or reset | 6,001 members, two walks under the action cap, high reward, raid/lane isolation, busy cursor, call/time/read bounds, 100k/250k resets and long names |
| Membership handling | Leave/join, verification gate, absent reads, message restoring presence |
| Public cards or names | Safe names, next reward, computed levels, paging, per-server ranks |
| Schema | Seeded rows and partial index queries; the migration count in `tests/templates.test.ts` |
| The dashboard | `tests/templates-leveling-page.test.ts` (answers, words, pruning), `-page-acts` (each method against its command or button), `-page-who` (every person, both storage modes, another server's ids), `-page-scale` (250,000 members, 50 rewards) |

Also run `templates`, `templates-core`, `templates-giveaways`, `templates-welcome` and `templates-draft`, separately.
The assembled bot must check without warnings and stay under the module's bundle budget.
