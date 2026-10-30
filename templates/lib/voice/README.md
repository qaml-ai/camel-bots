# Voice

A character people talk with in Discord voice calls. It joins a call by itself when someone comes in, talks back aloud
in its own voice and personality, looks things up, remembers what people ask it to, hosts word games with a
scoreboard, and puts anything better read than heard in the call's chat. camel's realtime voice does the talking: a
voice model hears the call and answers aloud as the bot's first agent (`voice`). This code never writes what it says.
It shapes who the character is, gives its agent tools, and does the text side. The spec is
`docs/templates/voice-character.md`; its default character is Mochi, a cheerful cat.

## How it works

- **Joining.** `autoJoin` brings it into the first call someone starts (`AUTO_JOIN` in `config.ts`). camel always
  posts that it's listening. On the call's first speech it posts one small how-to line (at most every 6 hours a
  server). `voice join` brings it in at any time and it says hello aloud (`GREET_ON_JOIN`). Joining and leaving over
  and over would spend the shared AI budget, so a person joins once in 30 seconds and a server is greeted once in 5
  minutes (`JOIN_COOLDOWN_MS`, `GREET_EVERY_MS` in `config.ts`).
- **Talking.** Alone with one person it talks freely. In a group it answers only when named (`CHARACTER.names`, its wake
  words) or already talking with someone. Short spoken answers; lists, links and recipes go in the chat.
