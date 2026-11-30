# Trivia

Trivia rounds in any channel the bot is in: 10 questions with buttons (or typed answers), from a built-in bank of 480,
the server's own questions, or AI questions on any topic. A daily question with streaks, leaderboards for the week, the
month and all time, weekly results, and staff tools for questions and points. Spec: docs/templates/games.md.

## How a round works

- `/trivia play` checks (in a server, a trivia channel, the bot added there, one round a channel, 3 a server, AI
  limits), then posts the lobby. Question 1 comes 10 s later; each question is a card with a button per option.
- Answers are timed by Discord's clock (`event.at`, and the card's id), so a pick made in time counts even if the bot
  handles it late. One pick a person a question, private replies. From question 2, a question closes a second after
  everyone who answered the one before has answered (`CLOSE_EARLY`).
- Typed questions: code judges first (`judge.ts`: case, accents, other right answers, and a typo only inside a word of 5
  letters or more that keeps its first letter; in a word under 9 letters the typo is an added, dropped or swapped letter,
  never a changed one, so Monet is not Manet or Pluto Plato, `CHANGE_FROM`; numbers, Roman numerals and short words match
  exactly; a leading "A" stays part of "A negative" and "A-ha"). A guess that says
  one of the question's wrong options, or is as near to one as to the right answer, is wrong without asking the AI. Then
  one `ctx.decide` call for what's left (`settle` in `rounds.ts`). The earliest right guess wins. A hint shows at half
  time, and half points start once the hint is on the card.
- A busy AI (slow down, briefly out) is never a verdict: the guess waits and is asked again in 3 seconds; at the close it
  is asked once more, then code decides and the reveal says the check was missed. Decisions that are down (not set up, or a
  request camel refused) are asked once at the close and not retried (`aiTrouble` in `ai.ts` tells budget, busy and
  down apart). Only the budget turns AI judging off for the round. Guesses with the same text are one AI item. A busy daily answer records nothing. A busy post or edit (a question, a reveal, the end card, the daily
  question, the weekly results) is tried again by a timer (`POST_AGAIN_MS`, `POST_TRIES` in `config.ts`).
- The reveal edits the card, gives points (`pointsFor` in `rounds.ts`), and asks the next question 5 s later. Three
  questions in a row with no answers end the round. The end card has Play again, the leaderboard and Report.
- At a round's end, `trivia:points` goes out on the bus for each scorer (economy turns points into coins).
- Every step is a core timer keyed by the channel (`ask`, `close`, `hint`, `settle`, `gen`, and the retries `show`, `end`,
  `pay`, `lobby`), safe to run twice. The daily question has `daily`, `week`, `dpost`, `dclose` and `wpost`. A round the bot left stuck (a
  minute past its next step) is ended by the next play there or the hourly sweep, which stops when calls run short.

## Commands (group `trivia`; a bot of trivia alone has them without the group: `/play`)

- `play [category] [topic] [questions] [mode]`, `stop` (the starter, the staff roles, or the owner), `scores`.
- `questions` (Manage Server, private): add, import a file, remove, and look at benched questions.
- `points action [member] [amount]` (Manage Server, private): give, take, reset one member, or everyone after a confirm.

## Settings (/settings, Trivia page)

How people answer, Questions a round, Time to answer, Difficulty, Trivia channels, Language for AI questions, AI rounds
a day, Daily question channel and time, Daily questions from, Daily topic, Weekly results, and Weekly champion role
(only with `TRIVIA_CHAMPION`). The time zone is core's (General page). The dashboard's Settings tab changes the same
ones, but the champion role and the time zone (below).

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `copy.ts`)

`page.tsx` is a bot's `ui/trivia.tsx`. Everyone in the server opens it (`access="member"`, `refresh="off"`, `order={30}`:
the games combo is trivia 30, counting 31, dice 32). From the top: the viewer's name and picture (as leveling's card
has), three tiles (Your points this week, Your place this week as "#20" with "of 38 players this week" under it, Daily
streak) and tabs Leaderboard, You and Rounds for everyone; Questions (its count is the
reported and benched questions) and Settings only for Manage Server, pruned for everyone else.

Who sees what. A member sees what the server's cards already show everyone: names, points, places and wins on the
leaderboard, and the latest round of each of the newest rounds' first 2 channels they can open. Their own stats, streaks and daily answers are theirs
alone, as My stats and the daily replies are private in Discord. No member read touches a question that can still be
asked: never the server's own questions, the AI-written ones, or the open question of the day's answer (a day's answer
shows on You only once a newer day has posted, as Discord takes answers to the latest day until then). A round in a
channel the viewer can't open isn't listed, so a staff room's topic and players stay there. Managers see and change
everything here, and every action asks Discord for Manage Server again on each press. The bot's owner and its editors
read everything in servers the bot reached without a public link.

