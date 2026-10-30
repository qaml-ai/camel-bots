# Welcome

Everything a new member meets in their first minutes: a welcome card made for them, the roles they get on joining, a
Start here card with the channels to begin in and the rules, and role menus where they pick their own roles. Staff set
it all up in Discord with the setup command (Manage Server) and the menu command (Manage Roles). No message handler:
it costs nothing per message. The spec is docs/templates/welcome.md.

**Tell the owner, as your last message:** "Add the bot to your welcome channel (or to all channels), then run its
welcome setup command." Name the command as the bot has it: `setup` after the bot's command when welcome is its only
module, `welcome setup` once it has two. A camel bot posts only where it is added: it is the commonest reason a
welcome bot "does nothing".

## How it works

- **A join** (`join.ts`): apps get Roles for bots that join, nothing else. Everyone else: join roles (now; after the
  Wait before giving them delay; into the queue, 25 a minute, while others wait there or a batch waits; held while a
  raid is on), the welcome (below) when Welcome them says so, a DM (only with `WELCOME_DM`), a join log line.
- **The welcome path** (`batch.ts`, one function for joins, I agree, verification and Welcome them by name): the first
  person in a quiet spell gets a card at once. Anyone after waits for the batch, due at the later of "the last card +
  BATCH" and "now + 10 s", set once and never moved. BATCH grows with the server (1, 5, 15 minutes: `BATCH_BY_SIZE`).
  The flush is one card: one person, a group (2-9, each pinged once, pictures for 4 at most), or a wave (10 or more,
  every card for 10 minutes after one, and every card in a raid): no names, pings or pictures, and no AI.
- **Names** (`names.ts`) are checked before a card names them: a pattern (links, invites, @everyone, Nitro), then one
  `ctx.decide` for the whole card. A hidden name gets "Welcome!" with no mention, and a join log line with Welcome
  them by name (staff only). No AI budget: the pattern alone.
- **Quick leavers** (under 10 minutes) come off their card: a single card is deleted, a group card drawn again.
  Someone back within a week gets their roles but no second card. Goodbyes (off by default) skip both.
- **Say hi** (`hi.ts`) adds names to the card's foot by editing it; presses within 5 s share one edit.
- **The join log** (`log.ts`, off until a Join log channel is picked) posts at most once a minute, 10 lines and a
  summary. With the logs module's server log showing every join and leave, its plain joined and left lines step aside.
- **Rules** (`rules.ts`): welcome keeps their words (📜 Rules, `welcome:rules`). Agreeing belongs to whatever lets
  people in: with verification in the bot its check is the agreement (no I agree, no agreeing role); without it, I
  agree can give a role, and welcomes newcomers when Welcome them waits for the rules or joins don't reach the bot.
- **Role menus** (`menus.ts` builds them, `picker.ts` is what members use): posted menus open a private picker that
  shows what each member has (✓, green) and is edited at every press. Rules: any number, just one (a swap gives the
  new role first), just one for good, up to N, and Only for. Members are slowed to 1 press in 2 s and 10 a minute.
- **The Start here card** (`start.ts`): posted from setup, it keeps itself up to date (one edit a change).
- **Without Discord's members intent** no join or leave arrives. Setup asks Discord once a day (`listMembers`) and
  says so; the Start here card, Rules, I agree (which welcomes anyone who joined in the last week) and menus all work.

## Commands (group `welcome`)

- `setup` (Manage Server, private): the preview, the checklist, pickers, forms, Rules, Role menus, Post Start here
  card, Send a test, More settings (core's /settings page).
- `menu` (Manage Roles, private): role menus. `roles` (anyone, private): the tour of every menu, a step each.

## Settings (/settings, Welcome page)

Welcome channel (empty: the system channel), message, channels to point to, Start here text, picture, Welcome them,
roles for everyone who joins, the wait before them, role for agreeing, roles for bots, Say hi, check names, goodbyes
(on/off, channel, message), join log channel, Also point to (Discord's own pages), and with `WELCOME_DM` the DM and its
message, and with `ROLE_PINGS` Ping a role. /settings' role pickers are checked after a change as setup's are.

## Where to change what

1. **The welcome's words** ("Welcome to the Cafe, grab a coffee!"): `WELCOME_TEXT` in `config.ts` (servers already
   using the bot change theirs with ✏️ Message in setup). The title is `COPY.welcomeTitle`. Several lines picked at
   random: `WELCOME_LINES`.
2. **A role menu** (colors, pronouns, games): add or change a preset in `PRESETS` (`config.ts`), then tell the owner to
   open the menu command and pick it. Its roles are found by name or made. Never build menus in code past the table.
3. **"Give everyone @Member"**: they pick it in setup's "Roles everyone gets on joining" (role ids are per server, so
   there is no default). Everyone already in the server too: later scope (a staff command paging `listMembers` into
   the queue, in its own file).
