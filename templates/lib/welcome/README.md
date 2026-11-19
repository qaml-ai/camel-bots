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
  Wait before giving them delay; into the queue, 100 a minute, while others wait there or a batch waits; held while a
  raid is on), the welcome (below) when Welcome them says so, a DM (only with `WELCOME_DM`), a join log line. A join
  is never run again, so nothing in it throws a wait (see "When Discord or camel says wait").
- **The welcome path** (`batch.ts`, one function for joins, I agree, verification and Welcome them by name): the first
  person in a quiet spell gets a card at once. Anyone after waits for the batch, due at the later of "the last card +
  BATCH" and "now + 10 s", set once and never moved. BATCH grows with the server (1, 5, 15 minutes: `BATCH_BY_SIZE`).
  The flush is one card: one person, a group (2-9, each pinged once, pictures for 4 at most), or a wave (10 or more,
  every card for 10 minutes after one, and every card in a raid): no names, pings or pictures, and no AI. The member
  number a card shows is the larger of Discord's count and the last number plus the people counted for the first time
  (`max(members, count + new)`), so it never repeats and is right when Discord's count already has the joiners in it.
- **Names** (`names.ts`) are checked before a card names them: a pattern (links, invites, @everyone, Nitro), then one
  `ctx.decide` for the whole card. A hidden name gets "Welcome!" with no mention, and a join log line with Welcome
  them by name (staff, or anyone with Manage Server). With the AI budget used up (or a request camel refuses) the pattern
  alone decides. Any other failure is camel not answering now (a 429, an outage, a timeout, decisions down), so the card
  waits and asks again every 30 s, and after 10 minutes of waiting the pattern alone decides (`NAMES_BUSY_MS`). If camel
  answers for some names and not others, the card goes at once: those answers stand, and only the names it couldn't read
  are left out (the join log says "I couldn't check it").
- **Quick leavers** (under 10 minutes) come off the card posted in that stay: a single card is deleted, a group card
  drawn again (an old card of a rejoiner stays). Someone back within a week gets their roles but no second card.
  Goodbyes (off by default) skip both, and say only a name a welcome card showed (checked), or an old member's that is
  no link or invite. Not someone still in a batch, waiting for rules or verification, welcomed in a wave or a raid
  (no card), or hidden.
- **Say hi** (`hi.ts`) adds names to the card's foot by editing it; presses within 5 s share one edit.
- **The join log** (`log.ts`, off until a Join log channel is picked) posts at most once a minute, 10 lines and a
  summary (it reads 2,000 lines a post and drops only what it posted). With the logs module's server log showing every
  join and leave, its plain joined and left lines step aside.
- **Rules** (`rules.ts`): welcome keeps their words (📜 Rules, `welcome:rules`). Agreeing belongs to whatever lets
  people in: with verification in the bot its check is the agreement (no I agree, no agreeing role); without it, I
  agree can give a role (held while a raid is on, like join roles, and given when it ends), and welcomes newcomers when
  Welcome them waits for the rules or joins don't reach the bot.
- **Role menus** (`menus.ts` builds them, `picker.ts` is what members use): posted menus open a private picker that
  shows what each member has (✓, green) and is edited at every press. Rules: any number, just one (a swap gives the
  new role first), just one for good, up to N, and Only for. Members are slowed to 1 press in 2 s and 10 a minute.
  A role is checked again at every press (staff roles, level rewards, Verified, the agreeing role): one that has become
  one of those is taken out of the menu and shown to staff in /settings.
- **The Start here card** (`start.ts`): posted from setup, it keeps itself up to date (one edit a change), Rules first.
- **Without Discord's members intent** no join or leave arrives. A join in the last day says joins arrive; otherwise
  setup and I agree ask Discord (`listMembers`) once a day and say so; the Start here card, Rules, I agree (which
  welcomes anyone who joined in the last week) and menus all work.
