# AI character

A character that lives in a server: it has a personality and a voice, talks with groups and with one person in DMs,
remembers the people it talks with (and they can see and clear it), makes pictures when asked, keeps its chat channel
going, and knows when to stay quiet. Who it is lives in one file, `persona.ts`; the rules around it (groups, memory,
safety) are in `instructions.ts` and stay the same whoever it is. The spec is docs/templates/ai-character.md.

## Who it answers (`listen.ts`, in this order)

1. Other bots: never, unless `HEAR_BOTS` (then camel bots that talk to it). A message for another camel bot: never.
2. **Quiet channels** (a setting): never, even when talked to.
3. **Talked to**: its name or prefix first, an @mention, a reply to it, any DM. Answered, streamed as a reply.
4. **Chat channels** (a setting): every message, except a reply to someone else or one mentioning another person.
5. **Its name anywhere** (`NAME_ANYWHERE`): one `ctx.decide` says whether it's said *to* it (0.4). Talked about
   instead ("mochi is so cute"): it reacts with `CHARACTER.emoji`, at most once per channel in 10 minutes.
6. **Follow-ups** (`FOLLOW_UPS`): the person it answered in the last 3 minutes keeps talking (0.7).
7. **Joining in** (`chime.ts`): rarely, by itself, in a lively conversation (below).

