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
Server, Manage Messages, Kick, Ban, Timeout), which every click carries (`event.permissions`).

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

## Where to change what

- **Numbers and text**: `config.ts` (`ATTEMPT_MS`, `PRESS_COOLDOWN_MS`, `FAST_TAP_MS`, the miss limits, the raid
  window and ages, `PASS_AT`/`MISS_AT`/`NAME_AT`, `ANSWER_QUESTIONS`, `EMOJI`, and `TEXT`).
- **Who gets what**: `check.ts` (`press`, `answerPress`, the `Plan` that decides the steps, `finish`, `miss`).
- **The steps**: `challenge.ts` (the emoji, agreeing, the question and how `ctx.decide` judges an answer),
  `link.ts` (Roblox and Minecraft).
- **Letting people in**: `gate.ts` (`grant`, the role changes, the log lines, `toStaff`).
- **Staff's side**: `review.ts` (the review card, `pending`, `lookup`), `raid.ts` (counts, the alert, `/verify raid`).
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