- **The hourly sweep** re-arms a batch or join log whose timer was lost, reading only the overdue times (at most 200
  servers a sweep, and it stops before the run's platform calls run out); the daily one deletes old rows.

## When Discord or camel says wait

A caught error that `isBusy` flags (a rate limit, a cap, camel's 429, a 5xx, a timeout) is never "no", "unchecked" or
"allowed". A join, a leave and a press are never run again, and an event that throws is undone whole, so a role given
or a card posted would be left with nothing written about it. The rules, in `later.ts`:

1. Write first, then act. Once Discord has changed (a role given, a card posted), nothing after it may throw a wait.
2. A read that can wait before anything is posted holds the batch: nobody is marked welcomed, and `flush` is due again in
   30 s (`RETRY_MS`). The post itself puts everyone back when it waits.
3. An edit or delete that waits is a timer, and the timer's handler runs the same code: `orLater` sets it, and the
   handler lets the wait throw so core runs it again. Kinds: `flush`, `log`, `hi`, `role`, `card` (a quick leaver's
   card), `bye` (a goodbye), `start`, `menu`, `delete`. Each is idempotent.
4. A last answer or edit uses `kept` (`answer` does), so a press that has done its work isn't undone by its reply.

To add something that calls Discord: do it last, in `orLater` from an event, or in a timer, and never leave a wait
uncaught in a join, a leave or I agree.

## Commands (group `welcome`)

- `setup` (Manage Server, private): the preview, the checklist, pickers, forms, Rules, Role menus, Post Start here
  card, Send a test, More settings (core's /settings page).
- `menu` (Manage Roles, private): role menus. `roles` (anyone, private): the tour of every menu, a step each.

## Settings (/settings, Welcome page)

Welcome channel (empty: the system channel), message, welcome title, emoji before the title, channels to point to,
Start here text, picture, Welcome them, roles for everyone who joins, the wait before them, role for agreeing, roles
for bots, Say hi, check names, goodbyes
(on/off, channel, message), join log channel, Also point to (Discord's own pages), and with `WELCOME_DM` the DM and its
message, and with `ROLE_PINGS` Ping a role. /settings' role pickers are checked after a change as setup's are.
Card colour (`accent`, an integer from 0 to 16,777,215) is kept out of /settings. It defaults to `ACCENT`; setup panels
always use `ACCENT`.

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `copy.ts`)

The bot's `ui/welcome.tsx` is for server managers (`access="guildAdmin"`, order 12). It shows this week's joins,
welcomes, leaves and waiting cards, then the setup checklist. Its tabs are Welcome card, Roles, Start here, Goodbye
and log, and People. The welcome, Start here and goodbye forms preview the same messages the bot posts. Role menus
are still built with the menu command in Discord. Role pings have no dashboard controls. The Welcome card tab has a
Welcome DM part (a Switch and the DM words) only when `WELCOME_DM` is on in `config.ts`; on Camel's app it says the DMs
won't send (`PAGE.dmLine`, chosen by `onCamelApp(ctx)` in `dashboard.ts`; /settings shows the same line). No page
method sends a DM.

Every handler needs Manage Server. Reads change nothing and use the selected server's database with `guild_id = ?`
filters. Methods check the caller's permission fresh. Picking a welcome, goodbye, log or posting channel also needs
View Channel and Send Messages there; guide channels need View Channel. A failed permission read refuses the save.
Roles go through setup's `checkPicks` with this caller, and the done words name any roles it left out. A channel or role
picked from a picker Field is checked by `core.checkSettingIn` (this server's listing), on every call: a hand-made call with
another server's id is refused. A bot role newly picked (not already saved) must be below the caller's highest role, not have
Administrator or Manage Server, and not hold any permission the caller lacks (`memberPermissions(guild, caller, null)` against
the role's permissions; the server's owner is exempt from all of it), and never a managed role or @everyone: the refusal uses
`PAGE.roleCut`'s words (`powers` for Administrator or Manage Server, `yours` for a permission the caller lacks). The roles save
reads `listRoles` once and passes it on. Roles already saved stay. A role newly picked for new members, the bot or agreeing to the rules
also needs the caller to hold Manage Roles (or Administrator, or own the server), as Discord asks of anyone giving a role:
the host names only some permissions, so a role's own list can't show all it holds.

Data:

- `welcome_overview()` returns `joined`, `welcomed`, `left`, `waiting`, `hidden`, `waiting_hint`, `checks` and `days`.
  Counts cover joins in the last 7 days; `days` has seven local calendar days ending today, with `id`, short weekday
  `day`, `joined` and `left`. `checks` has `id`, `tag`, `tone`, `text`, from setup's checks and the saved joins probe.
  It never runs that probe. It adds a row for each of the module's own problems from `core.problems` (setup's post and
  role rows already say the kept ones).
  Form defaults are `channel`, `title`, `emoji`, `message`, `color`, `picture`, `when`, `when_choices`, `say_hi`,
  `check_names`, `roles`, `delay`, `bot_roles`, `agree_role`, `verifies`, `start_text`, `guide` (`id`, `channel`,
  `note`), `rules` (`id`, `text`), `discord_page`, `goodbye`, `goodbye_channel`, `goodbye_message`, `log_channel`, and `has_dm`, `dm`, `dm_message` (`has_dm` is `WELCOME_DM`).
  `test_line` and `start_line` always have words; `roles_line`, `menus_line` and `dm_line` are present when they apply.
- `welcome_preview({ kind, ...fields })` returns `{ card }`, a Message. `kind` is `welcome` or `goodbye`. Every field of
  those two forms is optional. It also accepts their fixed `part` argument.
- `welcome_start_preview({ start_text?, welcome_guide?, welcome_rules?, discord_page? })` returns the Start here card
  the same way. It has its own handler because the page host asks every method a live preview sits under for that
  Form's required lists, so a shared preview would refuse the other two. The welcome face is the
  caller, with their member avatar and the server's member count plus one. Invalid picture links and colours are
  left out of the preview; saving refuses them.
- `welcome_people({ show?, q?, page?, limit? })` returns `{ rows, total }`, newest joins first, 25 at most per page.
  `show` is `all`, `welcomed`, `hidden`, `waiting` or `left`. Each row has `id`, `user_id`, cleaned `name`, default
  `avatar`, `joined_at`, `status`, `tone`, `roles_line`, `can_name`. Hidden names remain visible to managers, as in
  the join log. A row's `can_name` is only a display hint; the method checks the join and current membership again.

Methods return `{ done }` and use only the server and caller supplied by the page host:

- `welcome_save({ part, ...fields })`: `card` takes `welcome_channel`, `title`, `welcome_emoji`, `message`,
  `welcome_color`, `picture`; `when` takes `when`; `sayHi`, `checkNames` and `goodbyeOn` take `on`; `roles` takes
  `welcome_roles`, `welcome_delay`, `welcome_bot_roles`; `agree` takes `welcome_agree_role`; `goodbye` takes
  `welcome_goodbye_channel`, `goodbye_message`; `log` takes `welcome_log_channel`; `dmOn` takes `on` and `dm` takes
  `dm_message` (both refused while `WELCOME_DM` is off). The agreeing role is refused
  when verification is installed. Each value goes through `core.checkSetting`, or `core.checkSettingIn` for channels and roles (a no refuses with its words), then `core.setSetting`, or setup's plain helpers, then `welcomeSettingsChanged`
  with the changed keys, as /settings does. An empty channel or agreeing role clears it. Roles for bots are checked as /settings checks them
  (see above), and only when the list changed. `@everyone` or `@here` newly typed in the title or message needs Mention Everyone in the
  welcome channel, in the goodbye message the goodbye channel, in the Start here text, a rule or a channel note the Start here
  card's channel (checked when the card is redrawn, and when it is posted, for the saved words). A channel note is also checked
  against the welcome channel, since every welcome card shows the notes. Moving the welcome or goodbye channel makes the saved
  words (and the notes) new there, so they are checked again. Goodbyes that are on with no goodbye channel go to the welcome
  channel, so moving it checks the goodbye message too; "Send a test" and "Welcome them by name" need the presser to have
  Mention Everyone in the welcome channel when the saved title, message or notes ping. A member named
  `@everyone` or `@here` can't ping: `shownName` puts a zero-width joiner after every `@`. A Start here card deleted in Discord
  (or in a deleted channel, or one the bot isn't added to) is the "not posted" state (`start.gone`): saves succeed and the overview
  says to post it again. A save that would redraw the posted card where the caller can't see and post saves the settings, skips
  the redraw and says `PAGE.done.startLater`: the card shows them the next time it is redrawn or posted (a role menu change, /settings,
  the `start` timer, or someone who can post saving or posting it). When the caller's permission read fails because the
  channel is gone or the bot isn't added (`classifyRefusal`), the save marks the card gone (`start.gone`) and answers as usual.
- `welcome_guide({ start_text, welcome_guide, welcome_rules, discord_page })` saves the Start here form together.
  `welcome_guide` holds up to 5 `{ channel, note? }` rows; `welcome_rules` up to 15 `{ text }` rows. It uses
  `saveGuideChannels`, `saveChannelNotes` and `saveRules` with their individual refreshes off, then the same change
  hook redraws once. The hook also accepts `notes` and `rules` for those state changes. Discord's forms keep their
  own refreshes. Row ids from defaults are accepted by the handlers but are not saved.
- `welcome_send({ what, welcome_post_channel?, member? })`: `test` calls setup's `sendTest` (you as the new member, deleted after
  a minute), with a 20-second cooldown per caller and server. `start` uses `putStartCard`, the same function
  `postStart` calls, replacing the old card. `name` calls the join log's `nameThem` only for a hidden join of the
  last 7 days, still in the server and not already named. It also checks the caller can post in the welcome channel.
  If the welcome is queued by the existing batch, its done words say that.

Safe to change: labels, help, card defaults, and layout using the existing fields. Keep the `welcome_` prefix on
pickers, colour, emoji, duration and FieldLists (their child fields keep their short names). Do not rename released
handlers or fields, weaken permissions, skip the shared change hook, write in a read, or widen a query to other
servers. Tests for compilation, field names and the seven-handler budget (4 data, 3 methods) are in `tests/templates-welcome-page.test.ts`.

## Where to change what

1. **The welcome's words** ("Welcome to the Cafe, grab a coffee!"): `WELCOME_TEXT` in `config.ts` (servers already
   using the bot change theirs with ✏️ Message in setup). The `title` setting defaults to `COPY.welcomeTitle`; `emoji`
   defaults to empty. Servers change both in /settings. The `accent` setting colours welcome and Start here cards.
   Several lines picked at random: `WELCOME_LINES`.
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
welcome after an hour"**: in `batch.ts`, after `setCardOf`, `await core.timers.set({ guild, kind: "delete", key: posted.id, when: 3_600_000, data: { channel } })` (index.ts's `delete` timer already deletes it, and tries again when Discord says wait). **"Thank boosters"**: `boosts: true` and a `boost`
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

## Size and speed

About 109 KB of its own code bundled (111,863 bytes: `ownBytes` in the first test of `tests/templates-welcome.test.ts`),
under the 135 KB ceiling and over the 90 KB tier: everything in the spec's v1 is built, and the first review's fixes
(waiting, the sweep, raids, role checks) added about 8 KB to the 102 KB it had, and the second review's about 2 KB. Command text: 306 characters of the bot's
8,000. Queries: a join in a quiet spell is 15 (core's own are 3 of them), or 21 with a Join log channel (6); a join while a
batch waits 9 (12 for the first of a batch); a leave 7; a role menu press 5; a message 0 (there is no message handler).
`tests/templates-welcome-round1.test.ts` holds these numbers.

## Tests a change updates

The tests are `tests/templates-welcome.test.ts` (the spec's scenarios, numbered like docs/templates/welcome.md section
13) and `tests/templates-welcome-round1.test.ts` (one test for each fix after the first review, named B1-B3, S1-S10 and
N1-N6) and `tests/templates-welcome-round2.test.ts` (the second review: B1, S1, S2 and N1-N6).
Run all three after a change, one file at a time: `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<file>`.
Tests quote the default copy, so a change to it is a change to the tests that name it:

| You change | Update |
| --- | --- |
| `WELCOME_TEXT` | Scenarios 1, 7 and 13 and 59 (they quote "Hi <@…>, make yourself at home in **Server A**…") |
| `WELCOME_DM` (or the Welcome DM default) | The first test's "no Manage Messages without WELCOME_DM", scenario 21 (the raid test turns it on), and the DM test in the round-1 file |
| `ROLE_PINGS` | The Ping a role test in the round-1 file |
| `COPY` words | Every test that quotes the old words: search both test files for them |
| `PRESETS`, `MAX_MENUS`, `MAX_MENU_ROLES`, `MAX_ROLE_BUTTONS` | Scenarios 38-52 and the S7, N4 and N6 tests |
| `BATCH_BY_SIZE`, `GATHER_MS`, `WAVE_LINE`, `WAVE_QUIET_MS` | Scenarios 6-11, 31 and the B2 and B3 tests (30 s holds, a wave of 12) |
| `RETRY_MS`, `NAMES_BUSY_MS`, `BYE_LATE_MS` | The B2 test (30 s, 10 minutes), the goodbye test and the S3 timer tests |
| `QUICK_LEAVE_MS`, `REJOIN_MS` | Scenarios 12-14 and 30, and the S4 and S5 tests |
| `RAID_WAVE_CARDS`, `RAID_HOLDS_ROLES` | Scenario 21 and the S8 test |
| `NAME_LINE` | Scenarios 15-17 |
| `HI_EDIT_GAP_MS`, `CLICK_GAP_MS`, `CLICKS_A_MINUTE` | Scenarios 28, 29 and 46, and the S3 Say hi test (the S7 test clears the presses) |
| `MAX_RULES`, `RULE_MAX`, `COMMON_RULES` | Scenarios 32 and 37 |
| `EXTRA_BUTTONS` | The Start here card tests (57, and N3's button order) |
| A column or table (`store.ts`) | The queries test and any test that inserts rows by hand (`welcome_joins`, `welcome_log`) |