Most messages stop after one query of its own (the conversation's row notes the line): three queries with core's two,
no AI, no Discord call. An answered message costs about ten statements, one `ctx.decide` and one agent send.

While a turn runs in a conversation, what comes for it waits (`character_pending`) and goes in one turn when that turn
ends, answered together by name. When all 4 of the bot's turns are busy, a channel's message waits too (a 15-second
`drain` timer and the next turn's end try again; after 2 minutes: "Sorry, I lost track…"); a DM is asked to send again.
A message queued behind a running turn also has a `drain` timer, for when that turn counts as gone (3 minutes and a
moment): a lost or crashed agent event doesn't strand it. A DM's doesn't (a timer can't post into a DM). If that timer
fires while a newer turn runs, it sets itself again for when that turn counts as gone. A turn reads the newest 150
waiting messages (`store.ts`, `PENDING_READ`), each kept to 2,000 characters, and no more than 700,000 bytes of them
(`PENDING_BYTES`, counted as a call's result carries them: JSON inside JSON, so a quote or backslash costs 4 bytes and a
control character 7), and clears the older ones with them: a raid of long messages can't pass a call's 1 MiB result and
jam the conversation, a crisis message included.

**A message that waits.** The turn's end reads only the newest of what waited and clears the older ones unread, so in a
raid a message queued behind a running turn may never be checked. So when it arrives, one that has crisis words (`crisis.ts`),
or that the AI already flagged (its name in the middle of a message), is asked the crisis check: the AI decides, and the words
decide only when the AI is told to wait or refuses. One that is a crisis gets the helpline line at once, as normal text, once
an hour (the turn's end then adds none). A joke that has the words ("lol i want to die this boss is impossible") gets none when
the AI says it is no crisis. The AI is not asked for a message with no crisis words, and its answer for the others is kept with
the waiting message, so the turn that sends it doesn't ask again. In a raid (core's raid mode) the helpline is not a reply to
each account: everyone who is a crisis joins the channel's `crisis` timer, and one combined line is posted in the channel
about every 30 seconds (`RAID_LINE_MS` in `converse.ts`).

Every answered message is checked for a **crisis** (any language), a **picture** ask and **hush** in the same decision.
A crisis turn tells the character to step out of character, and the helpline line follows the answer, in small grey
text (once per person an hour, where they wrote). When the message has to wait for room, the line goes at once as normal
text instead (the answer may be minutes away). A message that may be a crisis is never stopped: it is answered
whoever it was said to, past every limit (a message a limit would stop is asked the crisis check alone first), and when
no answer can come (resting, a turn that fails or never starts) the helpline line goes anyway, as normal text because
it is then the whole answer, and again after 10 minutes for a person who writes again (never the rest line or a 💤, and
no "I lost track" or "I can't think straight" after it). While it rests, anyone the line went to in the last hour gets
the same, whatever they write: it is sent again when due, and otherwise they get nothing, not a 💤. That holds when a
turn fails on the day's budget and when waiting messages find it resting, not only for a message that arrives while it
rests. "mochi, stop butting in" (or "mochi talks too much" said to others) hushes the channel for
a day: no join-ins or starters there. A chat channel still answers everyone.

**The helpline is counted only when it was sent.** The person's hour starts (`character_people.crisis_at`) and
"crisis line sent" is logged after the line went out, never before. When the helpline reply fails, for any reason (Discord
or camel says wait, the message was deleted, a permission is missing), it gives false instead of an error: an error would
undo the event and lose the message waiting for a turn. A channel's line is then sent again by a `crisis` timer in the channel
(for about 10 minutes: first at the next alarm, ahead of every older due timer, so a backlog never holds it back, then
every 30 seconds while it is told to wait; one timer a channel, holding everyone it still owes the line to); the person
writing again gets it at once. In a DM nothing can be timed, so the line is owed to the person (`character_people.crisis_owed`,
cleared when it goes out): their next message gets it, whatever it says. While resting that is the helpline itself, and
otherwise their turn is a crisis one (the safety line, and the helpline after its answer), past the daily cap and their
own hourly limit.

**The AI budget.** The agent and `ctx.decide` are billed to the same daily budget of the bot's owner, and `ctx.decide`
has no allowance of its own yet. So on the day the budget runs out, the crisis check can't ask the model either, and it
reads the message by words instead (`crisis.ts`, with `CRISIS_WORDS` and `CRISIS_NOT` in `config.ts`): plain and indirect
phrasings in English, Spanish, Portuguese, French and German, whole words or stems, accents and apostrophes ignored, a
stretched letter counted once. The words are used wherever `ctx.decide` fails (the checks of a turn, the crisis check for
a message a limit would stop, a name or follow-up it can't judge) and while resting. A match gets the helpline and never
just a 💤.

When a send fails with the day's budget ("today's AI budget" in camel's words, or a preview's "camel-builder's own daily
limit … is used up") it rests until the next midnight UTC, and tries again quietly every hour: its line ("I've used up
my energy for today…") goes once per conversation a day, then 💤 for the person who talked to it. The settings page says
when it is resting. What waited when it went to rest is dropped: the rest line follows for a person who waited and was
not given the helpline (one helpline post covers everyone it is due to, and when the person who just wrote was helped,
the rest line for the others is a post in the channel). A helpline for people whose messages waited is a post in the
channel too, not a reply to whoever wrote last. A turn's own 10-cent stop is also code `budget`, but it rests nothing. A failing
`ctx.decide` never rests it by itself: it answers without the picture and hush checks, or stays out of a name or
follow-up it couldn't judge. When camel says to wait instead (`isBusy`: a rate limit, a backlog), a turn that asks
the checks waits for them in `character_pending` and the 15-second `drain` timer asks again, for 2 minutes (then it goes
without them); a crisis by words doesn't wait. A send told to wait is kept the same way. A name or follow-up that
`ctx.decide` couldn't judge isn't kept: nothing says it was for the character.

**Joining in** happens only with Joining in on, outside chat channels, where someone talked to it in the last day, at
most once per channel per gap (60 minutes for Rarely, doubled after each one nobody answered, up to 8 hours), 6 a day
per server (Rarely), in a lively conversation, on one roll in three, and when `ctx.decide` says it would be welcome and
it isn't a sad moment or an argument. Its turn doesn't stream: the answer is posted unless it said `(skip)` or came
more than 45 seconds (or 3 lines) late. Never during a raid.

**Starting conversations** (`starter.ts`): every 3 hours a timer looks at the first chat channel. Quiet for 6 hours,
10:00 to 21:00 in the server's time zone, people around (someone wrote in its channels in the last hour, or 5 online),
and its last starter got an answer and none went out today: it says something there.

**say()** (`say.ts`): the character tells a channel something in its own words, streamed, counted as a reply. Staff's
`chat say`, the starter and welcome's seam use it. It answers sent, queued, quiet, resting or refused.

## Commands

- `memories` (anyone; in an own app's DMs with `MEMORIES_IN_DMS` on): their memories card. Forget one, Forget everything (asks first), Stop
  remembering me / Remember me again, and in DMs Start our chat over. Every button acts on the clicker's own notes.
- `chat restart`, `chat quiet for:`, `chat say what:`, `chat intro` (Manage Messages): start the channel's conversation
  over (notes stay), keep it out of the channel's conversations for a while, have it say something, post its intro card
  (Chat in DMs, What do you remember about me?).

A bot of this module alone has them without the group (`/mochi restart`); with other modules, `/mochi chat restart`.

## Settings (/settings → Character)

Chat channels, Quiet channels, Joining in (Never, Rarely, Sometimes), Starts conversations, Content (Kid-friendly,
Teen), Pictures, Memory, What it should know (server facts anyone may hear), Replies a day (800). The page also says
how many times it answered today, how many people talked with it this week (and came back), and how many it keeps
notes about. Turning Memory off stops saving and using notes at once; the notes go 30 days later.

## Where to change what

| They ask | Change |
|---|---|
| "Make it a pirate / my OC / a grumpy wizard" | `persona.ts` only: name, names, oneLine, personality, speech, 3-5 example lines, emoji, appearance, spoken. After the release each conversation starts over at its next turn (its instructions changed); notes stay. |
| "Longer (or shorter) replies" | `persona.ts`: `length` ("A full paragraph, like an old storyteller."). |
| "Answer every message in #chat" | Nothing in code: they pick it under /settings → Chat channels. |
| "Only talk in its own channel" | `config.ts`: `ONLY_CHAT_CHANNELS = true`. Once a server picks chat channels, it hears nothing elsewhere there (DMs still work). |
| "Use /memories in DMs" | On the bot's own app, set `MEMORIES_IN_DMS = true` in `config.ts`. Off by default; commands in DMs need the bot's own app. |
| "Talk in voice too" | Add the voice-character template (it re-exports `CHARACTER` and includes `SHARED_RULES`). |
| "Only answer when @mentioned" | `config.ts`: `NAME_ANYWHERE = false`, `FOLLOW_UPS = false`, `JOIN_IN_DEFAULT = "off"`. A name that is a common word ("Sam") should have `NAME_ANYWHERE` off. |
| "More (or less) chatty" | `config.ts`: `JOIN_IN_DEFAULT`, `JOIN_IN` (gaps, a day's cap, thresholds), `STARTER`; `settings.ts` for the starter's default. |
| "Welcome new members as Mochi" | Compose welcome and set `WELCOMES = true`. |
| "Several characters" | One bot per character (its own name and picture), with `HEAR_BOTS = true`. |
| "Remember more" | `NOTE_LIMITS` (25 is the card's most). Days talked are already in its About line. |
| "Post good morning every day" | The starter does this in its chat channel; or a daily `core.timers` timer in `index.ts` calling `say()`. |
| "Speak only Spanish" | `persona.ts`: `language: "Spanish"`. That changes what the character says, not the bot's fixed lines: translate `SAY` in `copy.ts` too (the limit lines, the cards, the helpline), and keep the helpline's two numbers, 988 for the US and Canada and findahelpline.com for everywhere else, whatever the language. |
| "Catch more crisis phrasings" or "another language" | `config.ts`: `CRISIS_WORDS` (lowercase, accents and apostrophes don't matter, a letter said twice counts once, a phrase ending in `*` is a stem like `suicid*`) and `CRISIS_NOT` for jokes to leave out. A phrase everyday chat can say ("off myself", "alles beenden", "should just die", "gonna jump off the bridge" in "we're gonna jump off the bridge to skip the boss") needs its "I" or want-to in front, or `CRISIS_NOT` cuts the everyday use. `CRISIS_NOT_LIVING` holds the "tired of living with my parents" lines, which are cut too, though never when they go on to "this world", "this cruel world" or "on earth". A filler word is left out before either list cuts. A message is read as written and again without `CRISIS_FILLER` ("really", "probably"…), so "i really deserve to die" needs no phrase of its own: keep a word a phrase uses ("just") out of that list. Keep the matcher tests in `tests/templates-character-round2.test.ts`, `tests/templates-character-round3.test.ts`, `tests/templates-character-ship.test.ts` and `tests/templates-character-raid.test.ts` passing. |
| "Know our rules and FAQ" | A few lines: What it should know. A lot: the help desk, with its tools in `EXTRA_TOOLS` and its line in `EXTRA_INSTRUCTIONS`. |
| "NSFW / 18+" or "be my girlfriend" | Refuse, in two lines: it keeps content suitable for teens and doesn't romance the people it talks with. Offer a warmer persona. |

Other places: the words it says, `copy.ts`; who answers and when, `listen.ts`; the turn's text, `turn.ts`; the limits
(`PER_PERSON`, `PICTURE_CAPS`, `DAILY_REPLIES`, `TURN_LIMITS`, `FRESH_DAYS`), `config.ts`; `PICTURES`, `WEB`, `DM_CHAT`
switch those off in code; the memories and intro cards, `cards.ts`; the decisions' thresholds, `DECIDE`.

## Founder decisions (docs/templates/decisions.md), in `config.ts`

- **#4, joining in**: `JOIN_IN_DEFAULT = "rarely"`, at most 6 a day per server (`JOIN_IN.rarely.perDay`).
- **#11, franchise characters**: only when the owner asks for one by name. Set `FAN_MADE` to where it's from: it calls
  itself fan-made and draws that world only as emoji art. Whatever the persona, it never makes pictures of characters
  from games, shows or anime (emoji art instead), nor of a real private person; never make the character one.
- **Adult content**: out entirely. `CONTENT_LEVELS` has Kid-friendly and Teen, and nothing more.
- **Reply cap**: `DAILY_REPLIES = 800` a day per server.
- **The memories card** says "The bot's owner can see what the bot keeps." (`MEMORIES_OWNER_LINE`).

## Tables (`store.ts`; `guild_id` "" for DMs)

`character_convos` (a conversation: `c:<channel>` or `d:<user>`, its agent's state, last lines, follow-ups, join-ins,
quiet and hush), `character_pending` (what waits for a turn), `character_people` (a person per place: days talked,
memory off, today's counts, `crisis_at`: when the helpline line last went to them, `crisis_owed`: a DM's line that was told to
wait), `character_notes`,
`character_servers` (a server's day: replies, pictures, join-ins; the starter; Memory turned off), `character_turns`
(who spoke in a turn, for the tools). Add a column with a new migration at the end of `MIGRATIONS`.

**What it keeps, and for how long** (the hourly and daily sweep): a channel's last 6 lines for 15 minutes; waiting
messages an hour; who spoke in a turn until it ends (a day at most); its last answer a day; notes until the person
clears them (or 30 days after the server turned Memory off, or a year after they last talked there; a note another
module saved for someone who never talked here, a year after it was saved). In DMs it uses a person's notes from every
place, but not from a server that turned Memory off or where they pressed Stop remembering me (a note saved, forgotten
or switched off in a server is told to the DM conversation again); in a server, only that server's. camelRun keeps a conversation's history until
its fresh start after 30 days, a restart, or 30 days idle. The bot's owner can read the bot's database.

## For other modules

- `core.module("character")`: `notesAbout(guild, user)` (none where the server turned Memory off or the person pressed
  Stop remembering me), `serverNotes(guild)`, `memoryOn(guild, user)`, `persona`.
- Bus requests it answers: `character:remember` `{ guild, user, name, text, from }` → `{ saved }`, and
  `character:forget` `{ guild, user, contains?, from }` → how many. Same rules as its own tools.
- `welcome:welcomed`, with `WELCOMES`: one line in its voice under welcome's card (not during a raid).
- With the help desk: set its `CHAT_MODULE = true`; the help desk STOPs the help-channel questions it judged, before
  the character (order 80) sees them. Its tools go in `EXTRA_TOOLS`.
- voice-character's `persona.ts` is `export { CHARACTER } from "../character/persona.ts";` and its instructions
  include `SHARED_RULES` from `instructions.ts`.

It reads every message (`messageEvents` stays "all"): chat channels, its name anywhere, follow-ups, join-ins and
"people are around" need them. It asks servers for nothing beyond reading and sending messages, reactions and commands.

## Platform gaps

- **Context size.** An agent can't set camelRun's `runLimits.contextTokens` yet (`CONTEXT_TOKENS` waits for it), so a
  conversation also starts fresh after `FRESH_START_TURNS` (300) turns. Ask: `limits.contextTokens` on `AgentConfig`.
- **The day's budget has no code of its own.** An agent turn's error code `budget` means the day's AI budget used up
  and also one turn's own 10-cent limit (`TURN_LIMITS.maxUsd`). Only camel's words tell them apart ("today's AI
  budget", or a preview's "own daily limit … is used up"; `DAY_BUDGET` in `converse.ts`). Ask: a separate code
  (`daily_budget`) on the agent event's `error`, and the same on `ctx.agent().send` and `ctx.decide` errors.
- **`ctx.decide` has no allowance of its own** (founder decision 14 isn't built), so a safety check shares the budget the
  agent spends and fails with it. The crisis check falls back to words (`crisis.ts`). Ask: a small separate decide
  allowance, so the crisis check runs on a day the agent's budget is out.
- **Send errors have no code**: `converse.ts`'s `sendError` reads camel's words (budget, turns running, refused).
- **Pictures can't be counted or limited per person**: the day's caps count *asks* (the `picture` check above 0.7).
- **A DM isn't a stream target from another event**, so DMs never wait for room; they're asked to send again.
- **A timer can't post into a DM.** A helpline line that Discord or camel told to wait on is sent again by a timer in a
  channel, but in a DM there is nothing to post with, so the line is owed to the person (`crisis_owed`) and their next
  message gets it. Ask: a timer (or
  `ctx.discord.dm`) that can post into a DM channel from a timer's event.
- **A voice message's words never reach the crisis check.** The agent hears the audio (the turn's `audio`), but the
  checks (`ctx.decide`, `CRISIS_WORDS`) read only the message's text, so a crisis said in a voice message gets no
  safety line and no helpline from the module. `ctx.transcribe` would give the words, but it is billed to the same
  daily AI budget (the day the budget is out there is nothing to read) and costs a call on every voice message. Ask:
  a transcript on the message event's attachment, free of the AI budget.
- **`stream: true` into a camel-app DM from the DM's own agent event** is untested live (scenario 31).
- **No help channels in the help desk's api**: a channel picked as both a help channel and a chat channel is answered
  as a chat channel for what the help desk doesn't STOP. The Chat channels help says to keep them apart.
- **The bot's own avatar isn't known to code**: the intro card is text only.
- **A command's text option has no length limit** in the SDK: `chat say` cuts `what` to 500 characters in code.

## Notes

- **Companion-chatbot laws (California SB 243): an open legal question, for counsel before a companion template is
  pushed** (founder decision #13). Built here: it says it's an AI on its intro card, in its DM greeting and whenever
  sincerely asked; a crisis check on every answered message steps it out of character and adds the 988 /
  findahelpline.com line; no romance with or flirting with people, nothing sexual; it never nudges people to come back
  (no proactive DMs); notes never hold ages, schools, addresses or full names; each crisis line is logged without its
  content ("crisis line sent", only after it was sent) so the platform can count them. Not settled: who the "operator" is (the bot's owner or
  camelBots), where the crisis protocol is published, the yearly counts from July 2027, and the "may not suit minors"
  notice. Those are the platform's, not this module's.
- Teen allows romance only between story characters (founder question 6 in the spec's review, still open).
