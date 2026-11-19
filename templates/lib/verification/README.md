# Verification

New members press Verify on a panel in #verify and pass a check that fits how risky the account looks: a tap on the
emoji named in words (the default), nothing more (Just press Verify), or one typed answer judged by `ctx.decide`; an
optional Roblox link through the roblox module or a Minecraft name; an account that is too new answers the question or
waits for staff. Staff
review the cases the checks can't settle on a card in a staff channel, or in `/verify pending`. Raid mode turns the
check stricter when many new accounts arrive at once. Passing gives the Verified role and takes the Unverified role;
by default the module asks servers for Manage Roles only.

## How it works

- **The panel** (`/verify setup` posts it in #verify): the server's Panel message, its icon, and the **Verify** button
  (`verification:go`). With the roblox module and its link required, the button says **Verify with Roblox**; with
  `GAME = "minecraft"`, **Verify with Minecraft**. A press answers private, so nobody sees anyone's check.
- **The check** is a private card edited in place, one step at a time: the link, the emoji, agreeing to the rules, the
  question. What it asks is in code, from what is known for free: the account's age from its Discord id, the person's
  record here, raid mode, and the name check (`ctx.decide`). The plan and the emoji's place live in
  `verification_attempts`, never in a button's customId, and a card older than 15 minutes says it expired.
- **Misses**: a wrong tap, or an answer that doesn't fit, is one. Three in 10 minutes is a 10 minute break; six in a day
  goes to staff (or is a day's break when nobody can look). A wrong emoji adds the question, and two wrong answers go to
  staff, so a real person who writes oddly gets a human.
- **Staff review**: with Staff review on "When the checks aren't sure" (the default), a doubtful answer, a name that
  looks like staff, a very new account, raid mode or "Everyone" posts a card in the staff channel: Approve, Deny (with a
  reason the person sees), More (their record). A raid posts no card for each person: the pending list counts them.
- **People are told in #verify**, in a line only they are pinged by, deleted after 5 minutes: a private reply can't be
  changed once its event is over. Deny all pings nobody.
- **Raid mode** is core's, one per server (`core.raid`): Verification starts it from presses counted together (new
  accounts, or three times as many of any age) and, with the Server Members intent, from joins in a minute. It posts one
  alert with End raid mode, Keep it on for 2 hours and Deny everyone waiting, repeats the minute's numbers in the log,
  and ends by itself. `pause` lets nobody new in, `staff` sends everyone to staff, `stricter` asks everyone the question
  and holds accounts under 7 days for staff.
- **Setup** is one private checklist: the Verified role (made, or one the server has), a test, the panel, the guided
  way to hide the rest of the server, and the staff channel. The daily safety check reads the roles and channels and
  warns when people who haven't verified can't see #verify, or when the server grew with nobody pressing Verify.
- **Without the Server Members intent** joins and leaves never arrive. Everything still works because people press
  Verify; what needs the intent is the Unverified role given on joining, raid mode from joins, the safety check's joins,
  and "Remove people who haven't verified after" for people who never pressed it.

## Commands (group `verify`)

- `setup` (Manage Server, private): the checklist, in the channel where the panel should go.
- `pending` (Moderate Members, private): who waits for staff, oldest first, with a picker to review someone and Deny all
  (asked first).
- `lookup member` (Moderate Members, private): someone's record: how they got in, misses today, the rules, their game
  accounts, and Verify now, Remove verification, Reset, Unlink Minecraft.
- `raid state [for]` (Moderate Members, private): raid mode on (for a length, or Raid mode lasts) or off.

Staff buttons check the server's staff roles (General), its owner, or the presser's Discord permissions (Admin, Manage
Server, Manage Messages, Kick, Ban, Timeout), which every click carries (`event.permissions`). Timed-out staff are
told they're timed out, staff by Discord permission too. In a server reached by a public link that allowed neither
roles nor moderation the bot can't read a presser's permissions, and says so. Approve refuses someone who left the
server (Deny still records a decision), on the cards and the page.

## Settings (/settings)

Verified role (made by setup), also give (up to 5), unverified role, challenge (emoji, button, question), question,
what counts as a good answer, new accounts (7 days), staff review (unsure), staff check accounts younger than (off),
check names (on), agree to the rules (off), rules and full rules channel (hidden when welcome is in the bot: its
rules are the bot's), members from before setup skip it (on), send them to, panel message, staff channel, log channel, raid
mode at (10 new accounts in 2 minutes), when raid mode is on (stricter), raid mode lasts (30 minutes), hide the verify
channel after (with `CHANNELS`), Roblox link required (with the roblox module), Minecraft link required / one account
per member / names (with `GAME`), remove people who haven't verified after (off) and remove after 6 misses (with
`KICKS`).

## Switches in config.ts

- **CHANNELS** (off): the manifest adds `channels` and `manageChannels`, and setup gets Make #verify, Keep these open,
  Hide picked channels and Undo. Every overwrite changed is kept as it first was (`verification_locks`), and the changes
  go through the queue (lane `moderation`) so 25 hidden channels (two changes each) wait their turn rather than going
  past Discord's 30 changes a minute.
- **KICKS** (off): the manifest adds `moderation`; /settings gets the two removals, and a kick is a queued moderation job.
  The module kicks at most 20 in 10 minutes (camel stops a bot's kicks and bans for 30 minutes past that), so a raid's
  later kicks wait on a timer and go out as the window clears. On Camel's app a bot may kick or ban only so many people
  an hour and a day: past that, a removal isn't tried again, and the log says so and that staff can kick them by hand
  (a bot on its own app has no such limit).
- **GAME** (null): `"minecraft"` adds the Minecraft name step and its three settings. Roblox is the roblox module's: it
  is used when it is in the bot, and never kept here.

Flipping a switch is one line; a server's own settings are /settings'. Values members and staff read (thresholds, the
emoji pool, the AI's questions, every text) are in `config.ts`.

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `config.ts`)

`page.tsx` is a bot's `ui/verification.tsx`. Server managers open it (`access="guildAdmin"`, and every handler needs
`manageServer`). From the top: a notice while setup isn't done (never set up, or set up before and now missing its
Verified role or its panel, each with its next step), the raid box while raid mode is on (first, as it can't wait: End
raid mode, Keep it on for 2 hours, Deny all N waiting), the module's problems (Needs fixing: what /settings shows, each
with its channel and when), four tiles (Waiting for staff with the longest wait, then Got in, Didn't finish and Missed
the check, each in the last 24 hours), the quiet box on a calm day (new accounts verifying in the last 2 minutes
against Raid mode at, Turn on raid mode for a length), and five tabs. That volunteer staff keep using the cards,
`/verify pending` and `/verify lookup` is said in Waiting's empty words and under Settings' Staff part.

