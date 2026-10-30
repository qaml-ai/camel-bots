# Help desk

Answers members' questions from the server's notes (what its staff wrote), says where each answer came from, says
"I don't know" instead of guessing, and puts a person one press away. Questions it couldn't answer wait for staff,
who turn their answers into notes. The full design is docs/templates/ai-helpdesk.md.

## How it works

- **Where it answers.** In Help channels (a setting), the questions its notes answer, as a reply; elsewhere only when
  addressed (a mention, its name first, a reply to it). `faq ask` answers privately anywhere. In a help channel it
  stays quiet about the rest, skips chat (`skipped` in ask.ts), steps back 10 minutes once someone else replies to the
  asker, and pauses during core's raid mode.
- **One check before, one after.** `ctx.decide` (check.ts) reads the notes (every note while they fit 24,000
  characters; else the 12 best by the word index, words.ts, and every title) and judges the message: danger, thanks,
  didn't help, not a question, answered by a note, only the staff can do it, off-topic, or unknown. A written answer
  comes from the agent (agent.ts, no tools) after the handler returns; the after-check then judges that everything it
  says is in the notes. Stopped, it shows the best note as written, or "I'm not sure".
- **No AI when it can't.** Past the daily written answers (Written answers a day), when the bot's AI allowance is
  used (every server's row says `ai_off` for the day, and a server first used later that day starts with it), or when
  decisions are unavailable, it shows a note as written when the words match clearly (never to words of danger). The AI service saying it is busy is a different thing: nothing is guessed, the asker is
  told to ask again (a help channel stays quiet), a turn waits in line, and an answer the after-check couldn't judge is
  judged again 30 s later (`recheck`) until its 2-minute `late` timer ends it. It never shows an unchecked answer.
- **Safety.** `DANGER` in check.ts says "a real person at risk, plainly or indirectly, not a game, a joke, a story or
  a server problem", and the line is `THRESHOLDS.danger` (0.6). At or over it, the fixed reply (never AI-written, with 988
  and findahelpline.com) and an alert to the help requests channel. That check needs the AI. When it can't run (paused
  for the day, busy, down), the words decide: `crisisWords` (crisis.ts, the phrases in config.ts) match "i want to kill
  myself" and the like, and a match gets the safety reply and the alert before any note is looked at. A match is never
  skipped as a reply, a mention of a member or a raid, and never stopped by a limit or by someone else helping; past
  the day's checks it skips the AI and the words decide. With the AI working, its check judges a match as usual. The
  phrases are a copy of the AI character's (modules don't import each other): keep the two alike. The same person gets
  the reply and the staff alert at most once in `CRISIS_EVERY_MS` (10 minutes, as the character's helpline): a repeat
  gets no second reply and isn't answered from the notes (`faq ask` still gets its private reply), and someone else is
  never held back by it. In those 10 minutes the staff still hear when the person writes again in a danger message
  (the words or the AI): a "wrote again" card with the quote, at most one a minute (`CRISIS_AGAIN_MS`). Once staff press
  Done on a card, the next danger message is a new alert. Only what went is noted (`helpdesk_people.reply_at` when the
  reply went, `alert_at` when the card posted), so a reply or card Discord was busy for or refused leaves the next try
  free, and the reply says "I've told the staff" only when they were told. A card refused for good (not busy) is a
  problem in /settings ("safety-alert") and the server's owner is sent a DM (see `OWNER_DM` below). For those 10
  minutes the person is heard like words of danger: a short message, a reply, a friend's reply to them, the day's
  answers and a raid don't pass their next message over (only the day's checks bound the cost), so a worse follow-up
  the AI flags reaches the staff. A "wrote again" card pings no one and none is made in a raid. The words are checked
  before a message for another bot (`forOtherBot`) is passed over.