4. **A welcome image**: the card shows their picture already; a banner or GIF is the Picture or GIF setting (a link to
   an image site). A drawn card (a name on a background) isn't possible yet: say so once, offer the layout.
5. **DM new members**: `WELCOME_DM = true` in `config.ts` (servers are then asked for Manage Messages), and the Welcome
   DM setting's `default: true` in `settings.ts` for every server.
6. **Reaction roles**: explain once that buttons do the same and keep working after downtime. If they still want
   them: `reactions: true`, a `reaction` handler in `reactions.ts` using `roles.ts`'s `changeRole`, and a table of
   message and emoji to role.
7. **"Who invited them"**: later scope. It needs `invites: true` (servers are asked for Manage Server), and shows a name,
   never a ping, only when one invite's count went up (two joins at once can't be told apart).
8. **Another language**: `COPY`, `WELCOME_TEXT` and the other texts, `COMMON_RULES`, `PRESETS` and `GUIDE_NOTES` in
   `config.ts`; settings' labels in `settings.ts`. `{nth}` is English, so translated words use `{count}`.
9. **Goodbyes, a log of who joins and leaves**: turn on Goodbye messages or pick a Join log channel in /settings (with
   the logs module in the bot, its server log's joins and leaves). Their words: `GOODBYE_TEXT`; what is logged: `log.ts`.
10. **Verify people before welcoming them, a captcha**: add the verification template. Nothing changes here: Welcome
    them is Automatic, so welcome waits for `verification:verified` and hides its own I agree. Put verification's
    button on the Start here card: `EXTRA_BUTTONS = [{ customId: "verification:go", label: "Verify", emoji: "✅" }]`.

Also: **"don't ping them"**: `{user}` to `{name}` in `WELCOME_TEXT` (servers change theirs in setup). **"Ping
@Greeters on each welcome"**: `ROLE_PINGS = true` in `config.ts` (it adds the manifest's `mentionRoles` and the Ping a
role setting), then the server picks the role in /settings. That role must allow anyone to @mention it (setup and
/settings say so when it doesn't). With `ROLE_PINGS` off, which it is, there is no setting, no ping and no flag. **"Delete the
welcome after an hour"**: a `delete` timer per card in `batch.ts`. **"Thank boosters"**: `boosts: true` and a `boost`
handler in a file of its own. **The batch's times, wave size, quick-leave and rejoin windows**: the numbers at the top
of `config.ts`. **Raids**: `RAID_WAVE_CARDS` (false: no card at all) and `RAID_HOLDS_ROLES` in `config.ts`.

**Ping roles** made by the 🔔 Pings preset are not mentionable, so members can't spam them. A module of this bot that
pings them (giveaways, events) needs `mentionRoles: true` and `mentionEveryone: true` in its manifest, and servers
grant the Mention @everyone permission. `mentionRoles` from any module pings every role a post mentions, so welcome's
posts name roles in words (the join log, the Only for line), and the Ping a role line is the only mention of a role.

**Never** give a role that opens the server on joining in a bot that verifies people: welcome refuses verification's
Verified role, and also staff roles, level rewards, the agreeing role, roles with staff powers and roles above the
staff member's own.

## For other modules

- `core.module("welcome")?.rules(guild)`: the rules, in order (verification's agree step, moderation's import).
- It emits `welcome:welcomed` `{ guild, channel, people }` after a single or group card (never a wave card).
- It listens to `verification:verified` (a card for `newHere` people when Welcome them waits for verification) and
  `raid:ended` (the join roles it held go out). It reads `core.raid`, `verification.verifiedRole`,
  `logs.joinLog` and `leveling.rewardRoles`.

## Tables (`store.ts`)

`welcome_joins` (one row a join, 7 days: the batch, quick leaves, rejoins, held roles), `welcome_state` (one JSON row a
server: the steady count, the batch, waves, the log's timing, the Start here card, the joins probe, rules, channel
notes), `welcome_cards` (cards for Say hi and quick leaves, 30 days), `welcome_menus` (JSON, the server's own),
`welcome_log` (lines not posted yet), `welcome_clicks` (menu presses a member made this minute). Add a column or table
with a new migration at the end of `MIGRATIONS`.

The bot needs Manage Roles, and its role above every role it gives. Refusals show on the Welcome page of /settings:
`welcome`, `goodbye`, `join-log`, `start-here`, `role-menu` (posts and presses), `join-roles`, `rules`.
