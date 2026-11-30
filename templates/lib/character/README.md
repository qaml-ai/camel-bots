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
jam the conversation.

Every answered message is checked for a **picture** ask and **hush** in the same decision. Someone who seems to be in
danger is the model's job: `instructions.ts` tells it to step out of character, be kind and short, and encourage them to
talk to someone they trust and to reach a crisis line. "mochi, stop butting in" (or "mochi talks too much" said to
others) hushes the channel for a day: no join-ins or starters there. A chat channel still answers everyone.

**The AI budget.** `ctx.decide` uses its own small daily allowance first ($0.25 per bot by default), then the bot's
normal AI budget. If neither can pay, the checks answer "no": no picture and no hush line, and a name or follow-up it
can't judge is left alone.

When a send fails with `error.limit === "day"` (or, on older platforms, "today's AI budget" in camel's words, or a
preview's "camel-builder's own daily limit … is used up") it rests and tries again every hour. Its rest line gives
camel's words. When camel gives a time, the persona's `restText` appears above them with `{time}` filled in. The line
goes once per conversation a day, then 💤 for the person who talked to it. The settings page says when it is resting.
What waited when it went to rest is dropped, and the rest line follows for a person who waited. A turn's own 10-cent
stop is also code `budget`, but it rests nothing. A failing
`ctx.decide` never rests it by itself: it answers without the picture and hush checks, or stays out of a name or
follow-up it couldn't judge. When camel says to wait instead (`isBusy`: a rate limit, a backlog), a turn that asks
the checks waits for them in `character_pending` and the 15-second `drain` timer asks again, for 2 minutes (then it goes
without them). A send told to wait is kept the same way. A name or follow-up that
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
notes about. Turning Memory off stops saving and using notes at once; the notes go 30 days later. The dashboard
(below) changes the same settings with the same checks.

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `copy.ts`)

`page.tsx` is a bot's `ui/character.tsx`. Server managers open it (`access="guildAdmin"`, and every handler needs
`manageServer`, asked of Discord fresh on each press). From the top: the character (its name, its one line, and Ready,
Out of AI or Out of replies here today, with Back only when the time is known), four tiles
(Replies today out of Replies a day, marked Paused while the bot is out of AI; Talked with it this week, People
it remembers, Notes kept), three tabs, and a fold, Changes made on this page.

- **About**: who it is, read from `persona.ts` (personality, how it talks, likes, dislikes, what it's told about its
  past) and whether people can chat with it in DMs (`DM_CHAT`, one switch for the whole bot). Nothing here is changed
  on the page: "This is the same in every server. The bot's owner changes it by asking camel-builder."
- **In this server**: Memory, Pictures and Starts conversations switches (with a warning while Starts conversations
  is on and no chat channel is picked: the starter needs one); chat channels and quiet channels, each with its own
  Save; Joining in, Content and Replies a day; What it should know. Each saves through `character_set`, which does
  what /settings does. The Chat channels picker takes the setting's own kinds, threads included, and Quiet channels
  every kind its setting takes (any kind: forums, media channels and categories too) plus threads, so a thread, forum
  or category already in either saves with the page. A new thread is added in Discord, with the bot's settings
  command: checking one picked on the page needs a channel read the character's permissions don't cover (neither
  `channels` nor `manageChannels`).
