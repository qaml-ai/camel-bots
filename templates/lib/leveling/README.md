# Leveling

Members earn XP for chatting, level up, and get reward roles at the levels a server picks. `/… level rank` shows
someone's level, `/… level leaderboard` the top members (10 a page, with buttons).

## How it works

- Each person's message in the bot's channels earns a random 15-25 XP, at most once a minute (the cooldown). Bots'
  messages earn none; a message addressed to another camel bot still does (it is a person talking here). Leveling
  answers no message, so it reads every one on purpose. DMs earn nothing.
- Levels follow MEE6's curve (`xp.ts`): level 1 at 100 XP, 5 at 1,150, 10 at 4,675.
- A level-up gives the level's reward roles at once and says so (by default in the channel they leveled up in).
- Most messages cost one query here: the XP upsert, which also checks the cooldown. With bonus or no-XP roles set, a
  message past its cooldown also reads the member's roles from Discord.

## Commands (group `level`)

- `rank [member]`: a level card. `leaderboard`: the top members, by XP.
- `xp action member amount` (Manage Server, private): give, take or set XP; Reset with a member resets them, with
  nobody resets the whole server after a confirm button. Their reward roles follow the new level.
- `level-reward level [role]` (Manage Roles, private): the role a level gives; no role removes it. Members already past
  that level get (or lose) it through the queue, 25 a minute (the first 5,000 such members).

## Settings (/settings)

Level-up messages (on/off), level-up message (`{user}` mentions them, `{name}`, `{level}`), XP cooldown, least and
most XP a message, level-up channel (empty: where they leveled up), reward roles kept (every one, or only the
highest: a change reaches each member at their next level-up), bonus XP roles and their multiplier, no-XP channels,
no-XP roles. Reward roles show on the same page.

## For other modules

- `core.module("leveling")` (index.ts's `api`): `levelOf(guild, user)` (`{ level, xp }` or null) and
  `rewardRoles(guild)` (so welcome's menus and others don't hand them out).
- On the bus: `leveling:level-up` `{ guild, user, name, level, from }` when a message earns a new level (economy pays
  for it). Staff XP changes emit nothing.

## Where to change what

- Defaults, labels and new settings: `settings.ts`.
- The level curve: `xpToNext` in `xp.ts`. XP a message: `rollXp` in `xp.ts` and `earnXp` in `earn.ts`.
- What happens on a level-up (an extra reward, a DM): the end of `earnXp` in `earn.ts`.
- The rank card and leaderboard's look: `views.ts`. Commands: `COMMANDS` in `index.ts`; staff ones in `admin.ts`.
- Reward roles (stack or replace): `rewards.ts`.
- Tables (`store.ts`, `MIGRATIONS`): `leveling_members` (guild_id, user_id, name, xp, level, last_at) and
  `leveling_rewards` (guild_id, level, role_id). Add a column with a new migration at the end of the list.

The bot needs Manage Roles, and its role above every reward role, to give them: a refusal shows on the Leveling page
of /settings ("level-roles").
