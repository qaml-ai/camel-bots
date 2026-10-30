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
- A reward change, a rewardMode change, or Recheck starts a server walk. It reads members in pages, with no total
  cap. Each run makes at most 20 role changes or 150 member reads, with call and time budgets too, then waits a minute.
  It stops starting work 8 seconds into the event. A very large server's Recheck can take a day or two.
  Raids pause role work for 5 minutes. Busy retries the same member. A refusal ends the timer. Recheck or a later
  success with that role restarts it. A deleted role is removed from rewards and explained in the panel.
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

## Where to change what

| Change | File |
| --- | --- |
| Words, limits, timings | `config.ts` (`TEXT`, `MAX_REWARDS`, `DIRECT_ROLES`, walk and reset limits) |
| Setting defaults or choices | `settings.ts`; labels and help in `config.ts` |
| Level curve | `xpToNext` in `xp.ts`; cards compute levels from XP |
| XP per message, announcements, extra level-up hooks | `rollXp` in `xp.ts`, `earnXp` in `earn.ts` |
| Rank card, board, reward panel | `views.ts` |
| Command definitions; staff actions | `COMMANDS` in `index.ts`; `admin.ts` |
| Earned roles, direct changes and heal timers | `rewards.ts` |
| Server walks and reset phases | `walk.ts` |
| Queries and schema | `store.ts` |

`leveling_members` has guild_id, user_id, name, xp, level, last_at, left_at, was_level, roles_at, no_xp and bonus.
`leveling_rewards` has guild_id, level, role_id and role_name. The XP index is (guild_id, xp desc, user_id), only
for rows with left_at = 0. These tables have not shipped yet, so their three migrations are defined in place. After
release, append a migration for schema changes; never edit a released one.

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

Also run `templates`, `templates-core`, `templates-giveaways`, `templates-welcome` and `templates-draft`, separately.
The assembled bot must check without warnings and stay under the module's bundle budget.