- **Memory**: who it keeps notes about here, 25 a page, newest talk first, with how many notes, days talked and last
  talked; the "Memory off for them" filter lists those who turned it off themselves. No search box: an owner knows
  names, not IDs, and a page can't search the server's members by name (no SDK call; `listMembers` needs the Server
  Members flag). Never a search by what notes say. Instead, **Forget someone's notes** opens a window with Discord's
  member picker (the platform's own member search). A row opens the member's window: their dates, how many notes, and
  Forget their notes. Forget everything in this server is at the bottom. The forget windows say what goes and what
  happens next (it starts new notes when people talk to it, unless memory is off).

Who sees what: managers see who it remembers and how many notes, **never what a note says**, and can clear them. The
memories card tells members so ("Only you can see what this list says. This server's staff can see how many notes I
keep about you and can clear them."); the owner can still read the database. Nothing on the page reaches a DM
note or another server's notes: under per-server storage the page's database is this server's alone, and on one
database every query has `guild_id = ?` with the page's server, which is never "" (DMs).

Data (read-only, `guild_id = ?` first; a field that doesn't apply is left out, never null):

- `character_overview`: no args. The head (`name one_line state? state_tone? state_line? back_at?`), the tiles
  (`replies_today replies_cap replies_tone? people_week people_kept notes_kept`), About (`personality speech likes? dislikes?
  backstory? dm_chat dm_line`), every setting's value (`memory pictures starter chat_channels quiet_channels join_in
  content daily_replies server_notes`, `pictures_shown`, `join_choices content_choices`), `starter_line?` (Starts
  conversations on with no chat channel), `memory_line?` (while Memory is off), `memories_line`, `forget_line?`
  (Forget everything's count) and `changes` (rows `id at by what member?`).
  Its `empty` is the persona and the default settings with zeros: what a server where nobody talked to it yet has.
- `character_people`: `show` (notes, off), `page`, `limit` (50 at most). `rows` (`id member notes days? last_at?
  memory? memory_tone?`, the last two only for "Off for them") and `total`. One query with a grouped note count;
  for someone remembered through voice only (no row of theirs), `last_at` is their newest note's time and `days` the
  days their notes were saved on.
- `character_person`: `member`. `notes memory_off first_at? last_at? days? off_line? none_line? forget_line?`. An ID
  from another server, or nobody's, answers as someone with nothing here.

Methods (both `needs: ["manageServer"]`):

- `character_set`: any of the settings, by their keys (the channel pickers as `character_chatChannels` and
  `character_quietChannels`, since a picker's name is held to one type across a bot's pages). Each is checked as
  /settings checks it (`core.checkSetting`; Chat and Quiet channels with `core.checkSettingIn`, so a new id must be one
  of this server's channels the bot can see, at one read, and an id the setting already holds costs none, a thread
  included; the handler can't count on the page's picker check, since a bot can have these handlers without
  `ui/character.tsx`) and stored with `core.setSetting`; a refusal is core's own sentence
  ("Replies a day takes …"), except well-formed channels that aren't this server's listed ones (from the page, a newly
  picked thread), which get "Pick channels from this server's list." and where new threads are added. An emptied What it should know arrives as "" (the Form's `args`; the web leaves an empty
  text field out). Then `settingsChanged` in `settings.ts` runs for the keys that changed, the same function /settings
  calls (Memory off notes the day for the sweep and tells DMs again; chat channels or Starts conversations arm the
  starter). As from /settings, a failure there is logged and the save stays. Pictures is refused while `PICTURES` is
  off.
- `character_forget`: `scope` person or server.
  - Person, from a row's window: `member` and `count`, what the window showed. From Forget someone's notes:
    `character_member`, the picked member, with no count (a picker's field name starts with the module's id). Either
    way `forgetNotes(ctx, <this server>, member)`, what the memories card's Forget everything does in a server, and "It
    keeps no notes about them here." when there are none.
  - Server: `count`, then `forgetServer` in `memory.ts`.
  - With a count that differs at the press: the row's window, "Something changed since you opened this. Open it
    again."; Forget everything, today's numbers and "Press Forget everything again to forget them all." Never DM
    notes, other servers' notes or anyone's own Stop remembering me.

Replies a day counts replies sent: a message past it is given back (`giveReply` in listen.ts), as a person's own limit
is, so raising Replies a day lets it answer at once. In a server someone else added the bot to (a public link, or a
stranger's server on its own app: `ctx.othersServer`), it answers at most `OTHERS_DAILY_REPLIES` (800) a day whatever
the setting says (`dailyCap` in store.ts), and the page refuses a higher Replies a day there. A line from an event that
isn't the server's own (the starter's or welcome's timer on one database, where the event has no server) takes the
800 ceiling too, since it can't tell whose server it is (`ownEvent`). Past the cap a message that names it spends no
decide.

Changes made on this page are a list of the last 30 in the server's kv (`character:log:<server>`: when, who, what,
and the member for a forget). /settings' own changes aren't in it.

Safe to change: the page's layout and words (`PAGE`), the tiles, which settings show. Not safe: showing note text
(it breaks the memories card's promise; the founder decides that), a query without `guild_id = ?`, calling
`forgetNotes` with null or "" (that reaches every place, or DMs), a picker Field name without the `character_` start,
and a settings change that skips `settingsChanged`.

## Where to change what

| They ask | Change |
|---|---|
| "Make it a pirate / my OC / a grumpy wizard" | `persona.ts` only: name, names, oneLine, personality, speech, 3-5 example lines, emoji, appearance, spoken. After the release each conversation starts over at its next turn (its instructions changed); notes stay. |
| "Longer (or shorter) replies" | `persona.ts`: `length` ("A full paragraph, like an old storyteller."). |
| "Answer every message in #chat" | Nothing in code: they pick it under /settings → Chat channels. |
| "Only talk in its own channel" | `config.ts`: `ONLY_CHAT_CHANNELS = true`. Once a server picks chat channels, it hears nothing elsewhere there (DMs still work). |
| "Don't chat in DMs" / "Chat in DMs again" | `config.ts`: `DM_CHAT = false` (or `true`). Off, it answers no DM at all and the Chat in DMs button goes from its cards. It is one switch for the whole bot, so the dashboard shows it and says the owner changes it here. |
| "Use /memories in DMs" | On the bot's own app, set `MEMORIES_IN_DMS = true` in `config.ts`. Off by default; commands in DMs need the bot's own app. |
| "Talk in voice too" | Add the voice-character template (it re-exports `CHARACTER` and includes `SHARED_RULES`). |
| "Only answer when @mentioned" | `config.ts`: `NAME_ANYWHERE = false`, `FOLLOW_UPS = false`, `JOIN_IN_DEFAULT = "off"`. A name that is a common word ("Sam") should have `NAME_ANYWHERE` off. |
| "More (or less) chatty" | `config.ts`: `JOIN_IN_DEFAULT`, `JOIN_IN` (gaps, a day's cap, thresholds), `STARTER`; `settings.ts` for the starter's default. |
| "Welcome new members as Mochi" | Compose welcome and set `WELCOMES = true`. |
| "Several characters" | One bot per character (its own name and picture), with `HEAR_BOTS = true`. |
| "Remember more" | `NOTE_LIMITS` (25 is the card's most). Days talked are already in its About line. |
| "Post good morning every day" | The starter does this in its chat channel; or a daily `core.timers` timer in `index.ts` calling `say()`. |
| "Speak only Spanish" | `persona.ts`: `language: "Spanish"`. That changes what the character says, not the bot's fixed lines: translate `SAY` in `copy.ts` too (the limit lines, the cards). |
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
memory off, today's counts), `character_notes`,
`character_servers` (a server's day: replies, pictures, join-ins; the starter; Memory turned off), `character_turns`
(who spoke in a turn, for the tools). Add a column with a new migration at the end of `MIGRATIONS`.

**What it keeps, and for how long** (the hourly and daily sweep): a channel's last 6 lines for 15 minutes; waiting
messages an hour; who spoke in a turn until it ends (a day at most); its last answer a day; notes until the person
clears them (or 30 days after the server turned Memory off, or a year after they last talked there; a note another
module saved for someone who never talked here, a year after it was saved). New bots keep each server's notes separate from every other server and from DMs. DM conversations use only
notes saved in DMs; forgetting there does not remove server notes. Existing bots on one database keep their original
behavior: DMs can use notes from servers where memory is on, and a DM forget can remove them. camelRun keeps a conversation's history until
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

The agent keeps each model request within `CONTEXT_TOKENS` (30,000) tokens by summarizing older context. Conversations
still start fresh after `FRESH_DAYS` (30) days or `FRESH_START_TURNS` (300) turns; saved notes stay.

## Platform gaps

- **Other send errors have no code**: `converse.ts` reads camel's words for turns running or a refused send. The owner's
  AI limit has `error.limit: "day"`; an agent event's `error.limit: "turn"` never rests the bot. Words remain the fallback
  on older platforms.
- **Pictures can't be counted or limited per person**: the day's caps count *asks* (the `picture` check above 0.7).
- **A DM isn't a stream target from another event**, so DMs never wait for room; they're asked to send again.
- **Camel's app rules** (docs/operations/camel-app-rules.md): a DM the bot isn't allowed to send there (DMs paused,
  or an invite link) fails quietly: its own short lines in a DM are skipped and logged, and Chat in DMs answers "I
  can't send you a DM right now. Try again later." (or "I can't send you a DM from here." when a rule blocks it for
  good). With `DM_CHAT` off, an old Chat in DMs button answers "I don't chat in DMs."
- **`stream: true` into a camel-app DM from the DM's own agent event** is untested live (scenario 30).
- **No help channels in the help desk's api**: a channel picked as both a help channel and a chat channel is answered
  as a chat channel for what the help desk doesn't STOP. The Chat channels help says to keep them apart.
- **The bot's own avatar isn't known to code**: the intro card is text only.
- **A command's text option has no length limit** in the SDK: `chat say` cuts `what` to 500 characters in code.

## Notes

- **Companion-chatbot laws (California SB 243): an open legal question, for counsel before a companion template is
  pushed** (founder decision #13). Built here: it says it's an AI on its intro card, in its DM greeting and whenever
  sincerely asked; its instructions tell it to step out of character for someone in danger and point them to a crisis
  line; no romance with or flirting with people, nothing sexual; it never nudges people to come back
  (no proactive DMs); notes never hold ages, schools, addresses or full names. Not settled: who the "operator" is (the bot's owner or
  camelBots), where the safety protocol is published, the yearly counts from July 2027, and the "may not suit minors"
  notice. Those are the platform's, not this module's.
- Teen allows romance only between story characters (founder question 6 in the spec's review, still open).