A new server (no event since the module was added, so its tables aren't there yet) gets `empty` answers built from the
code: the not-set-up notice and the help line in words that name no command path, the quiet box at the default Raid
mode at, every Settings field on its default, the panel's preview with the default words, the Stopped at and What
filters, and the sections the switches show (`KICKS`, `CHANNELS`, `GAME`). Roblox and welcome depend on the bot's other
modules, so their parts show from the first real read.

Who sees what: everyone with Manage Server in the server reads everyone's record, answers and signals included (what
the staff card shows). So can the bot's owner and its editors, in servers the bot reached without a public link.
Acting is the cards' own staff rule, read fresh on every press: a staff role or a moderator permission (Manage Server
is one, so every manager is verification staff), never while Discord has them timed out, and never on their own
record. Deny's "Also remove them from the server" (with `KICKS`) also needs the presser's Kick Members and a highest
role above theirs. Raid mode is the whole bot's: End and Keep it on say so in their windows. Someone who reads but
can't act (the bot's owner or an editor without Manage Server) gets one line in the Member window saying why
(`missing_line`).

- **Waiting**: Deny all N waiting first (2 or more, raid mode off; its window says it's everyone waiting, whatever the
  search or filter shows, and that nobody is removed), then who waits for staff, oldest first, with their account's
  age, how often they were turned away before, why staff look, their answer, the signals and their Roblox name;
  Approve (not for someone who left: refused there too) and Deny (a reason they'll see, and Also remove them with `KICKS`; without it, or
  without Kick Members, the window says how to remove them); Account age filter. What Deny all tells people follows raid mode at
  the press, on the cards too (`DENY_ALL_REASON`). **Didn't finish**: who pressed Verify and stopped, and the step they
  stopped at (a step is kept a day, so an older row says so); Pressed Verify (24 hours first) and Stopped at filters; a
  line counting people who joined and never pressed Verify (with joins). **Turned away**: denied or verification
  removed, by whom, the reason they see, Reset. **Activity**: got in, missed and waited for staff each day for 14 days
  (shown once anything happened), and every event of the last 30 days (the default), with What and When filters; a new
  account's age in Details. **Settings**: every verification setting this bot shows, a part per Form, the panel with a
  live preview, where the panel is posted and Post the Verify button again, and General's staff roles (shared by the
  whole bot) in the Staff part.