- **Leaving.** "Mochi, you can go" (its `leave_call` tool), `voice leave`, or by itself after 15 minutes of nobody
  talking to it (the **Leaves a quiet call after** setting): a `quiet` timer from when it joined or the call's first
  speech, so a silent call doesn't hold the server's voice slot either. camel also leaves an empty or silent call,
  after 4 hours, or when the day's AI budget is used, and says why in the call's chat. A speech that arrives after it
  left (camel isn't in that channel) is ignored. A leave camel refuses as busy is not announced: a speech tries again,
  and the timer is run again by core. From a text chat, only someone in the call can send it away or change its game
  (`leave_call`, `keep_score`); anyone may read the scores.
- **What's said** comes to `speech.ts` as text. It keeps who spoke (no words), starts each call's record, posts what
  the tools left waiting, leaves a quiet call, keeps call notes when they're on, and posts a crisis line (`safety.ts`).
  A speech in a call going on costs four queries in all (core's two, the person, the call) and no Discord or voice call.
- **Its tools** (`tools.ts`), which the voice asks its agent to use: `server_info`, `remember`, `recall`, `forget`,
  `post_in_chat`, `keep_score`, `leave_call`, plus camel's web search. A tool from a call has no user or channel, so the
  memory tools match the name camel gives ("asked by Ana") to who spoke in the call lately (`people.ts`); unsure, they
  save nothing. Notes are only ever about the person asking.
- **Posting from a tool.** camel lets a bot post only in its own channels. When the voice channel isn't one of them,
  the post waits and goes out with the call's next speech ("I'll put it in the chat"), or is dropped after 10 minutes.
- **Text replies** (`chat.ts`): a message addressed to it gets an answer from the same character, one conversation a
  channel. `messageEvents: "addressed"`, so other messages never reach the bot. 4 queries and one agent send.
- **Someone in danger** (`safety.ts`, the words in `words.ts`). A line said to it with words that may mean someone will
  hurt themselves or is being hurt (any of five languages) is checked once with `ctx.decide`, and the call's chat gets
  a helpline line, once an hour a person. The check uses its own daily allowance, then the bot's AI budget; when it can't answer (the day's
  budget used, camel busy) the words decide: `CRISIS_WORDS` send the line on their own, and `CRISIS_MAYBE` ("I cut
  myself", which chat says in fun) only ask. A typed message is checked the same way before anything that could stop an
  answer (the 3 second cooldown, a raid, text replies off, a DM), and the line goes in place of the rest or busy line. When
  Discord says wait, the line goes again from a timer (typed) or with the call's next speech (spoken). Speech not said to
  it is not checked. Lines with these words are never kept for call notes.
- **Call notes** (`notes.ts`), off by default: what people say is kept as text for 7 days, every call starts with a
  line saying so, and 10 minutes after a call its summary is written once and posted in **Where call notes go**.
  People who spoke can read it with `voice notes`. Turning notes off deletes every line, and `forget-me` and
  `ignore-me` delete the lines of whoever uses them. Notes are by call record (`started` in `voice_calls`, set when
  the record starts): camel keeps a call's start through a move, but a move starts a new record, so a channel's notes
  never hold what was said in another.
- **Forgetting** (`forget.ts`). Call memory is camelRun's agent conversations, one for the call and one for each text
  chat that has talked to it. Each reset is a platform call and a run may make 1,000, so `voice forget` resets 200
  chats a run (`CHATS_PER_RUN`) and a `forget` timer does the rest, 30 seconds apart. Chats nobody has used for 30
  days have nothing left to reset, and are dropped (`voice_chats.at`).
- **Mentions.** Nothing here turns on role pings (`mentionRoles`). If another module's bot does, the call chat posts
  and the notes card show mentions as written (a zero-width space after the @), but the character's streamed text
  replies come from the agent as it wrote them, so keep `mentionRoles` to modules that ping on purpose.

## Cost, in plain words

Talking costs about $2.30 an hour of call on the built-in voices. The default AI budget is $5 a day for the whole bot,
every server and its text replies together: about two hours of calls a day. When it runs out, camel ends the call and
says it can join again at midnight UTC; `voice join` and text replies answer with the character's `restText` and a
small line saying the AI budget for today is used up. What keeps it going longer: the wake word, short answers,
leaving quiet calls, long things in the chat, and one "Talk to Mochi" channel for a big server (`AUTO_JOIN` with its
id).

**A character voice** (an accent, a cartoon, an age) costs much more. Before searching for one, say this to the
person, plainly: "A character voice costs about three times as much and is billed even while nobody talks. On the
standard daily allowance that's about 50 minutes of calls a day, against about 2 hours with the built-in voices." Only
then call `search_voices`, show 2–3 with their preview links, save `voiceCharacter` with what it returned (never an id
from memory), and ask for a live voice test before publishing.

Which realtime model calls run on is the platform's choice, not the code's: camelRun's default (about $2.30 an hour), or
its mini model (about 2.5 times the talk for the money), which the founder wants tried by ear first (decision #15).

## Commands

Alone in a bot they are `join` and so on (`/mochi join` on camel's shared app); with other template modules,
`voice join`. Every line of copy names them as they are in this bot (below).

- `join [channel]`: join the caller's voice channel, or the one picked. `leave`: leave (only someone in the call).
- `ignore-me`: stop hearing me in calls here (and delete what I said that was kept for call notes), or undo it. `ignore member` (Moderate Members): the same for someone else.
- `forget-me`: forget the notes saved about me, and delete what I said that was kept for call notes. `forget what`
  (Manage Server): call memory, saved notes, or everything.
- `notes`: the last call's notes, for people who spoke in it.

## Settings (/settings, the Voice page)

What it should know, Answers when typed to, Remembers when asked, Leaves a quiet call after, How-to line in calls,
Takes notes of calls, Where call notes go. The page also says whether it's in a call, where it joins, and how many
people are tuned out.

## Tables (`store.ts`)

`voice_people` (who spoke lately, who is tuned out), `voice_calls` (the server's call, and posts waiting for its
chat), `voice_notes` (saved notes, `memory.ts`), `voice_game` (a game's scores, `scores.ts`), `voice_lines` and
`voice_summaries` (call notes, `notes.ts`, by `started`), `voice_chats` (text chats to reset, and when each was last used). Add a column with a new migration at
the end of `MIGRATIONS`.

## Where to change what

| To change | Edit |
|---|---|
| The character, its name, personality, how it sounds | `CHARACTER` in `persona.ts`. Also set the bot's name to `CHARACTER.name` and its description to one line about it. |
| Its language ("always Hindi") | `language` in `persona.ts` |
| Its voice | The bot's Voice setting (Settings → Voice, ten voices with samples), or camel-builder's `update_bot`. A character voice: the cost warning above first, then `manifest.voiceCharacter` from `search_voices`. |
| Where it joins by itself | `AUTO_JOIN` in `config.ts`: `true`, a list of voice channel ids, or `false` (only `voice join`). For a bot in many servers, staff deny it Connect on channels instead. |
| How long it stays in a quiet call | The **Leaves a quiet call after** setting; its default in `settings.ts` |
| Answer everyone, not only when named | Take `wakeWords` out of the manifest in `index.ts` (it answers more, and costs more) |
| A particular game (a quiz about their show) | `GAMES` in `persona.ts`, and a paragraph with its rules in `instructions.ts` |
| Its spoken rules | `instructions.ts` (keep it under 2,500 characters: every answer carries it) |
| A listen-only note taker | `TALKS = false` and `AUTO_JOIN = false` in `config.ts`, and `notes` on by default in `settings.ts` |
| The notes' summary | `PROMPT` in `notes.ts`; the card's words in `copy.ts` (`NOTES`) |
| Any message, reply or line | `copy.ts` |
| Words that mean someone may be in danger, or jokes to leave out | `CRISIS_WORDS`, `CRISIS_MAYBE`, `CRISIS_NOT` in `words.ts` (a language, a phrase; keep gaming chat out) |
| What it says when someone brings it in, or not to say anything | `CALL.greeting` in `copy.ts`; `GREET_ON_JOIN` in `config.ts` |
| Command names | `NAMES` in `commands.ts`; every line of copy follows. To make them flat beside other modules, drop `group` and prefix the generic ones (`notes` → `call-notes`, `forget` → `forget-calls`). |
| Voice-only (no text answers) | `TEXT_REPLIES = false` in `config.ts` |
| Limits (notes a person, cooldowns, how long things are kept) | `config.ts` |

**Command words in copy.** `commandWords(core)` (`commands.ts`) is how every line names a command: `core.command`
says whether this bot has them in the `voice` group (or moved out of it), so nothing changes when a module is added.
Settings help is fixed text, so it names commands by their own name ("its notes command").

## Things the platform can do now

The spec was written before these; each is a small addition when someone asks:

- **Read messages aloud, an announcement, a timer.** `ctx.voice.say(text, { guild })` says words as written in the
  call; `ctx.voice.prompt(instructions, { guild })` has the voice speak up in its own words (as the hello on `voice
  join` does). Both are billed like its speech. Read-aloud: in `chat.ts`, after its checks, call `ctx.voice.say` with the person's name and message when `callIn` finds it in a call there.
- **Music or sounds.** `playAudio: true` in the manifest and `ctx.voice.play(url | attachment)`: MP3, Ogg or WAV files
  and streams the owner has the rights to, never YouTube, Spotify or SoundCloud pages. Playing costs no AI budget.
  Then take "music or sounds" out of the can't-do sentence in `instructions.ts`.
- **Moving or disconnecting members.** `moveMembers: true` (servers are asked for Move Members) and
  `ctx.discord.moveMember(guild, user, channel | null)`, behind a staff command (`requires`, as `voice ignore` has).
- **Recording a call.** `recordVoice: true` and `ctx.voice.record`: a separate step from notes, with camel's own
  notice. Asking the people recorded for consent is the owner's job.

Still not possible: other bots' speech, and code reading what the bot itself said.

## With other modules

- **ai-character (`character`, the same character in text).** Two agents, one character:
  1. `persona.ts`: replace `CHARACTER` with `export { CHARACTER } from "../character/persona.ts";` and keep `GAMES`.
  2. `instructions.ts`: `import { SHARED_RULES } from "../character/instructions.ts";` and add `...SHARED_RULES,` where
     the comment says.
  3. `config.ts`: `TEXT_REPLIES = false`.
  Nothing else: `memory.ts` finds the character (`core.module("character")`) and saves and forgets through
  `character:remember` and `character:forget`, so a note made in a call is known in text. `server_info` reads the
  character's What it should know. /settings leaves voice's What it should know, Remembers when asked and Answers
  when typed to off its page, and voice answers no text while the character is in the bot.
- **The voice agent is the bot's first** (`firstAgent: true`): camel's voice speaks as the first agent, whatever the
  compose order.
- **ai-helpdesk.** Add its `search_notes` and `ask_staff` to the `voice` agent's `tools` (`index.ts`), and the line
  "For questions about this server, call search_notes first and answer only from what it returns." to
  `instructions.ts`. `TEXT_REPLIES = false`.
- **games (trivia).** Each thing said in a call is sent as `trivia:guess` while trivia is in the bot, so a typed round
  in the voice channel's chat counts spoken answers too. For the voice to read the question, add two tools beside
  `keep_score` that return `core.module("trivia")?.currentQuestion(guild, channel)` and `roundScores(guild, channel)`
  (the channel from `callIn`, `calls.ts`).
- Any other module's tools go on the `voice` agent's `tools` when someone asks ("Mochi, how many coins do I have?").