What it asks Discord: nothing, except the Rounds tab (whether the viewer manages the server is camel's answer,
`who.can("manageServer")`: no read for a manager or a member, one read of their server permissions for the bot's
owner or an editor; a manager sees every channel's rounds; anyone else, one read of their permissions in each of the
newest rounds' first 2 channels, so two reads at most however many channels played, and one member reloading the
page can't fill the bot's Discord actions; a channel's answer never makes anyone a manager; with no round to list,
nothing), Change points (one read of the member) and a
settings save that picks a new channel (one read of the server's channels for each channel setting it changes). Rounds
in further channels aren't listed for members. On Rounds, a read that fails hides that channel's round. Anyone but a
manager whose list is empty reads one line, "No rounds to show yet.", whatever the reason (no round, rounds only in
channels they can't see, reads that failed), so it never says that rounds ran where they can't look. With no round at
all, everyone reads it (who manages the server isn't known without a read); a manager's empty list otherwise says
there were none in the last 7 days. In a server that added the bot by its public link without allowing roles, those
reads are refused before they reach Discord: camel's word on a manager still shows them everything, and a member
nothing.

- **Leaderboard**: the board for this week, this month, all time or last week, paged with search, the viewer's own row
  ending in " (you)"; a row opens the player's window (their name, and their points and place this week, this month and
  all time, from the row alone, as the board's Show choices show anyone; a manager's Give, Take and Reset points);
  Change someone's points (managers); How points work (a fold, one rule a line, built from `config.ts`'s numbers).
- **You**: the question of the day as it stands for the viewer, a link to it, when it closes or the next comes, the
  best daily streak, and the Mention me switch (40 people at most); then this month, all time (place), right answers
  (%), best round streak, rounds played and won; their last 10 daily answers in a fold ("Your daily answers", Right or
  Wrong).
- **Rounds**: the latest round of each channel from the last 7 days (a channel keeps only its last round, its answers
  7 days), playing now first: what it is about, how far it got, who leads or won, who started it. A member gets those
  of the newest rounds' first 2 channels they can open.
- **Questions**: counts; Reported by players (Keep, Remove, and Edit for the server's own); Your questions (Add a
  question, Add many at once by paste, Edit, Remove; search, filters All, On hold, Typed only). The page says "On hold"
  where the cards say benched. The lists show no question numbers, so the windows name a question by its first words
  (`short`) and the done words name no number.
- **Settings**: Rounds, AI questions (one card: today's AI rounds and answer checks as two bars, the last 7 days by
  weekday), Question of the day (a "Post a question every day" switch in its form, channel, time, where questions come
  from, topic) and the weekly results switch, then
  Reset everyone's points in a danger box. The time zone is read-only here (`zone_line` says to change it with
  /settings), as it is the whole server's.