- **Member** window (a click on any row): where they stand (and where they stopped, while that's kept), the account's
  and joining dates, their ID, when they agreed to the rules, Roblox and Minecraft, the reason they see when turned
  away, their answer and the question, why staff look, signals, misses (at which step, while their open step holds
  this try's plan) and a break, and Approve, Deny, Verify now,
  Remove verification, Reset, Unlink Minecraft as they apply; their last 30 days, staff's decision on them first.

Data (read-only, `guild_id = ?` first; a field that doesn't apply is left out, never null):

- `verification_overview`: no args, or `part: "panel"` with `panelMessage` (the live preview: `panel` alone, the panel
  as `panelCard` draws it with those words; one server read for its name and icon). Otherwise `waiting passed
  unfinished missed set_up`, `setup_line? panel_channel? oldest_line? newest_wait_at? help_line never_line?`,
  `problems?` (`id text at channel?`: a refused post in the page's words by its kind, the module's own in its words),
  `deny_all_title? deny_all_line? deny_all_label?` (the label only off raid mode), `raid?` (`started_line mode_line
  ends_line deny_all_label?`) or `quiet` (`young raid_at hint_line? manual_line? start_line can_start`), `days` (`day
  passed waited missed`, 14 UTC days, oldest first) and `active` (any of them non-zero), `settings` (what each Settings
  field starts on, by the Field's name; hidden settings left out) and `welcome_on roblox_on minecraft_on kicks_on
  channels_on`. No Discord call, but core.problems
  reads the server's channels once when a problem names one.
- `verification_people`: `view` (waiting, unfinished, turned, activity, member), `page` (1,000 at most), `limit` (25 at
  most), `q` (a name or an ID), `age` (waiting), `since` and `step` (unfinished), `show` (turned), `what` and `when`
  (activity), `member` (member). `rows`, `total`, `steps` (unfinished) and `whats` (activity) for the filters. Each row
  has `id user_id name avatar at`; waiting `account_line tag? tone? denied_line? why_line? answer? signals_line?
  roblox_line? remove_line? can_approve can_deny can_kick`; unfinished `step_name account_age misses`; turned `by_line deny_reason?
  denials_line? can_reset`; activity and member `what tone line?` (an event's `id` is `kind:at:user`; a member's
  decision row, first on page 1 and counted in `total`, is `decision:status:at`). Discord calls:
  the Roblox names once a page (with the roblox module), Kick Members once (waiting, with `KICKS`), up to 5 staff names
  (turned).
- `verification_person`: `member`. `status_line account_at joined_at? rules_at? deny_reason? answer? question_line? why_line?
  signals_line? misses_line? break_line? roblox_line? minecraft_line? missing_line? remove_line?` and `can_approve can_deny can_kick
  can_verify can_remove can_reset can_unlink` (each true only when the viewer may act and it applies). One member read,
  the Roblox account, and the role order only when Remove verification would show.

Methods (both need Manage Server, asked fresh; each answers `{ done }`, the words shown after the press):

- `verification_act`: `action` and its args, each the card's own action through the same plain function in
  `staff.ts`, which checks the presser again (staff, not timed out, not their own record) and the state now: `approve`
  and `deny` (`member`, `reason`, `remove`) are the review card's Approve and Deny; `deny_all` (`before`: the newest
  wait the page showed; only those waiting since then or earlier, 1,000 a statement and 20,000 a press, and the words
  say how many still wait) is `/verify pending`'s Deny all; `verify`, `remove`,
  `reset`, `unlink` (`member`) are `/verify lookup`'s record buttons; `raid_on` (`verification_raidFor`, 5 minutes to
  24 hours), `raid_end` and `raid_keep` are `/verify raid` and the raid alert's buttons; `post_panel` posts the Verify
  button again in the verify channel.
- `verification_settings`: `part` (check, rules, staff, roles, panel, arrival, raid, roblox, minecraft, kicks,
  channels) and that part's fields (`SETTINGS_PARTS` in `dashboard.ts`). A Verified, Also give or Unverified role with
  staff powers, that is a staff role or that an integration manages is refused first, in verification's words; then
  each field is checked as /settings checks it (`core.checkSettingIn`, which also checks a channel or role is this
  server's); the changed ones are saved, then the module's `settingsChanged` runs once with the keys that changed.
  The staff part's `verification_staffRoles` is General's: checked with `core.checkSettingIn(guild, "staffRoles", …)`
  (this server's roles, never @everyone or a managed one), saved first with `core.setGeneral`, and `settingsChanged`
  hears `core.staffRoles`. No staff role may be the Verified, an Also give or the Unverified role, checked on every save
  of either part; when /settings' General page saves such staff roles anyway, `settingsChanged` shows it as a problem
  ("staff-roles") until they no longer overlap. A part this bot hides is refused. A picker, duration or list Field's name starts `verification_` so it can't clash with another
  module's page in an all-in-one bot.

Safe to change: the page's layout and fixed words (keep each true for every row it shows on), which tabs show and their
order, page sizes (`pageOf`), and the words in `PAGE`. The check's steps, numbers and the switches stay in
`config.ts`, and setup stays `/verify setup` in Discord.

Not safe to change, as bots keep old copies of the page: a released handler's name, args and fields (add-only: new
names, optional args and fields are free); `needs` (only grows); the checks inside each plain function (staff, timed
out, own record, Kick Members and the role order for a removal, the state now, all read fresh); `guild_id = ?` on every
read; data stays read-only (no write, no send). A refusal goes through `who.refuse` with `PAGE` words, never a card's
text, which holds mentions.

## Where to change what

- **Numbers and text**: `config.ts` (`ATTEMPT_MS`, `PRESS_COOLDOWN_MS`, `FAST_TAP_MS`, the miss limits, the raid
  window and ages, `PASS_AT`/`MISS_AT`/`NAME_AT`, `ANSWER_QUESTIONS`, `EMOJI`, and `TEXT`).
- **Who gets what**: `check.ts` (`press`, `answerPress`, the `Plan` that decides the steps, `finish`, `miss`).
- **The steps**: `challenge.ts` (the emoji, agreeing, the question and how `ctx.decide` judges an answer),
  `link.ts` (Roblox and Minecraft).
- **Letting people in**: `gate.ts` (`grant`, the role changes, the log lines, `toStaff`).
- **Staff's side**: `review.ts` (the review card, `pending`, `lookup`), `raid.ts` (counts, the alert, `/verify raid`),
  and `staff.ts` (each staff action as a plain function the cards and the dashboard both call).
- **Removing people** (`KICKS`): `kicks.ts` (camel's line) and `join.ts` (`kickJob`, Deny's `removeNow`).
- **Setup and the daily check**: `setup.ts`; what the bot does to channels: `channels.ts`.
- **The look**: `views.ts`. **Settings**: `settings.ts`. **Commands and customIds**: `index.ts`.
- **Defaults and new settings**: `settings.ts`; a new one is read with `(await core.settings(guild)).<key>`.

## Tables

`verification_servers` (the gate's start, the panel, setup's step 2, the raid alert, Give everyone's total, Hide's plan,
the day the AI-budget line was logged, the safety check's member count and when it read it), `verification_members` (one
row per person who pressed Verify or was let in), `verification_attempts` (one live step per person), `verification_events`
(passes, misses, joins and staff waits for 30 days), `verification_links` (Minecraft names, claimed only) and
`verification_locks` (the channel overwrites Undo puts back). A column is added with a new migration at the end of
`MIGRATIONS`; never edit one that ran.

## Limits

- The manifest asks for Manage Roles and the Server Members intent, plus Manage Channels with `CHANNELS`, Kick/Ban/
  Moderate Members/Manage Nicknames with `KICKS`. Never `messages`: nobody is DMed.
- On Camel's app a bot may kick or ban 10 people an hour and 30 a day, every server and module counted (a bot on its
  own app has no such limit). A removal that limit stops stays undone and isn't tried again: the log says so in the
  module's words (`kickLimitWords` in kicks.ts, `TEXT.kickLimit`), and Deny's "Also remove them" (which removes in the
  press, on the card and the page) turns them away and says they weren't removed, in the same words. Deny all never
  removes anyone by itself.
- A Deny-and-remove that goes to the queue (past camel's 20 kicks in 10 minutes, or a kick that failed another way)
  acts later on the presser's say at the press: the job checks only that the denial still stands (nobody reset or let
  them in since), not the presser's permissions again.
- Setup's card answers only the person who ran setup, and only while they have Manage Server (the click's own
  permissions), so someone who lost it since can't press an old card.
- One `ctx.decide` a check at most (an answer's questions and the name, or the name alone). When the day's AI budget is
  used up the name check is skipped and answers are judged by the code checks alone (logged once a day: "The AI check was
  skipped…"), with staff looking when it isn't sure. Camel saying wait is never a pass or a miss: the person presses
  again, or the answer is asked again.
- Presses are 3 seconds apart at least; an expired card needs a new press. Role changes for a pass are direct, or queued in
  lane `moderation` (100 a minute) when others wait there or Discord says slow down. Give everyone offers itself only
  under 1,500 members, and shows how many minutes are left.
- The bot needs Manage Roles, and its role above the Verified role: a refusal shows on the Verification page of
  /settings ("verified-role"), and posts that fail show with their purpose ("panel", "log", "review", "ping", "raid",
  "safety", "no-staff", "gate").
