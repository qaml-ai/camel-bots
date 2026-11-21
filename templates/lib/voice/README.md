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
  the tools left waiting, leaves a quiet call, and keeps call notes when they're on. A speech in a call going on costs
  four queries in all (core's two, the person, the call) and no Discord or voice call.
- **Its tools** (`tools.ts`), which the voice asks its agent to use: `server_info`, `remember`, `recall`, `forget`,
  `post_in_chat`, `keep_score`, `leave_call`, plus camel's web search. A tool from a call has no user or channel, so the
  memory tools match the name camel gives ("asked by Ana") to who spoke in the call lately (`people.ts`); unsure, they
  save nothing. Notes are only ever about the person asking.
- **Posting from a tool.** camel lets a bot post only in its own channels. When the voice channel isn't one of them,
  the post waits and goes out with the call's next speech ("I'll put it in the chat"), or is dropped after 10 minutes.
- **Text replies** (`chat.ts`): a message addressed to it gets an answer from the same character, one conversation a
  channel. `messageEvents: "addressed"`, so other messages never reach the bot. 4 queries and one agent send.
- **Someone in danger** is the model's job: its instructions tell it to drop the act for someone who sounds upset or
  in danger, be gentle and brief, and encourage them to talk to someone they trust or a crisis line. The module adds
  nothing after it, spoken or typed.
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

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `copy.ts`)

`page.tsx` becomes the bot's `ui/voice.tsx`: an admin page (`access="guildAdmin"`, order 50). Four tiles show whether
it is in a call, people heard in the last 24 hours ("Talked to it today"), people it remembers, and everyone tuned
out. The current call has Send it away. Four tabs follow:

- **Voice**: the character and its games, the switches that save at once, and the quiet-call time and server facts.
  The name, character and voice stay the bot owner's. Change them through camel-builder. Settings hidden by
  `hiddenSettings` belong elsewhere or are unused; the methods refuse them too.
- **Call notes**: turn notes on (the channel is optional: with none, only its notes command shows summaries), read saved summaries from the last seven days, open one in a window,
  or stop taking notes. Stopping deletes transcripts and summaries, as /settings does. It leaves saved personal
  notes and agent conversation memory alone. A summary can exist before a call ends if someone used the notes command; the page lists only summaries posted to the notes
  channel (`posted = 1`), so ones that only the notes command showed stay off it. A summary is marked posted only after Discord took the post; a refused post leaves it unposted.