Data (read-only, `guild_id = ?` first on every read; a field that doesn't apply is left out):

- `trivia_board` (`needs: []`): `view` (board, rounds), `when` (week, month, all, last), `page` (1,000 at most),
  `limit` (50 at most; rounds 25), `q`. `rows`, `total`, `empty_line` (rounds). Board rows `id user_id avatar place
  place_label name row_name points`, and the player window's `week_points month_points all_points week_line?
  month_line? all_line?` (each "#3 of 38 players" on that board; one ranking query each a page, so the window needs no
  fetch: a member-readable fetch taking the row's id draws the compiler's member_row_data warning, which the catalog
  check refuses). `row_name` is the viewer's own name with " (you)". `avatar` is Discord's default picture for the
  id: no picture is stored. Round rows `id channel_id title tag
  tone progress_line result_line started_line? at?`.
- `trivia_me` (`needs: []`): no args. The viewer's own: `name avatar week_points month_points all_points week_place
  week_place_hint? all_place_line? right answered right_hint best_streak rounds wins daily_streak streak_unit daily_best
  notify daily_on today_line today_closes_at? today_channel_id? today_message_id? next_at? days points_line
  rounds_line me_line?` (`rounds_line` and `me_line` are markdown, for the command's pill); `days` rows (the last 10)
  `id day_line question answer_line? tag tone`.
- `trivia_questions` (Manage Server): `view` (own, reported), `show` (all, benched, typed), `page`, `limit` (10 at
  most), `q`. Own rows `id question_id question answer wrong also category answer_line wrong_line also_line?
  category_line? tag? tone? short` (the raw parts are the Edit window's defaults). Reported rows `id key question short
  answer_line wrong_line from_line reports_line keep_line remove_line tag tone`, and for the server's own the Edit
  window's `question_id answer wrong also category` (one read of their rows): the AI-written cache is read only by the keys of
  this server's own reports and bench (questions already played here).
- `trivia_admin` (Manage Server): no args. `settings` (every shown key; each settings form sends it back as `was`), `daily_on`, counts (`own own_benched benched
  reported`), AI use (`ai_today ai_max checks_today checks_max ai_days`, each day's `day` a short weekday), `daily_line
  next_at? zone_line reset_line` and the hints.

Methods (`{ done }`, the words to show after the press; a refusal is `who.refuse` with page words):

- `trivia_settings` (Manage Server): any of the 12 shown keys (pickers as `trivia_questionTime`, `trivia_channels`,
  `trivia_dailyChannel`), `daily` (true or false: the question of the day's switch), and `was`: what the form or switch opened with (`trivia_admin`'s
  `settings`; a call without it is refused in the page's reload words). What /settings does: each value through
  `core.checkSetting`; a key whose value is as the form opened with it is never saved, even where the setting moved
  since (a tab opened before a change in /settings or another tab never puts an old value back, and the daily question
  turned off elsewhere stays off when an old tab changes only the hour); "Nothing changed." when no key differs from
  `was`. Of the rest, a value that differs from what is stored now is saved: a channel first through
  `core.checkSettingIn` (it must be this server's, one the bot can see, of the setting's kinds, as /settings' pickers
  only offer those; every check comes before the first write, so a refused form saves nothing), then
  `core.setSetting`, then the module's own `settingsChanged` (one function for both). The page's channel pickers check
  their ids too, but only where this bot's page offers the method: a bot can have the method without the page (an
  update never adds one), so the method checks every call itself. Keep each picker Field's `channelTypes` the
  setting's kinds or fewer (`trivia_dailyChannel`: text and announcement). A change of where daily questions come
  from, or of the topic, writes a batch on the topic now and counts it as one of the day's AI rounds; with none left
  it saves and writes nothing now (the topic's questions come after the next question of the day posts), so saving the
  topic again and again can't spend the bot's AI.
- `trivia_question` (Manage Server): `what` (add, edit, remove, import, keep, drop) with `question answer trivia_wrong
  trivia_also category`, `question_id`, `key` or `text` (the paste, 4,000 characters on the page). The card's Add
  (`addQuestion`), Import (`importQuestions`, the file's plan), Remove (`forgetOwn`), Keep and Remove on a benched or
  reported question (`keepReported`, `removeReported`). Edit is new: it saves the question under a new number and
  forgets the old one, so old reports never stick to new words ("Saved. Its reports start again."). Each checks at the press that
  the question or report is still this server's.
- `trivia_points` (Manage Server): `member` (a row) or `trivia_member` (the picker), `what` (the picker window's
  give, take, reset) or `action` (the player window's Give, Take and Reset buttons, the same three; never both),
  `amount` (1 to 100,000), or `everyone: true`. `/trivia points` (`changePoints`, `resetMember`) and the Reset everyone
  card (`resetEveryone`). Refuses bots and someone neither in the server nor on its board.
- `trivia_notify` (`needs: []`): `on`. For the person pressing only (`setNotify`, beside the 🔔 button's
  `toggleNotify`): the state they want, so the switch's last press wins; refused past `NOTIFY_MAX`. No Discord call.

DMs: trivia sends none, and kicks or bans nobody. The question of the day's mentions are pings in its channel post.

Safe to change: the page's layout and fixed words (keep each true for every case it shows on), the tabs and their
order, page sizes (`most` in `pageOf`: each list stays under 64,000 characters), the words in `PAGE`.

Not safe to change, as bots keep old copies of the page: a released handler's name, args and fields (add-only:
`released-ui.json` and `tests/templates-pages-copy.test.ts` guard it); `needs` (only grows); the member reads' rules
above (own rows only, no question an answer could still be asked for, the channel check on Rounds); `guild_id = ?` on
every read; `pageOf` as the one place page and limit are read; data stays read-only. Refusals use `PAGE`'s words,
never a card's text, which holds mentions and slash commands.

## Where to change what

- **Points, timings, caps, prompts**: `config.ts` (POINTS, SPEED_SHARE, STREAK_*, DAILY_POINTS, LOBBY_MS, GAP_MS,
  CLOSE_EARLY, QUIET_STOP, MAX_ROUNDS, AI_* caps, WRITER_PROMPT, CHECKS, JUDGE and its thresholds).
- **Every word**: `copy.ts` (a translation is that one file; set `language` in `settings.ts` too, and `dailySource`
  "topic", since the bank is English). Cards' layout: `cards.ts` (rounds), `boards.ts`, `daily.ts`, `staff.ts`.
- **Longer rounds, more time, harder**: the `questions` (its `max` is the most a round may have, in `play` and in the
  command's words), `questionTime` and `difficulty` defaults in `settings.ts`.
- **Trivia about our game or server**: staff add questions with `/trivia questions`. For AI on a fixed topic, set the
  `dailySource` and `dailyTopic` defaults in `settings.ts`, and give `play` a default topic in `index.ts`
  (`options.topic ?? "Minecraft"`).
- **A question every day at 8pm New York time**: `dailyHour: "20"` in `settings.ts`, and core's time zone default.
- **Coins for winning**: economy's `trivia:points` listener (its rate and "two or more players" rule are economy's).
- **A role for the winner**: weekly, `TRIVIA_CHAMPION = true` in `config.ts` (servers are then asked for Manage
  Roles). Each round's winner: at the end of `endRound` in `rounds.ts` (`results[0]`).
- **Only staff start rounds**: `requires: ["manageMessages"]` on `play` in `index.ts`, and in the `again` branch of
  `interaction` (index.ts) check `core.isStaff` first.
- **Who may stop a round**: `canStop` in `rounds.ts` (the starter, staff roles, the owner).
- **A round by itself every few hours**: a timer kind `auto` in `index.ts`'s `timer` that calls `startRound` with
  `post: true` (a timer has no event to answer, so the lobby is posted in the channel) and sets itself again, with
  `autoChannel` (channel) and `autoEvery` (duration) settings in `settings.ts`. For example
  `startRound(ctx, core, { guild: timer.guild, channel: timer.key, user: { id: "", name: "Trivia" }, at: Date.now(), post: true }, {})`.
- **A leaderboard that stays in a channel**: after `endRound`, edit one stored message with `boardCard` (`boards.ts`).
- **Categories, the bank's questions**: `bank.ts`. It is data: search it (by id like `sci07`, or words), never read it
  whole. One question a line, `id|category|difficulty|kind|question|answer|wrong;…|other answers;…|why`. A wrong
  question is removed (and a new id added), never edited in place. `CATEGORIES` and the topic words that pick a
  category (`SYNONYMS`) are at its top.
- **Trivia in voice**: the voice template, through `trivia:guess` and `core.module("trivia")` (below).

## For other modules

- Bus out: `trivia:points` `{ guild, user, name, points, reason: "round" | "daily", players, rank }` (staff changes emit
  nothing). Bus in: `trivia:guess` (voice: something said while a typed round runs in its channel) → `true` if counted.
- `core.module("trivia")`: `currentQuestion(guild, channel)` and `roundScores(guild, channel)` for voice's tools.

## Tables (`store.ts`, append-only migrations)

`trivia_questions` (own questions; `guild_id ''` is the AI cache in this server's database, 3,000 at most; legacy bots share that cache), `trivia_ids` (the last id given,
so a removed question's id never comes back), `trivia_seen` (no repeats
until a pool runs out), `trivia_benched`, `trivia_reports`, `trivia_rounds` (one row a channel), `trivia_round_questions`,
`trivia_answers`, `trivia_guesses` (people's messages: deleted at the reveal), `trivia_scores`, `trivia_periods`
(`w2026-44`, `m2026-10`), `trivia_daily`, `trivia_daily_answers`, `trivia_usage`, `trivia_weeks`.

## Costs

A message in a channel with no typed question open costs one query here, and no Discord call. A typed guess adds a
read and an insert. AI: a topic round is about $0.002 (two batches of 7 and their checks); a judged guess about
$0.00001. Caps per server a day: 20 AI rounds, 2,000 AI checks. A new topic's check (one `ctx.decide`) is one of the
day's AI rounds, taken before it is asked, so a refused topic counts as a played one does; a check that couldn't run
gives it back. While the bot is out of AI, AI rounds are off (each new round checks again), typed answers are judged
by code alone, and nothing fails.

Permissions: `history` (the check that the bot is added to a channel). `trivia play` makes every check that asks
nobody first (a round on here, three in the server, AI rounds left, questions to play), then reads one message of the
channel, then checks a new AI topic. A channel Discord won't let the bot read is marked in kv
(`trivia:unseen:<guild>:<channel>`, the time): for 10 minutes (`UNSEEN_MS` in `rounds.ts`) `trivia play` there says
"I can't see this channel" without asking Discord again. The champion role adds `roles`.