- **Two gaps, with `OWNER_DM` and `THREAD_CRISIS` off (as shipped).** Threads under a help channel are not watched: a
  message names only its thread, and learning its channel (`getChannel`, asked only when words of danger match) needs
  `channels`, so it works only when `THREAD_CRISIS` is on or another module in the bot asks for `channels`. And owners
  must keep the help requests channel working: if it breaks, the member still gets the helplines, but the staff hear
  nothing except the problem in /settings, and the owner only by DM when `OWNER_DM` is on (or another module asks for
  `messages`). Both switches ask servers for permissions the help desk otherwise never needs; see "Where to change what".
- **A person, one press away.** Ask the staff opens a ticket (with `TICKETS_TYPE` and the tickets module) or posts a
  help request in the Help requests channel. Staff take it, answer it back to the member (and save it as a note), or
  mark it done. Every button there checks `core.isStaff`. Ping me puts staff on the ping list; Ping a role (off until `ROLE_PINGS`) pings a role.
- **Notes.** `faq note` (a form), `faq notes` (see, Replace, Remove), `faq import-notes` (a channel, which then stays in
  sync, or a .txt/.md file), `faq export-notes`, and Teach me the answer on `faq unanswered`. Embeds are read as text.
  A file's note of the same title (any case) changes in place, so export, edit and import again never makes doubles;
  rename a note with Replace, since a changed title in a file is a new note. A short numbered rule ("1. No ads.") or a
  `Q:` line is a note; loose text under 20 characters is not. An import checks each author for a staff role once (30
  authors at most), and one that runs short of platform calls (a note costs 3, a change 4) goes on from an `import` timer.
  The help requests channel can't be imported or followed (it is the staff's talk, and notes are answers anyone gets),
  and a channel @everyone can't see imports with a line saying so. A file read again compares titles with their spaces
  collapsed and the other ways people ask as saved, and at the 250-note cap skips the new piece and keeps pairing the rest.