- **Memory**: names, note counts and last-saved dates, never a note's words. People who tuned themselves out never
  show here, even with older notes (Forget everyone's notes still clears theirs). Forget one person's notes and their
  words kept for call notes, or forget recent calls, saved notes, or everything. When ai-character keeps memory,
  the table and memory switch are hidden and the page points people to the character's memories command.
- **Not listened to**: moderator tune-outs, Listen again, and a member picker to stop listening. Self tune-outs
  contribute only a number in the overview. Listen again starts with the next call; a new tune-out may wait for the
  next call or for room on camel's ignore list.

All reads and methods need Manage Server. Listen also needs Timeout Members (`timeout`). The method gate checks
Discord fresh on every press, including the bot's owner and editors. A notes-channel choice also checks that the
caller has View Channel and Send Messages there. A channel name or current-call link is shown only after a successful
View Channel check. Failed lookups never disclose the channel name.

Data (read-only, every query scoped with `guild_id = ?` from `who.guild.id`, in either storage mode; fields that do
not apply are left out, never null):

- `voice_overview`: no args. `now now_hint in_call call_line? call_channel? call_channel_name?`, `speakers remembered
  tuned_out`, `name_title who_line wake_line games_line?`, `text_replies memory hint idle_leave server_notes notes_on
  notes_off shows_text_replies shows_memory memory_here shows_form has_notes forget_more character_line? notes_line? tuned_line problem_line?`. Settings come from
  `core.settings`; `hiddenSettings` is shared with /settings. `speakers` counts distinct people whose `spoke_at` is
  within 24 hours, since ordinary people rows expire after that. `remembered` counts distinct voice-note owners,
  zero when ai-character holds memory. The current-call line counts people who spoke since its record began, not
  people still connected, and the line says so ("3 people have talked to it"). `server_notes` is the saved words with a short
  word for each channel, role, user, time, link and id (`#channel`, `@role`, `[time]`...), line breaks kept. `has_notes` is whether anyone
  saved a note; `forget_more` is whether there is anything to forget (notes, or a call, chat, summary, game or someone who spoke), and
  the page shows the Forget recent calls and Forget everything buttons then, the saved-notes button only with `has_notes`. `problem_line` is the newest of `core.problems(guild)`'s plain-words rows, cut to 300 characters; core's tables
  are never read. The live call comes from `ctx.voice.list()`, which a data handler may call (`voice_list` is among
  the read tools); if a host refuses it the overview leaves the live state out instead of failing.
- `voice_calls`: optional `page limit` (limit at most 10). `{ rows, total, hidden_line? }`. Each row has `id` (call
  record start as text), `title when_line people_line summary` (`when_line` counts calendar days in the server's time zone). Reads at most 200 summaries' details (never their texts), newest first, in the
  last seven days; the texts of the page's few rows are read after the filter. Checks View Channel once per distinct channel, at most ten channels per read. A failed check or a
  channel beyond the tenth leaves that summary out and sets `hidden_line`. Paging happens after this filter;
  `total` counts the visible rows in that bounded scan. Channel names use at most one channel-list read. People are
  a count: the summary stores no names. Bad sections JSON gives an empty summary. At most three stored sections,
  each cut to 1,000 characters, are joined into `summary` (2,500 characters at most, so a full page fits the result
  limit). The compiler requires a data fetch as a List's source, so the window uses one markdown Text instead of a
  List of `row.sections`.
- `voice_people`: `view` (`memory` or `tuned`), optional `q page limit` (limit at most 25). `{ rows, total }`; every
  row has `id user_id name avatar`. Memory adds `notes saved_at`, grouped from voice_notes without selecting its
  text; the name comes from voice_people, else "Someone who left". With ai-character it returns no rows and zero.
  Tuned adds `at`, and selects only `ignored = MODERATOR`. Search is a bound LIKE value, with `%`, `_` and `\`
  escaped; it is never logged. Avatars are Discord's default avatars. Names lose markdown, control and bidi
  characters; an empty cleaned name is "Someone".

Methods return `{ done }` in the module's words, cleaned for the page. Refusals use `who.refuse`, never an exception's
message or Discord's text. All take the server and actor from `who`, not args:

- `voice_settings`: `key` (`textReplies`, `memory`, `hint`, `form`, `notes`), optional `on idle_leave server_notes
  notes_channel`. Manage Server; matches /settings. Switches require boolean `on`. Form requires a duration from
  0 to 240 minutes and at most 1,000 trimmed characters of server facts. The facts field starts from the saved words with short
  words for their tokens; `restoreMarkup` puts each channel, role, user, time and link back: words at the start and end that were left
  alone get theirs exactly as they were, and in the edited middle a token comes back only where its short word stands as a whole
  word (a link shows as `[its text]` in brackets), once, and tokens sharing a short word in their saved order. One scan
  looks for every short word at once, so two never overlap (a link's `[#channel]` is never also a channel). A short word anywhere
  else stays plain words; nothing is invented. Two channels (or roles) swapped by rewording swap what they point to, as they share a
  short word. Restored words over 1,000 characters (links are longer than their short words) are refused with `PAGE.notesTooLong`,
  never cut. A typo fix keeps them and the line breaks, and words left as shown are not rewritten (saving only the quiet time never touches them). Hidden keys are refused before any write.
  Notes on takes an optional channel (none clears it); a chosen channel needs the caller's View Channel and Send
  Messages (the channel itself is checked by `core.checkSettingIn` first: a text or announcement channel of this server, even from
  a hand-made call). It writes notesChannel before notes. Notes off writes notes only. Every value is checked with
  `core.checkSetting` first (its words are the refusal), then `core.setSetting` for each key, then the shared `settingsChanged` runs with the
  changed keys, including deletion of call notes on notes off. It does not re-arm the quiet timer: /settings does
  not do that either. The page's checked Fields are `voice_idle_leave` and `voice_notes_channel`; the method maps
  them to the same values, also accepts the unprefixed names above, and refuses duplicate forms of one argument.
- `voice_leave`: no args. Manage Server; uses `leaveCall`, the same leave operation as `voice leave`. The command
  permits a caller in the call; this page permits a server manager. Refuses when no call exists, when camel says
  wait, or when leaving returns false. It never claims to have left after a failed leave.
  `voice_forget` calls and everything leave the call too: when camel says wait, the method refuses in the page's
  words and nothing is half forgotten.
- `voice_forget`: exactly one of `what` (`calls`, `notes`, `all`) or `member` (a Discord id). Manage Server. Calls
  `forgetServer` for the three choices of `voice forget`, or `forgetMember`, the operation behind `voice forget-me`,
  for the selected person. Per-person forgetting is refused with ai-character. Missing personal notes are still
  allowed and the reply says that nothing was saved. Posted summaries and agent conversations survive a per-person
  forget. Calls resets voice and text conversations and leaves the current call; call notes stay. Everything also
  clears call notes, summaries, the game and voice's saved notes, but leaves the character's notes alone.
- `voice_listen`: `member` and boolean `on`; the picker's alternative is `voice_member` (send one name only).
  Manage Server and Timeout Members. Calls `setListening`, the same operation as `voice ignore member`, with an
  explicit state. Refuses the caller acting on themself, other bots, anyone who tuned themself out, and, for `on: false`, anyone `core.member`
  can't find ("They aren't in the server."; a read Discord refused is "The bot couldn't check that person. Try again in a
  moment."); listening again works for stored rows of people who left. Names and
  the bot flag come from `core.member`; a missing lookup uses "That member". The row button sends `member` and the
  picker sends `voice_member`, because the compiler refuses a picker Field sharing a method arg's name.

Safe to change: layout and tab order, fixed page words (keep every sentence true whenever shown), `PAGE` words, and
page sizes within `pageOf`'s bounds and the result-size limit. Keep fixed sentences in `PAGE.fixed` and page.tsx in
step: a page can only import @camel/ui.

Not safe to change: **privacy**. Never return `voice_notes.text`, read `voice_lines` in a data handler, list self
tune-outs by name, include them in the tuned table's total, or read the character's memories. A summary must pass
the caller's View Channel check; failure and the ten-channel budget both omit it. Do not page before filtering, or
put hidden-channel names in a title or refusal. Clean names, Discord mentions, links, long ids, control and bidi
characters before returning words; keep ids only in the fields used for actions and links. These are privacy rules,
not layout choices.

Also not safe to change: handler names, args and output fields after release (add-only), `needs` (only grows), fresh
permission checks, `who` as the server and actor, `guild_id = ?` on every query in both storage modes, read-only data,
the single `pageOf` helper, or sharing command functions and `settingsChanged`. No tables or migrations belong to
this dashboard.

The page needs a bot whose `lib/core` is version 6 or newer: it reads its own caller's permissions with no manifest
flag (`roles` is not set), and `core.problems` and `core.checkSetting` are core 6's.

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
| What it says and does when someone sounds upset or in danger | `instructions.ts` (the sentence about dropping the act) |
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
