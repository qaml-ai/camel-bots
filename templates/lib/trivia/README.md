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
- Typed questions: code judges first (`judge.ts`: case, accents, small typos, other right answers), then one
  `ctx.decide` call for what's left (`settle` in `rounds.ts`). The earliest right guess wins. A hint shows at half time.
- The reveal edits the card, gives points (`pointsFor` in `rounds.ts`), and asks the next question 5 s later. Three
  questions in a row with no answers end the round. The end card has Play again, the leaderboard and Report.
- At a round's end, `trivia:points` goes out on the bus for each scorer (economy turns points into coins).
- Every step is a core timer keyed by the channel (`ask`, `close`, `hint`, `settle`, `gen`), safe to run twice. A round
  the bot left stuck (a minute past its next step) is ended by the next play there or the hourly sweep.

## Commands (group `trivia`; a bot of trivia alone has them without the group: `/play`)

- `play [category] [topic] [questions] [mode]`, `stop` (the starter, the staff roles, or the owner), `scores`.
- `questions` (Manage Server, private): add, import a file, remove, and look at benched questions.
- `points action [member] [amount]` (Manage Server, private): give, take, reset one member, or everyone after a confirm.

## Settings (/settings, Trivia page)

How people answer, Questions a round, Time to answer, Difficulty, Trivia channels, Language for AI questions, AI rounds
a day, Daily question channel and time, Daily questions from, Daily topic, Weekly results, and Weekly champion role
(only with `TRIVIA_CHAMPION`). The time zone is core's (General page).

## Where to change what

- **Points, timings, caps, prompts**: `config.ts` (POINTS, SPEED_SHARE, STREAK_*, DAILY_POINTS, LOBBY_MS, GAP_MS,
  CLOSE_EARLY, QUIET_STOP, MAX_ROUNDS, AI_* caps, WRITER_PROMPT, CHECKS, JUDGE and its thresholds).
- **Every word**: `copy.ts` (a translation is that one file; set `language` in `settings.ts` too, and `dailySource`
  "topic", since the bank is English). Cards' layout: `cards.ts` (rounds), `boards.ts`, `daily.ts`, `staff.ts`.
- **Longer rounds, more time, harder**: the `questions`, `questionTime` and `difficulty` defaults in `settings.ts`.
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
- **A round by itself every few hours**: a timer kind `auto` in `index.ts`'s `timer` that calls `startRound` and sets
  itself again, with `autoChannel` (channel) and `autoEvery` (duration) settings in `settings.ts`.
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

`trivia_questions` (own questions; `guild_id ''` is the bot-wide AI cache, 3,000 at most), `trivia_seen` (no repeats
until a pool runs out), `trivia_benched`, `trivia_reports`, `trivia_rounds` (one row a channel), `trivia_round_questions`,
`trivia_answers`, `trivia_guesses` (people's messages: deleted at the reveal), `trivia_scores`, `trivia_periods`
(`w2026-44`, `m2026-10`), `trivia_daily`, `trivia_daily_answers`, `trivia_usage`, `trivia_weeks`.

## Costs

A message in a channel with no typed question open costs one query here, and no Discord call. A typed guess adds a
read and an insert. AI: a topic round is about $0.002 (two batches of 7 and their checks); a judged guess about
$0.00001. Caps per server a day: 20 AI rounds, 2,000 AI checks. When the AI budget runs out, AI rounds play the bank,
typed answers are judged by code alone, and nothing fails.

Permissions: `history` (the check that the bot is added to a channel). The champion role adds `roles`.