- **Cost.** A message outside help channels, not addressed: nothing beyond core's two queries (and one pattern match
  for the words of danger, with a `getChannel` only when they match). A help-channel message
  the skip rules catch: one lookup, whether its author got the safety reply lately. A question: 13 queries in all (core's 2, 6 on
  its tables, the cooldown, the timer's 3; an addressed one has no cooldown), one `ctx.decide`, and (written) one agent
  turn that ends in 12 more.

## Where to change what

| To change | Edit |
|---|---|
| What it knows from day one ("our FAQ is…") | `STARTER_NOTES` in `config.ts`. Always write some: from what the owner said, or ask for the five questions members ask most. |
| Only answer when mentioned | `ADDRESSED_ONLY = true` in `config.ts` (new posts in synced channels then aren't seen: import again) |
| Answer every question in #help, even unknown ones | Staff pick Help channels in /settings; for "even when you don't know", `whenUnknown`'s default (`"say"`) in `settings.ts` |
| Another language | `COPY` in `config.ts` (answers already follow the question's language); command and form words in `index.ts` |
| Let it answer from what it knows | `SOURCE = "general"` in `config.ts` |
| Ping @Support when it can't answer | Set `ROLE_PINGS = true` in `config.ts` (it turns on `mentionRoles`, which makes every module's role mentions ping, so the help desk then drops role mentions from everything else it posts), then staff pick Ping a role in /settings (the role must let everyone mention it) and set Tell staff to "Each one". Without `ROLE_PINGS`, staff press Ping me on a card to be mentioned by name |
| A name and personality | `PERSONA` in `config.ts` (one line for the agent) |
| Open a ticket instead | `TICKETS_TYPE = "support"` in `config.ts`, with the tickets module in the bot |
| Only verified members can ask | the start of `judge` in `ask.ts`: `if (!hasAnyRole((await core.member(q.guild, q.user.id))?.roles ?? [], [role])) return false;` with verification's `core.module("verification")?.verifiedRole(guild)` |
| Answer in voice too | voice-character: add `search_notes` and `ask_staff` (tools.ts) to its agent's tools |
| It answers too much or too little | the How sure setting; `THRESHOLDS` in `config.ts` |
| Who counts as at risk (the safety reply) | `DANGER` in `check.ts`, and the line `THRESHOLDS.danger` in `config.ts`. For when the AI can't check: `CRISIS_WORDS` (add a phrase or language), `CRISIS_NOT` (game talk and jokes it must leave out) in `config.ts`. The words of the reply and its helplines: `COPY.safety`. How long before the same person is answered again: `CRISIS_EVERY_MS` |
| Tell the owner in a DM when the staff can't be told | `OWNER_DM = true` in `config.ts`. It turns on the manifest's `messages`, so servers are asked for Manage Messages (the help desk asks for nothing like it otherwise). Off, the owner is still tried and is told when another module in the bot asks for `messages` (moderation does) |
| Words of danger in threads under a help channel | `THREAD_CRISIS = true` in `config.ts`. It turns on `channels` (Manage Channels, Manage Threads), which the bot needs to learn which channel a thread is in. Off, it works only when another module in the bot asks for `channels` (tickets and moderation do) |
| How long before a "wrote again" card for the same person | `CRISIS_AGAIN_MS` in `config.ts`; its words are `COPY.safetyAgainTitle` |
| Facts that change (products, a schedule) | notes, or a tool of the owner's own module added to `AGENT` in `agent.ts` |
| The agent's rules | `RULES` in `agent.ts`; the check's questions in `check.ts` |
| Limits (notes, sizes, checks a day, timings) | `LIMITS` in `config.ts`; written answers a day: `DAILY_ANSWERS` |
| With the AI character in the bot | `CHAT_MODULE = true` in `config.ts`: Answer when mentioned starts off, and chat and mentions outside help channels are the character's |

## Files

`index.ts` (commands, forms, routing), `settings.ts`, `config.ts`, `store.ts` (tables, queries), `words.ts` (the word
index), `crisis.ts` (words of danger, for when the AI can't check), `check.ts` (the before-check), `ask.ts` (a question, to its placeholder), `agent.ts` (the agent, its turn, the
after-check, the waiting line), `answers.ts` (the posted answer and its buttons), `staff.ts` (help requests channel
cards, the weekly summary), `notes.ts` (saving, the list, Replace, Remove, Teach), `importer.ts` (channels, files,
sync), `views.ts` (private lists, the /settings lines), `tools.ts`, `api.ts`.

## Tables and keys

`helpdesk_notes`, `helpdesk_state` (note count and size, starter notes added, question numbers, the day the AI
allowance ran out), `helpdesk_terms` (the word index), `helpdesk_questions` (30 days, swept daily; `handoff_at` is Ask the
staff pressed with tickets, `handed_at` is it handed over), `helpdesk_pings`, `helpdesk_people` (a person's checks today,
when they were told they had asked too much, and when they last got the safety reply and the staff an alert; swept daily), `helpdesk_days` (180 days). Question numbers (`next_question`)
are never used twice, so an old card can't act on a newer question. kv: `helpdesk:sync:<guild>:<channel>` only (who is
trusted in a synced channel). Timers: `forget` (a conversation idle 30 minutes), `late` (a turn that never ended),
`recheck` (an answer the after-check was too busy to judge), `show` (an answer's last edit or delete Discord was too busy
for), `safety` (a safety reply Discord was too busy for), `drain` (the waiting line), `card` (a help request or
"couldn't answer" card Discord was too busy for: `<question>-<kind>`), `import` (a long import going on), `weekly`
(Mondays 10:00 in the server's time zone). Add a column with a
new migration at the end of `MIGRATIONS`.

## For other modules

- `core.module("helpdesk")`: `notesFor(guild, text, maxChars)` (the notes as "Q: …\nA: …" blocks: tickets' FAQ),
  `handoffFor(guild, user)` (their Ask the staff in the last 15 minutes: tickets uses it as the ticket's first text),
  `noteCount(guild)`.
- Tools for another module's agent: `search_notes { query }`, `ask_staff { question }`.
- It returns `STOP` for a help-channel message it judged a question, so a chat module after it (order 78, the
  character 80) never answers it too.
