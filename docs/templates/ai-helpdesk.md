# AI help desk (`helpdesk`)

A bot that answers members' questions from what the server's staff wrote: its rules, its FAQ, and notes staff add in
Discord. It says where each answer came from, says "I don't know" instead of guessing, and puts a person one press
away. It also shows staff the questions it couldn't answer, so the notes get better every week.

The module's id is `helpdesk` (`lib/helpdesk/`, tables `helpdesk_…`, customIds `helpdesk:…`), because a table name
can't start with `ai-` unquoted. Its catalog title is "AI help desk", and its `order` is 78: after moderation (10),
welcome (30), leveling (50), tickets (60) and voice-character (65, whose `voice` agent is the bot's first through
`firstAgent: true`), and before ai-character (80), so it sees help-channel questions before a character does
([seams.md](seams.md)).

## 1. Who it's for

**In production (2026-10-28):** 174 of the 1,721 published bots include an AI assistant (`comps` `ai_assistant`). It is
the main job of 91 of them. 64 were used by people other than their owner in the last 7 days. 31 run in more than one
server, and the biggest servers they're in have 941, 705 and 638 members. It's rarely alone: 40 also do voice, 39 are
AI characters, 38 have games or trivia, 28 moderate and 23 have tickets. 138 use agents, 39 the web and 37 history.

What people ask for:

| Asked for | Share | Examples from summaries |
|---|---|---|
| Answers from the server's rules and FAQ | 30% | "answers help-channel questions from a numbered FAQ and lets staff add, remove and list entries", "answers questions about opening hours and training times", "answers studio FAQs from staff-written entries" |
| Answers in voice | 25% | "joins voice calls to answer spoken questions in Somali", "answers questions aloud when people call its name" |
| Unanswered questions sent to staff | 14% | "forwards unanswered questions to an admin", "logs questions it cannot answer", "records unresolved issues for the support team" |
| Tickets | 11% | "answers sales and support questions in tickets and calls staff when customers need help" |
| Web search | 10% | "answers members' questions with web search and basic server facts" |

Many are in languages other than English: Arabic, Portuguese, Spanish, French, Somali, Hindi, Japanese, German. Many
are a topic expert as much as a help desk ("answers Blox Fruits gameplay questions", "Minecraft hosting questions").

**The jobs it does for a server:**
1. Answer the same 20 questions staff answer every day, at any hour, in the member's language.
2. Point people to the right channel, role or link, exactly as the staff wrote it.
3. Send what it can't answer to a person, with the question attached, and get the person's answer back to the member.
4. Show staff which questions nobody has an answer for yet, and turn their answers into notes in two clicks.

**Who touches it:**
- **The owner**, through camel-builder: what the bot knows from day one (starter notes), its voice and language, whether
  it may answer from what it knows in general, and tickets.
- **Staff**, in Discord: notes (add, import, replace, remove), /settings, help requests, the unanswered list.
- **Members**: ask in a help channel, mention it anywhere, or ask privately with a command; rate answers; ask for a person.

## 2. What's out there

**Discord's own features.** Rules screening and the Server Guide show rules and resource pages to new members, but
answer nothing. Forum channels give help posts with tags, and Discord leaves the answering to people. Pinned messages
and a #faq channel hold the answers, but members don't read them. AutoMod blocks words and never answers. Discord has
had no AI of its own in servers since 2023. So the gap is the step between "it's written somewhere" and "someone
answered me": a help desk complements these by reading them (#rules, #faq) and pointing back to them.

**Bots of this kind, by approach:**
- **Saved replies** ("tags"): staff save named answers, and members or staff call them by name. Reliable and free, but
  members don't know the names, so staff end up calling them.
- **Keyword auto-replies**: a trigger word posts a canned answer. Cheap, but they fire on the wrong messages ("verify"
  in a joke) and miss questions worded differently. Admins complain about spam and false triggers.
- **AI knowledge bots** (mostly paid services): trained on docs, URLs or uploaded files, answering in a channel or in
  forum posts, with a confidence threshold, a hand-off to a ticket or a staff inbox, and analytics of unanswered topics.
  What admins like: answers with a source, honest "I don't know", one click to a human, seeing the gaps. What they
  complain about: invented policies said with confidence (the best-known failures are support bots that made up rules
  that didn't exist), outdated answers after the docs changed, answering chat that wasn't a question, setup in a web
  dashboard, free tiers of a few dozen answers a month, needing their own app, and not reading embeds or pictures.
- **Forum assistants**: auto-reply to each new post, a Solved button for the author, tags (waiting, solved), and a
  staff queue for posts the AI couldn't settle.

**What the good ones agree on** (vendor guides and write-ups): answer only from approved sources; publish only above a
confidence line and send the rest to a person; cite the source; check the answer against the sources before sending;
send billing, refunds, appeals, account problems and safety reports to people; treat "I don't know" as a good outcome;
let staff feedback and member votes improve ranking; keep the knowledge fresh; meter cost from day one. Two more
habits of the better channel bots: with no answer, reply only when mentioned; and stop answering a member once a
person from the staff steps in.

## 3. Principles

1. **Answers come only from the server's notes, checked before and after, with the source under every answer.**
   Before writing, one `ctx.decide` call reads the notes (the full text of the best matches, and every note's title)
   and judges whether they answer the question. After writing, a second one checks that everything the answer says
   is in those notes. Together they cost about a fiftieth of a cent. An answer that fails the after-check is never
   shown: the member gets the matching note as the staff wrote it, or "I'm not sure" and a way to the staff. (A
   private `/faq ask` answer streams, so it gets the first check only.)
2. **Staff build the knowledge in Discord, not in code.** A form for a note; an import from #rules and #faq that then
   follows new posts, edits and deletes there; a file to import and export; staff answers to unanswered questions
   saved as notes; starter notes the owner gave camel-builder, in every server from day one. **One store per bot**:
   with tickets in the bot, tickets' first answers read these notes too, so a server never keeps two FAQs.
3. **Search is cheap and needs no vectors.** A FAQ that fits 24,000 characters (most servers' whole FAQ) goes to
   `ctx.decide` whole, so wording never hides an answer. A bigger one is ranked by a word index in SQL, and
   `ctx.decide` still sees every note's title, so a question in other words or another language finds its note.
   Answers that helped teach the index the words people actually use.
4. **It never holds the bot up.** The only AI in a message's turn is one 0.3 s `ctx.decide`. Writing happens in an
   agent turn, in camelRun, after the handler returns. When all the bot's turns are busy, public questions wait in line.
5. **It keeps working when the AI can't.** At the server's daily cap of written answers, when the bot's AI allowance
   is used up, or when the AI is unavailable, it answers with the note as the staff wrote it, at no cost.
6. **A person is one press away whenever the server has a way to reach one.** "Ask the staff" opens a ticket when
   the bot has tickets, or posts the question in the staff's channel. A staff answer goes back to the member, and can
   become a note. With neither set up, the button isn't shown, so it never leads nowhere.
7. **It speaks when it helps, and stays out of conversations.** In a help channel it answers the questions its notes
   answer and stays quiet about the rest (the staff still see them). It never answers between members, steps back
   for ten minutes once someone else replies to the asker, and leaves help channels alone during a raid. Asked
   directly, it always answers.
8. **It asks servers for almost nothing.** It reads messages and their history. No Manage Roles, Manage Messages or
   Manage Channels by default.

## 4. Out of the box

**The moment it's added, with no setup:**
- It answers anyone who mentions it, says its name first, or replies to one of its answers, wherever it hears them.
  `/… faq ask` answers privately, anywhere.
- It answers in no channel unless asked directly, so nothing surprises anyone.
- It knows the starter notes the owner gave camel-builder (`STARTER_NOTES` in `config.ts`), added to each server the
  first time it's used there. camel-builder always writes some: from what the owner said about the server, or, when
  they said nothing, by asking them for the five questions members ask most (the README tells it to).
- Every question it can't answer is kept for staff to see with `/… faq unanswered`.
- It answers from the notes only (`SOURCE` is "notes"). No web, no general knowledge, no tickets.

**Day one with no notes at all** (no starter notes, nothing imported yet):
- A member who asks it directly gets "The staff haven't given me any answers for this server yet. I've saved your
  question for them." There's no Ask the staff button until the server has a way to reach the staff.
- With no notes, the check asks only whether a message is a question or needs the staff, so nothing else costs AI.
- In help channels it says nothing (there's nothing to answer from), and the questions pile up for staff.
- Staff find the saved questions with `faq unanswered`. Answering one there makes the server's first note. Every staff
  command's private reply ends with a tip until the basics are set (below).

**The setup flow (about two minutes):**
1. `/… faq import-notes channel:#rules`, then the same for #faq. It answers privately: "Made **12** notes from 9
   messages in #rules. When those messages change, the notes change too." If it isn't added there: "I can't read
   #rules yet. Run `/camel add` in #rules to add me there, then try again."
2. `/settings` → Help desk: pick **Help channels** (#help) and **Help requests channel** (a staff-only channel).
3. Ask a question in #help and see the answer, its source and its buttons.

**First-use tips.** A staff command's private reply ends with one tip while something basic is missing, the first that
applies:
- No notes: "-# Tip. Import #rules or #faq with `faq import-notes`, or add a note with `faq note`."
- No help requests channel: "-# Tip. Pick a help requests channel in /settings so members can reach the staff from my answers."
- No help channel: "-# Tip. Pick a help channel in /settings, and I'll answer the questions asked there that my notes cover."

## 5. Members' side and staff's side

`/…` is the bot's commands on the shared app (`/<bot> faq ask`). `{server}` is the server's name, `{name}` a display
name, `{staff}` the staff member's name. Every text below is in `COPY` in `config.ts`.

### Where it answers

| Where | When | How |
|---|---|---|
| A help channel (setting) | a message that is a question | a reply under the question when the notes answer it; otherwise quiet, unless **When I don't know** says otherwise |
| Any other channel | only when addressed: a mention, its name first, a reply to its answer | a reply, always |
| `/… faq ask question:` | always | a private answer, written as it comes |

Threads per question and forum posts are later (section 14).

**What it skips in a help channel**, before any query or AI: messages by bots (`fromBot`), messages for another camel
bot (`forOtherBot`), a reply to someone other than the bot (members helping each other), a message that mentions
another member, one under 8 characters without a "?", one with no letters or digits, one that starts like another
bot's command (`!`, `?`, `.`, `$`, `-` followed by a letter), a picture with no words, and, while core's raid state is
on, every message that doesn't address it. Then, on the slow path, a member someone else replied to in the last 10
minutes: another person is helping them, so the bot waits until they address it.

**What it decides** (one `ctx.decide` call, section 8), then does, in this order:

1. Not a question (chat, a reaction) → nothing in a help channel; addressed, the greeting.
2. A follow-up that says thanks → it reacts ✅ to their message and marks the answer as helped.
3. A follow-up that says the answer didn't help → the "didn't help" offer (below) and a 👎 on that answer.
4. Something only staff can do (a refund, an appeal, a ban, account or role changes, a report about a member) → it
   answers from the notes if they cover how, and always offers the staff. If the notes don't cover it, the "only the
   staff" reply (in a help channel, only when there's a way to reach the staff).
5. The notes answer it → a written answer (or the note as written, see the caps).
6. Off-topic (not about the server or its topic) and the source is notes only → addressed, the off-topic reply; in a
   help channel, nothing.
7. Otherwise → "I don't know" when addressed. In a help channel it stays quiet, unless **When I don't know** is "Say
   so". Either way the question goes on the unanswered list.

**How it behaves** (the same rules in the agent's instructions, the checks and the code):
- It never invents. With the source on notes only, everything it says is in a note, or it says it doesn't know.
- It never decides for the staff. Refunds, unbans, appeals, roles and account changes are offered to a person, even
  when a note explains the steps.
- It never asks for passwords, codes, payment details or personal information, and never mentions anyone.
- It posts no link that isn't in a note, so a member can't trick it into sharing a scam link.
- Someone talking about hurting themselves or others gets no answer from the notes: the agent's instructions say to
  be sorry, point them to local emergency services or a crisis line, and say a staff member can help.
- Off-topic questions get one short line, not a lecture. Medical, legal and money questions are off-topic unless a note
  covers them.
- It answers once per question, and stays out of conversations between members.

### Messages members see

**The answer, written** (a plain message: content and one row; a reply to the question):
```
{answer, at most 6 short lines}
-# From the notes. {Refunds} · {Opening hours}
```
- A note imported from a channel is a link to its message (`[Refunds](https://discord.com/channels/…)`); a note added
  by hand is its title alone.
- Row: **That helped** (👍, secondary) · **That didn't help** (👎, secondary) · **Ask the staff** (🙋, primary, only
  when there's a way to reach the staff).
- Answered from general knowledge (`SOURCE` "general"): the last line is "-# Not from this server's notes. I answered
  from what I know, so double-check it."
- Answered from the web (`SOURCE` "web", later): "-# Not from this server's notes. From the web." and up to 2 links.

**While it writes**, the reply is first "-# 🔎 Looking through the notes…", then edited into the answer. With
questions waiting in line: "-# 🔎 Looking through the notes… A few questions are ahead of yours." If the turn ends with
nothing to say in a help channel (it didn't know after all, and **When I don't know** is "Stay quiet"), the bot
deletes its own placeholder.

**The note as written** (the daily cap, AI paused or unavailable, or an answer the after-check stopped):
```
**{note title}**
{note text}
-# This is the note as the staff wrote it.
```
Same row of buttons.

**The staff ending.** Wherever a reply below offers the staff: with tickets or a help requests channel, it ends "The
staff can help you." and has **Ask the staff**. With neither, it ends "Please ask a staff member." and has no button.

**Other replies** (each a reply to the question):
- I don't know: "I don't have anything about that in my notes yet." and the staff ending, then "-# I've saved your
  question so the staff can add an answer."
- Not sure (the after-check failed and no note fits strongly): "I'm not sure about this one, so I won't guess." and
  the staff ending.
- No notes in this server: "The staff haven't given me any answers for this server yet. I've saved your question for
  them." With a way to reach the staff, also **Ask the staff**.
- Only the staff: "That's something only the staff can do." With a way to reach them: "Press the button and I'll pass
  it on." [Ask the staff]. Without: "Please ask a staff member."
- Off-topic: "I can only help with questions about {server}."
- Greeting (addressed, not a question): "Hi {name}! Ask me anything about {server} and I'll look it up."
- A picture alone (addressed): "I can't read pictures on their own. Tell me in words what you need, and add the picture if it helps."
- Couldn't write in time: "I couldn't write an answer this time." and the staff ending.
- AI paused and no note fits (addressed only): "I can't answer right now." and the staff ending.
- A person's daily limit (once a day per person, then silent): "You've asked a lot of questions today. Ask again
  tomorrow." With a way to reach the staff, also "Or press the button for the staff." [Ask the staff]

**Following up.** Each new question gets a fresh conversation. A reply to a stored question's recorded answer
can use that question at any age. It must be public, still have its words and belong to the same person in the
same server and channel or thread. If the question fails those checks, or the reply is to its changed-message
notice, the bot uses no earlier wording. New messages and other replies use the person's latest intact question
in that channel in the past 30 minutes. This includes replies to a member, a separate staff post or an unrecorded “Sorry…”. Public
questions use public context. Private `/faq ask` questions can use earlier private asks in that channel. A
reply thanking the bot or rating an answer acts on the answer it replies to, even after 30 minutes.

That helped, thanks, Ask the staff and a staff reply update the original question. A queued question reads its source
again when it gets a turn. If the source is edited or deleted before delivery, the bot discards the result. It
tries the intact follow-up once more in a fresh conversation, using its own words and the same placeholder.
A person can correct a public question while it is queued or being written. Their first correction can also
replace the original written answer while Discord is busy posting it. The bot checks the current help channels,
mention settings and quiet-channel rules before running the notes check.
For a thread it reads the parent from the pending question's turn state. Older questions with no recorded parent
use the thread's own channel id and the current mention settings. The bot checks who the correction addresses.
It recognizes replies to recorded help desk answers. The placeholder's author identifies a mention of the bot's
Discord user and, when that user has one managed role, a mention of its role. A missing placeholder or a shared-app
webhook can leave the app's identity unknown. The help desk passes over a member mention it can’t verify.
A quiet correction steps back for ten minutes after someone replies to the question. Edit events don’t identify
another camel bot as the addressee, so a quiet correction can’t tell when it is meant for one.
A correction the bot would pass over gets the changed-message notice. If the check keeps no question, the words
are cleared and the placeholder shows the verdict’s reply or is deleted when there is none. A corrected turn shows
“Looking through the notes…” when it runs and the queue line while it waits. If the placeholder is gone,
the bot sends a fresh message in that channel. Each correction uses the usual limits. It can
do this twice, while the question has no handoff to staff, staff card, claim, follow-up mark or staff answer.
After that, or if the correction fails on its final try, the placeholder says “You changed your message, so ask again and I'll look.”
A newer edit while a correction's reply waits on Discord also gets that notice. Only a question that still
needed an answer appears in Couldn't answer or `/faq unanswered`. A repeated or older edit leaves the waiting reply alone.
Later edits keep that line, even while Discord is busy posting it. Deleting the question removes the placeholder or the line.
If Discord is busy updating a corrected reply, the notes check still counts once. Only the update is retried.

**Languages.** It answers in the language of the question, even when the notes are in another. Buttons and the fixed
replies above are in `COPY`'s language (English by default; camel-builder translates `COPY` when the owner wants
another).

### Buttons members press

- **That helped** (only the asker): the answer's row is removed and its last line gets "-# ✅ This helped {name}." The
  click is answered privately: "Thanks for telling me!" The notes used get a 👍, and the question's words are added to
  their search words.
- **That didn't help** (only the asker): the row becomes **Ask the staff** alone (or goes, with no way to the staff),
  and the last line gets "-# This didn't help {name}." Privately: "Sorry about that. Ask again in other words, or
  press Ask the staff and a person will help." (without a way to the staff: "Sorry about that. Ask again in other
  words, or ask a staff member.") The notes used get a 👎.
- Someone else presses either: privately, "Only {name} can rate this answer. Ask your own question and I'll answer you too."
- **Ask the staff** (only the asker; others get "Only {name} can pass this question on. Ask your own question and I'll
  help you too."):
  - With tickets (the tickets module in the bot and `TICKETS_TYPE` set, see Seams in section 11): privately, a card "A
    ticket is the quickest way to reach the staff. Your question goes with it." with **Open a ticket** (🎫), tickets'
    own button (`tickets:open:<type>`, without its form, because the question is the ticket's first text). The
    question is marked passed on.
  - With a help requests channel: the help request (below) is posted, the answer's last line gets "-# Passed to the
    staff.", and privately: "I've passed your question to the staff. Someone will answer you here."
  - The channel stopped working since the answer was posted: privately, "The staff haven't set up help requests yet.
    Please ask a staff member directly." The question stays on the unanswered list.
  - Already passed on: "Your question is with the staff already."

### `/… faq ask question:` (members, private)

The same check and notes as a channel question; the answer streams privately into the command's reply, and its last
line is written by the AI as "-# From the notes. {titles}" (code can't edit a private reply later, so it has no rating
buttons and no after-check: the before-check still decides whether it answers at all, and only the asker sees it).
Not answered: "I don't have anything about that in my notes yet." and the staff ending.

### The staff's side

**Commands** (group `faq`; about 330 characters in all):

| Name | Description | Options | Who |
|---|---|---|---|
| `ask` | Ask the help desk privately | `question` (string, required) "What you want to know" | everyone, `ephemeral` |
| `note` | Add a note the help desk answers from | opens `helpdesk-note` | `requires: ["manageMessages"]` |
| `notes` | See, replace or remove the notes | | staff, `ephemeral` |
| `import-notes` | Make notes from a channel or a file | `channel` (channel, text and announcement) "A channel like #rules"; `file` (attachment, .txt .md) "A .txt or .md file" | staff, `ephemeral` |
| `export-notes` | Download every note as a file | | staff, `ephemeral` |
| `unanswered` | Questions the help desk couldn't answer | | staff, `ephemeral` |

Staff commands are private, with `requires: ["manageMessages"]`. Buttons on those private replies can only be
pressed by the person who ran the command, so they check nothing more. Buttons on cards in the help requests channel
are pressed by anyone who can see that channel ("Who may press", below).

**`/… faq note`** opens the form **Help desk note**:
- "Question or topic" (short, 100, required, placeholder "How do I get verified?")
- "Answer" (paragraph, 1,500, required, description "Everyone can get this answer, so leave out anything private.")
- "Other ways people ask" (short, 300, optional, placeholder "verify, verification, member role")

Saved: "Saved **{title}**. I'll answer from it from now on." At the cap: "This server has 250 notes, the most I keep.
Remove some with `faq notes` first."

**`/… faq notes`**: a private card.
- Heading "Notes · {n}".
- Ten a page, one text each: "**{number}. {title}** · {from #rules | added by Sam | from the bot's setup}" and
  "-# Used {uses} times · 👍 {helpful} · 👎 {unhelpful}" (⚠️ first when 👎 outnumber 👍 by 3 or more).
- A select "Pick a note to see it" (that page's notes).
- ◀ ▶ page buttons (`pager`).
- Footer: "Add one with `faq note`. Import more with `faq import-notes`."

Picking a note shows it privately: its title as a heading, its text, "-# Other ways people ask. {also}" and "-#
{source}. Used {n} times.", with **Replace** (opens **Help desk note**) and **Remove** (danger). Because a form can't
start filled in, the card says "-# The form starts empty. Copy the text above into it and change what you need." An
imported note also says "-# This note came from #rules. Replacing it here stops it following that message." **Remove**
asks "Remove **{title}**? I'll stop answering from it." with **Remove it** (danger) and **Keep it**, then says
"Removed **{title}**."

**`/… faq import-notes channel: file:`** (one of them):
- A channel: reads its newest 300 messages (100 at a time while the event has time), keeps those by trusted authors
  (`IMPORT_FROM`: the server's owner, bots, the person running the import and staff who imported this channel before;
  staff roles too when the bot can read roles), and splits each into notes (section 7). Then the channel is added to
  **Synced channels** and the person to its trusted list, so their new posts, edits and deletes there follow.
  - "Made **{n}** notes from {m} messages in #rules. When those messages change, the notes change too."
  - Again later: "Updated {u}, added {a} and removed {r} notes from #rules."
  - Plus, when it applies: "I skipped {k} messages by other people. I only use messages by you, the server's owner,
    bots and staff who imported this channel before. Anyone else on the staff can run this import too." and "{e}
    messages were only embeds or pictures, which I can't read. Add those with `faq note`, or import them as a file."
  - Not added there: "I can't read #rules yet. Run `/camel add` in #rules to add me there, then try again."
  - Nothing usable: "I found nothing to make notes from in #rules."
- A file (.txt or .md, 1 MB at most), in the export's format: "Made **{n}** notes from {file}." A file imported again
  replaces the notes it made before. "I can only read .txt and .md files." / "That file is too big. Files can be 1 MB at most."
- Neither: "Pick a channel or a file to import."

**`/… faq export-notes`**: privately, `help-desk-notes.md` with every note, and "Here are all {n} notes. Change them
and import the file again with `faq import-notes`." The format, one note each:
```
## How do I get verified?
Go to #verify and press the green button. It takes a minute.
Also asked as: verify, verification, member role
```

**`/… faq unanswered`**: a private card of questions it couldn't answer, newest first.
- Heading "Questions I couldn't answer", then "-# {n} in the last 30 days. Newest first."
- Five a page, each a text "**“{question}”**" and "-# {name} · {time} · asked {k} times", and a row **Answer**
  (opens **Teach me the answer**) and **Dismiss**.
- ◀ ▶ page buttons.
- Empty: "Nothing waiting. I answered everything in the last 30 days, or nobody asked."

The form **Teach me the answer**: "The answer" (paragraph, 1,500, required); "Note title" (short, 100, optional,
description "Leave it empty to use their question."); a checkbox "Tell the person who asked" (on, description "Only
for questions from the last 7 days."). Sent: a note is saved (the question's words become its "other ways people
ask"), every unanswered question with the same words is marked answered, and, with the box ticked and the question
under 7 days old, the bot posts in the question's channel "{@member}, the staff added an answer to your question." then
"> {question}" then the answer. Privately: "Saved **{title}**. I'll answer from it from now on."

### Cards in the help requests channel

**Who may press.** Every button here checks `core.isStaff` (General's staff roles, or the owner) and answers others
"Only staff can do this." It reads roles with `fetchMember`, which needs no manifest flag (platform 38c766a0), so this
asks servers for nothing; the module sets `staff: true`. The setting's help still says to keep the channel
staff-only, since anyone who can see it can read the questions.

**Pinging staff.** Bots can't ping roles, so staff opt in: **Ping me** on any card here adds the presser to the ping
list ("I'll ping you for new help requests here. Press Ping me again to stop."; again: "Okay, I won't ping you for
these any more."). Help requests mention up to 5 people on that list in a line above their heading.

**A help request** (a layout: one container, brand color):
1. Text "## 🙋 {name} needs help"
2. Text "> {question, 500 characters at most}"
3. Text "**I said**" and, on the next line, the bot's answer cut to 300 characters, or "I didn't know."
4. Text "-# Asked in #help · {relative time} · [Go to the question]({link})"
5. Row: **I'll take it** (primary) · **Answer** (secondary, opens **Answer the question**) · **Done** (success) ·
   **Ping me** (secondary)

- **A question asked privately** (`faq ask`): the card says "-# Asked privately with faq ask." instead of the link, and
  has no **Answer**, since a public answer would show their question. Staff reach them in a ticket, or by DM themselves.
- **I'll take it**: the card gets "-# {staff} is on it." and loses that button.
- **Answer** opens the form **Answer the question**: "Your answer" (paragraph, 1,500, required, description "I'll post
  it in their channel and mention them."); a checkbox "Save it as a note for everyone" (off). The bot posts in the
  question's channel "{@member}, {staff} answered your question." then "> {question}" then the answer, and the card
  gets "-# Answered by {staff}." (and "-# Saved as a note." when ticked). If it can't post there, it adds the answer
  to its own earlier reply instead, and tells the staff privately "I couldn't post in #x, so I added your answer to my
  reply there. Here's the link to send them. {link}"
- **Done**: the card turns grey (`COLORS.muted`), gets "-# Done by {staff}." and loses its buttons.

**Each unanswered question** (only when **Tell staff about questions I couldn't answer** is "Each one"): the same card
with heading "## ❓ I couldn't answer {name}", and the row **Answer** (opens **Teach me the answer**) · **Dismiss** ·
**Ping me**.

**The weekly summary** (Mondays at 10:00 in the server's time zone, core's setting, when **Tell staff about questions
I couldn't answer** is "Once a week", the default, and the week had a question):
1. Text "## Help desk this week"
2. Text "I answered **{a}** questions. **{h}** people said it helped, and **{u}** said it didn't."
3. Text "**{k}** questions I couldn't answer. The ones asked most are below." and up to 5 lines "• “{question}” ({n} times)"
4. Row: **See unanswered questions** (opens the unanswered list privately; staff only, by the rule above)

**Save this answer?** (later, section 14). When someone replies (a Discord reply) in a help channel to a question the
bot couldn't answer, with 20 characters or more, a card here offers it as a note: "## 💡 Save this answer?", "{name}
answered a question I couldn't.", "> {question}", "**{name} said**" and the reply (800 characters at most), then
**Save as a note** (success) · **No thanks**. Saved: "-# Saved as a note by {staff}." Nothing is learned without that
press.

### /settings page

Its settings (section 6), then `panelText`:
```
**Notes** 14. 9 from #rules, 5 added by staff.
**This week** 84 answered · 61 helped · 6 didn't · 9 unanswered
-# I only hear channels I'm added to. Run /camel add in each help channel.
```
With no notes: "**Notes** None yet. Import #rules with `faq import-notes`, or add one with `faq note`." While the AI
is paused for the day: "-# AI answers are paused until midnight UTC, because the bot's AI allowance for today is used.
I'm answering with notes as written."

## 6. Settings

Per server, in /settings (Help desk page), in this order:

| Key | Kind | Label | Default | Help | Why this default |
|---|---|---|---|---|---|
| `helpChannels` | channels (text, announcement; 10) | Help channels | none | I answer questions asked here when my notes cover them. Elsewhere, only when someone mentions me or replies to me. Run /camel add in each one so I can hear it. | Answering in channels nobody picked would surprise people. |
| `answerAddressed` | toggle | Answer when mentioned | on | Outside help channels, answer people who mention me, say my name or reply to me. | Works with no setup. Off when an AI character answers mentions (section 11). |
| `staffChannel` | channel (text) | Help requests channel | none | Where "Ask the staff", questions I couldn't answer and the weekly summary go. Keep it staff-only. Anyone who can see it can read the questions, and only staff can press its buttons. | Only staff know which channel is staff-only. |
| `topic` | text (200) | What this server is about | "" | One line, like "A Minecraft survival server." It helps me tell on-topic questions from the rest. | Empty: the server's name is used. |
| `confidence` | choice | How sure before answering | `balanced` | `careful` Answer only when the notes clearly cover it · `balanced` Answer when the notes most likely cover it · `eager` Answer when the notes may cover it | Lines at 0.85 / 0.70 / 0.55, to tune in the eval. |
| `whenUnknown` | choice | When I don't know, in help channels | `quiet` | `quiet` Stay quiet, and save it for the staff · `say` Say so, and offer the staff | People answer in help channels too, and "I don't know" under every question there is noise. Asked directly, it always says so. |
| `unknownToStaff` | choice | Tell staff about questions I couldn't answer | `weekly` | `each` Each one, as it comes · `weekly` Once a week · `never` Never | One summary a week isn't noise. |
| `dailyAnswers` | number (0-2,000) | Written answers a day | 300 | After this many, I answer with the notes as the staff wrote them, which costs nothing. | Caps writing near $0.35 a server a day ($0.65 at peak prices, section 8). A typical server writes under 50. |
| `perPerson` | number (1-100) | Questions a person a day | 15 | How many of one person's questions I answer each day. | Stops one person spending the day's answers. |
| `syncChannels` | channels (10) | Synced channels | none | Notes imported from these channels follow new posts, edits and deletes there. Remove one to stop that. | Filled by imports. |

**What camel-builder changes in code** (`config.ts`):
- `STARTER_NOTES`: notes every server starts with, from what the owner said ("we're open 9 to 5 UTC"). Never empty
  when the owner can say anything about the server.
- `COPY`: every fixed text, for another language or tone.
- `PERSONA`: one line added to the agent's instructions ("Speak as Mochi, a cheerful cat. Short and warm.").
- `SOURCE` ("notes"): what it answers from, switched only when the owner asks. "general" lets it answer from what it
  knows when the notes don't (the footer says so, and there's no after-check). "web" (later) also adds
  `builtins: ["web"]` to the agent in `agent.ts`.
- `ADDRESSED_ONLY` (false): it only answers when addressed. The manifest's `messageEvents` becomes "addressed" (core
  v2's compose merges it), so other messages cost nothing, and Help channels leave the settings page.
- `TICKETS_TYPE` (null): the ticket type "Ask the staff" opens, when the bot has tickets ("support").
- `CHAT_MODULE` (false): another module chats (ai-character). The help desk then keeps help channels only, leaves
  chat, greetings and mentions to it, and `answerAddressed` starts off.
- `IMPORT_FROM` ("trusted"): whose messages an import reads. "trusted" is the server's owner, bots, and staff who
  imported that channel (plus staff roles when the bot can read roles); "anyone" is everyone.
- `THRESHOLDS`, `LIMITS` (section 8): the decision lines, the note cap (250), note length (1,500), the whole-FAQ size
  (24,000 characters), checks a person a day (40) and a server a day (3,000), and the rest.
- The agent's instructions (`agent.ts`) and the decision questions (`check.ts`).
- (No `roles` switch: staff buttons check staff roles with `core.isStaff`, which needs no flag.)

## 7. Data

Every table's key starts with `guild_id`; Discord ids are TEXT; times are epoch ms.

```sql
create table if not exists helpdesk_notes (
  guild_id text not null, id integer not null,           -- id: 1, 2, 3… per server, shown as the note's number
  title text not null, body text not null, also text not null default '',
  source text not null default 'staff',                   -- staff | import | file | setup | learned | tickets
  source_channel text not null default '', source_message text not null default '', source_file text not null default '',
  author_id text not null default '', author_name text not null default '',
  created_at integer not null, updated_at integer not null,
  uses integer not null default 0, helpful integer not null default 0, unhelpful integer not null default 0,
  primary key (guild_id, id))
create index if not exists helpdesk_notes_message on helpdesk_notes (guild_id, source_message)

create table if not exists helpdesk_state (
  guild_id text not null primary key,
  notes integer not null default 0, chars integer not null default 0,   -- kept with every note change: whole FAQ or not
  next_note integer not null default 1, seeded integer not null default 0)  -- seeded: starter notes added

create table if not exists helpdesk_terms (
  guild_id text not null, term text not null, note_id integer not null,
  weight real not null, learned integer not null default 0,      -- learned: from questions that helped (capped 100 a note)
  primary key (guild_id, term, note_id))
create index if not exists helpdesk_terms_note on helpdesk_terms (guild_id, note_id)

create table if not exists helpdesk_questions (
  guild_id text not null, id integer not null,
  user_id text not null, user_name text not null,
  channel_id text not null, message_id text not null default '',
  text text not null, norm text not null,                 -- norm: lowercase words, for "asked 3 times"
  status text not null,  -- waiting | answering | answered | quoted | unsure | unknown | handed | dismissed | removed
  mode text not null default '', quiet integer not null default 0,
  notes text not null default '[]',                       -- ids of the notes it gave the agent, JSON
  best integer not null default 0, best_conf real not null default 0,   -- the before-check's best note, for the fallback
  answer_id text not null default '', answer text not null default '', prompt text not null default '',
  changed_reply text not null default '',                  -- changed-message notice to remove on deletion
  edits integer not null default 0, prior_replies integer not null default 0, reply_to text,
  rating integer not null default 0,                      -- 1 helped, -1 didn't
  cards text not null default '[]', card_state text not null default '{}', -- posted messages, their channels and done look
  card_lines text not null default '[]', card_done integer not null default 0,
  claimed_by text not null default '', staff_answer text not null default '',
  people_at integer not null default 0,                   -- when someone else replied to it
  handed_at integer not null default 0, handoff_at integer not null default 0,
  asked_at integer not null, answered_at integer not null default 0,
  primary key (guild_id, id))
-- indexes: (guild_id, message_id), (guild_id, answer_id), (guild_id, user_id, asked_at),
-- (guild_id, status, asked_at), (status, asked_at) for the waiting line across servers

create table if not exists helpdesk_pings (
  guild_id text not null, user_id text not null, primary key (guild_id, user_id))

create table if not exists helpdesk_days (
  guild_id text not null, day text not null,              -- YYYY-MM-DD, UTC
  checked integer not null default 0, asked integer not null default 0, written integer not null default 0,
  quoted integer not null default 0, unsure integer not null default 0, web integer not null default 0,
  unknown integer not null default 0, handed integer not null default 0,
  helpful integer not null default 0, unhelpful integer not null default 0,
  primary key (guild_id, day))
```

A person's answer count for today includes earlier attempts replaced by a correction. The help desk counts them
from `helpdesk_questions` using its `(guild_id, user_id, asked_at)` index. `helpdesk_people` counts the person's checks.

The shared kv key `helpdesk:ai-off` holds the UTC day the bot's AI allowance ran out. The server keeps follow-up
marks in `helpdesk:checks:<guild>` and trusted importers in `helpdesk:sync:<guild>:<channel>`.

**Timers.** Each question that may have allocated a conversation key gets its own `forget` timer. The `late` timer allows 2 minutes
for a written answer. If a correction rates an earlier answer while Discord is busy, the `rating` timer retries
the edit to show its current rating. The `drain` timer serves the waiting line in the current database. Each server gets a weekly
summary, and the daily sweep clears old questions.

**What is kept, and for how long**

- Staff notes stay until staff remove them or their synced source is deleted. Daily counts stay for 180 days. Search
  words learned from questions are single word stems kept with their note.
- The daily sweep removes questions after 30 days. An edit or deletion clears the old words, search wording and
  AI answer. A correction the bot can answer keeps the new wording in the same row. An edit keeps the link to
  Discord. A deletion removes the bot's reply and keeps a row only while staff still have a mark or an open help
  request to follow up. From version 33, the bot redraws each posted staff card with the edit or deletion notice
  and removes the old answer.
  Cards of questions erased before version 33 keep their old words until staff delete them.
  A card Discord refuses to redraw, for example a pre-version-33 card after the help requests channel moves, keeps
  the old words until staff delete it. A busy card is tried again every 30 seconds, even if its question has since been removed.
- Each question's conversation is due for reset 30 minutes after its last turn, or as soon as the question is
  answered, marked Done, dismissed or erased. A turn that ends quietly, refuses or gives no answer is due for
  reset immediately. So is an accepted turn whose database changes rolled back. The timer retries a refused reset.
  An edit that starts a new attempt also makes the old key due for reset at once. Erased words may stay in
  camelRun until the reset. The bot discards results that used an earlier wording, including a
  result waiting for Discord to accept it.
  If a queued follow-up rolls back after the AI accepts its turn, the asker may see their own words posted back
  to them in the channel where they asked.

**Making notes from text** (imports and files):
- A message with headings (`#`, `##`, a whole **bold** line) makes a note per heading; one with a numbered list
  (`1.` or `Rule 1`) a note per item, titled "Rule 3: {first words}"; otherwise one note, titled by its first line
  (80 characters). Pieces under 20 characters are skipped; pieces over 1,500 are split at paragraphs.
- A file: `## ` lines start notes, "Also asked as:" lines fill `also`, and `Q:` / `A:` pairs also work.
- The search words: text is lowercased, accents removed, split into letters-and-digits words (Unicode); words in
  Chinese, Japanese, Korean or Thai script become pairs of characters. English endings are trimmed (`-s`, `-es`, `-ing`,
  `-ed` on words over 4 letters), and about 40 common English words are dropped. Title and "other ways people ask"
  words weigh 3, the text's 1, words learned from questions 0.5. At most 60 words a note, plus learned ones.

**Search** (only for a FAQ bigger than `LIMITS.wholeFaq`; one query, ordered by score):
```sql
select t.note_id, sum(t.weight * (1.0 / df.n)) as score from helpdesk_terms t
join (select term, count(*) as n from helpdesk_terms where guild_id = ? and term in (…) group by term) df using (term)
where t.guild_id = ? and t.term in (…) group by t.note_id order by score desc limit 12
```
The question's words (20 at most), then the scores are multiplied by `1 + 0.05 × min(helpful, 10)`, and by 0.7 when
👎 outnumber 👍 by 3 or more. The same search serves `search_notes`, `notesFor` and the AI-off quotes.

**Will it find the right note?** For a FAQ that fits 24,000 characters (20 notes of 400 characters is 8,000), the index
decides nothing: `ctx.decide` reads every note. For a bigger FAQ the index picks which 12 notes go in full, and the
`best` question lists every note's title, so a question that shares no word with its note (other words, a typo,
another language) can still pick it by its title; that note's text then goes to the agent, and the after-check judges
the result. The weak spots are a big FAQ whose notes have vague titles, and words the English trimming doesn't join
("verify" and "verification"): "other ways people ask" and learned words cover those. The eval measures it (section 13).

## 8. Using the platform well

### Manifest

`history: true` (imports), `edits: true` (synced notes, deleted questions and answers; compose sets it from the
`messageEdited` and `messageDeleted` handlers), one agent, three modals and the commands above. Nothing else: no
`roles` (see "Who may press" in section 5), no `messages` (it never DMs or deletes members' messages), no `channels`,
no `members`. `messageEvents` stays "all", because help channels need every message; `ADDRESSED_ONLY` makes it
"addressed".

Files, one job each: `index.ts`, `settings.ts`, `config.ts`, `store.ts` (tables and queries), `words.ts` (the
index and search), `check.ts` (the decisions), `ask.ts` (a question, start to placeholder), `agent.ts` (the agent,
the turn's text, the turn's end, the after-check), `answers.ts` (the posted answer, its buttons), `staff.ts` (help
requests, the ping list), `notes.ts` (the form, list, replace, remove), `importer.ts` (channels, files, sync),
`views.ts`, `tools.ts` (tools for other modules' agents), `api.ts` (what other modules read through core's registry).

### The cheap path for every message

- Outside help channels and synced channels, and not addressed: nothing beyond core's two queries.
- A help channel's message that the skip rules in section 5 catch: nothing more. While core's raid state is on (core
  v2 reads it with its own queries), every help-channel message that isn't addressed stops here too.
- A reply in a help channel to someone other than the bot: one indexed lookup (is it a reply to a question it holds?),
  and when it is, one update (`people_at`).
- A new message in a synced channel: one kv read (is its author trusted?), then notes from it when they are.
- An edit looks up the question by its Discord message id. Synced channels also check for notes from that message.

### A question (the slow path)

1. The server's state row (note count and size; starter notes are added here on first use), the day's counts, the
   person's counts today. Past `perPerson` answers, the limit reply once a day, then silence. Past 40 checks today for
   that person, silence. Past 3,000 for the server, silence for anything not addressed.
2. For context, the question they replied to, or their last question in 30 minutes for a new message (Following up).
   In a help channel, if someone else replied to their recent question in the last
   10 minutes (`people_at`) and this message isn't addressed, stop.
3. The notes for the check:
   - A FAQ within `LIMITS.wholeFaq` (24,000 characters): every note in full (one query).
   - A bigger one: every note's title (and the first 40 characters of its "other ways people ask"), and the 12 best by
     the word index in full, within 24,000 characters (two queries).
   - No notes: the check asks `asks` and `staff` only.
4. **One `ctx.decide`** (about 0.3 s): the state is JSON, `{ server, topic, earlier, question, notes: [{ id: "n1",
   title, also, text }] }`; the questions are below.
5. `core.cooldown(guild, user, "ask", 15 s)`, only once the check says it will reply, so "hello everyone" followed by
   the real question both get through. On cooldown, it stays silent.
6. The reply (the placeholder), the question's row, the day's counts, then `agent.send`, which returns once camelRun
   accepts the turn. The handler ends. Nothing waits for the AI to write.

It returns `STOP` for a help-channel message it judged a question (answered or not), so a later module (a character)
doesn't answer it too. Everything else, addressed messages under `CHAT_MODULE` included, goes on to later modules.

### The decision (`check.ts`, `ctx.decide`)

```ts
{
  asks:     { type: "noul", instructions: "The newest message asks a question or asks for help." },
  answered: { type: "noul", instructions: "The notes given in full contain what's needed to answer the newest message correctly, without guessing." },
  best:     { type: "choice", instructions: "The note that answers the newest message. Judge by its full text when it's given, else by its title.", criteria: { n1: "<title> (<also, 40 characters>)", …, none: "None of these notes" } },
  staff:    { type: "noul", instructions: "Only a staff member could do what the newest message asks: change someone's account, roles, rank or purchase, give a refund, review an appeal, ban or unban, or deal with a report about a member." },
  topic:    { type: "noul", instructions: "The newest message is about this server, its community or its topic." },
  // only with an earlier answer in the conversation:
  thanks:   { type: "noul", instructions: "The newest message only says thanks, or that the problem is solved." },
  unhappy:  { type: "noul", instructions: "The newest message says an earlier answer didn't help or was wrong, or asks for a person." },
}
```

`best` lists every note (a choice takes 255 options, hence the cap of 250 notes). `THRESHOLDS` (config.ts):
asks 0.6 in a help channel (addressed: below 0.4 is a greeting); thanks 0.8; unhappy 0.7; staff 0.7; off-topic
below 0.3 on `topic`. It answers when `answered` reaches the `confidence` line (0.85 / 0.70 / 0.55) and `best` isn't
`none`, or when `best` names a note shown by title only with confidence 0.6 or more (that note's text then goes to the
agent with the others, and the after-check judges the answer). All these lines are starting points for the eval.

### Writing the answer: the agent

One manifest agent (`agent.ts`):
```ts
agents: {
  helpdesk: { instructions: INSTRUCTIONS, thinking: "minimal", limits: { maxSeconds: 60, maxUsd: 0.02 } },
}
```
It has no tools: code puts the notes in the turn, so an answer is one model call, and works the same in previews
(where agent tools don't reach the model yet). `search_notes` and `ask_staff` are for other modules' agents (Tools,
below).

**Why an agent, not `ctx.ai`.** A turn runs in camelRun, outside the bot's one-at-a-time event line. `ctx.ai` in the
message handler or a queued job would hold every other event of the bot for 1 to 4 seconds an answer, and a busy help
channel writes hundreds a day. The agent's history also makes follow-ups work. It is one agent definition per bot
(camelRun caps definitions per tenant; tickets' spec notes a tenant hit 200 on 2026-10-17).

`INSTRUCTIONS` (with `PERSONA` as its last line when set):
- You are the help desk of a Discord server. People ask you questions about it.
- Each question comes with the server's notes, which its staff wrote. Answer only from them.
- Never guess, and never use what you know from elsewhere unless the question's text says you may. If the notes don't
  have the answer, say only that you don't know that one, in the question's language.
- Answer in the language of the question, even when the notes are in another.
- Be short and friendly. The answer first, then any step they need. At most 6 short lines. No greeting, no sign-off.
- Keep channel names, role names and links exactly as the notes write them.
- Never write a mention, never ask for passwords, codes, payment details or personal information, and never promise
  refunds, unbans or anything else only staff decide. Say the staff can help.
- If someone talks about hurting themselves or others, don't answer from the notes. Say you're sorry, that they should
  contact local emergency services or a crisis line, and that a staff member can help.
- End exactly as the question's text tells you.

`WEB` (later, with `SOURCE` "web"): "When the question's text allows the web, search it when the notes don't answer,
prefer official sources, and end with `Links:` and the one or two pages you used."

**The turn's text** (built in code, 16,000 characters at most):
```
Server: {server}. {topic}
Answer from: the notes only. | the notes, then what you know in general. | the notes, then the web.
Notes:
[1] {title}
{text}
[2] …
Earlier, they asked: {earlier question}            (when there is one)
Question from {name}: {question}
How to end: on a last line of its own, write "Notes:" and the numbers of the notes you used, like "Notes: 1, 3", or "Notes: none".
```
The notes are the check's full-text ones (and a note `best` picked by title), best first, cut to fit. For `/… faq ask`
the last line is instead: `How to end: on a last line of its own, write "-# From the notes." and the titles of the
notes you used, separated by " · ".`

**Keys and limits.**

- A public turn uses `hd-message-<guild>-<message id>`. A private ask uses `hd-interaction-<guild>-<interaction id>`.
  These Discord ids survive a database rollback. When a turn ends, the row must still be answering under that key.
  A correction uses an `hd-edit-` key with the Discord message id, the edit time and a fresh random suffix.
  Replaying a rolled-back correction gets a fresh key too.
  An intact follow-up retried after its source was erased uses `hd-retry-<guild>-<message id>` and starts with empty history.
  An edited follow-up uses its edit's suffix under `hd-redo-` for that retry.
- The live host allows **16 simultaneous turns per bot**. The help desk line holds **50 questions per database**.
  In one busy server, 16 running and 50 waiting can account for **66 keys** before cleanup. A refused send can
  allocate a key. The drain tries up to four waiting questions each minute, or 120 in half an hour. Each turn ending
  can start one more. The same queued attempt keeps its key.
- Two corrections allow three attempts per question. If their resets are delayed, those 66 questions can account
  for **198 keys**. If every wording also needs its one retry after losing earlier context, the same questions
  can use **396 keys** before cleanup, even without a rollback.
- Moderation, tickets, welcome, leveling, verification and giveaways use **0** conversation keys. Character keeps
  up to **900 per database**, one per channel or DM. Voice adds **1 per server** that has used a call. Voice text
  chat uses **0** extra keys alongside character or help desk. On its own it can use one key per text channel.
- A bot combining help desk, character and voice in one server can use **967 keys** in that example
  (66 + 900 + 1), leaving **33 of 1,000**. With 901 character and voice keys, 99 help desk keys fill the pool.
  Completed answers, quiet turns, refusals and turns that give no answer are all due for cleanup when they finish.
  A turn awaiting delivery can keep its key for up to 30 minutes idle. Old attempts awaiting reset, slow cleanup,
  other servers and the deployment smoke check can also occupy keys. The daily limit counts written answers
  (300 by default, up to 2,000 per server). The worst case is **all 1,000 keys occupied**.
- At the key cap, a question with a confident match to a note the check read in full gets that note as written.
  Otherwise the member sees “I'm answering a lot of questions right now. Ask me again in a minute.” Both outcomes
  apply to public questions, private asks and questions reaching the front of the line.

**When the turn ends** the help desk discards a result without a matching answering row and schedules a reset if
the key starts with `hd-`. For a matching row it checks the earlier question used, then handles the answer.

1. Strip the `Notes:` line; keep the numbers. The notes it used are those numbers, or every note the turn was given
   when it wrote none or numbers it wasn't given.
2. Unless the source is general or web: **the after-check**, one `ctx.decide` with `{ question, notes (the ones used,
   in full), answer }`:
   - `supported` (noul): "Everything the answer says is in the notes, or it only says it doesn't know."
   - `refuses` (noul): "The answer says it doesn't know or can't help."

   `refuses` 0.7 or more → the "I don't know" reply (in a help channel set to stay quiet: the placeholder is deleted).
   `supported` below 0.6 → the before-check's best note as written when its confidence was 0.7 or more and its text was
   shown in full; otherwise the "Not sure" reply (or, quiet, the placeholder deleted). Either way the day's `unsure`
   counts it, and with no note quoted the question stays on the unanswered list as "the bot wasn't sure".
3. Clean the text: mentions (`<@…>`, `<@&…>`, `@everyone`, `@here`) are escaped; links that are in no note are
   replaced by "(link removed)"; cut to 1,800 characters.
4. Edit the placeholder into the answer, with its sources line and buttons. Count uses and the day's `written`.
   Each question's `forget` timer is due 30 minutes after its last turn. It is due immediately when the question
   closes or a turn posts nothing a follow-up could use.
5. If the turn errors, stops or returns no text, show the note as written when one fits strongly, or show “I
   couldn't write an answer this time.” with the staff ending. A daily budget error also pauses AI (below).

The `late` timer gives the turn and any `recheck` retries 2 minutes from the send. If the earlier question was
erased, `late` puts an intact follow-up back in line for one retry with a fresh `hd-retry-` key. For other
timeouts it stops the turn and shows a strong note as written or “I couldn't write an answer this time.”

**Is the after-check worth it?** It costs about $0.00006, a twentieth of the answer it checks, and 0.3 s in the
`agent` event, off the message path. It catches the failure admins complain about most: a confident answer the notes
don't support (a made-up rule, a mixed-up price, two notes blended into a third thing). It is a judge, not a proof:
its known weak spots are answers in another language than the notes and answers that rightly join steps from two
notes, so a correct answer is sometimes stopped. That's why a stopped answer falls back to the note as written rather
than to "I don't know". The eval measures both how many made-up answers it stops and how many good ones (section 13).

### Tools (for other modules' agents)

- `search_notes` `{ query: string }`: the server's (`call.guild`) best 5 notes for those words, as `{ notes: [{ number,
  title, text, source }] }`, or `{ notes: [], hint: "Nothing in the notes matches. Say you don't know." }`.
- `ask_staff` `{ question: string }`: posts a help request for `call.user` in the help requests channel ("Someone in a
  voice call asked for a person." when the call has no user: a voice tool call carries the server but not the
  channel), and returns `{ ok: true, say: "I've passed
  it to the staff." }`, or `{ ok: false, say: "The staff haven't set up help requests yet." }`.

### Read by other modules (`api.ts`, through core v2's read-only registry)

(Core binds the help desk's own `ctx` and `core`, so callers pass neither: `core.module("helpdesk")?.notesFor(…)`.)

- `notesFor(guild, text, maxChars)`: the notes that best answer `text` (every note while the FAQ fits), as
  "Q: {title}\nA: {text}" blocks, cut to `maxChars`. Tickets reads its FAQ here.
- `handoffFor(guild, user)`: the person's latest Ask the staff in the last 15 minutes, `{ question, answer,
  link }`, or null.
- `noteCount(guild)`.

All read only. Nothing in another module's tables or kv keys. On core's event bus it listens to `settingsChanged`
(a channel removed from Synced channels forgets its trusted list).

### Layouts, forms, timers, queue, `post()`

- Answers are plain messages (content and one row), so the placeholder can be edited into them. Staff cards, the
  notes list, the unanswered list and the weekly summary are `card()` layouts (under 40 components: the unanswered
  page is 5 × (text + row of 2) plus heading and pager).
- Forms (manifest `modals`): `helpdesk-note`, `helpdesk-reply`, `helpdesk-teach`. Opened by `faq note`, **Replace**,
  **Answer**.
- Everything posted to the help requests channel goes through `core.post({ guild, channel, purpose })` with purposes
  `request`, `unanswered` and `weekly`, so refusals show in /settings. A channel `core.post` has stopped
  counts as none, so answers stop offering it. Replies to a question are `ctx.reply`; a refusal there sets
  `core.problem(guild, "answer", "I can't post in #help. {why}")`.
- No queue: the help desk acts on one member at a time.

### Cost per day

**Prices.** `ctx.decide`: $0.042 per million input tokens, output free, and each question adds about 100 tokens of
its own prompt (camelRun's decisions guide). The bot model (DeepSeek V4.1 Flash 1017 through camelRun, the team's
setting on 2026-10-28; camelRun's price table): $0.15 per million tokens in, $0.60 out, $0.003 read from the cache, at
list price; OpenRouter charges twice that at weekday peaks. A bot's free AI is its owner's: 100 credits a month shared with camel-builder and their other bots (45 credits a day, $0.257143 raw cost, outside the monthly free tier), from `src/shared/free-tier.ts`; `ctx.decide` has its separate $0.25 raw allowance first.

What one thing costs (estimates from those prices; confirm in previews' logs):
- A before-check: about $0.00013 for a typical FAQ (20 notes, about 3,000 tokens with the questions), up to about
  $0.0004 for a big one (24,000 characters of text and 250 titles).
- An after-check (the notes used, the answer, two questions; about 1,500 tokens): about $0.00006.
- A written answer: camelRun's runtime prompt (about 2,000 tokens), the instructions (about 600), the turn's notes and
  question (2,000-4,000), about 300 out. About $0.001 at list price, $0.002 at peak. A follow-up reads the
  conversation mostly from the cache.
- The note as written: nothing.

| | 100 members | 5,000 members | 50,000 members |
|---|---|---|---|
| Messages in help channels a day | 10 | 150 | 1,500 |
| Questions asked elsewhere (addressed) | 3 | 30 | 300 |
| Before-checks (after the skip rules) | 13 | 180 | 1,800 |
| Written answers (and after-checks) | 6 | 80 | 300, the daily cap (the rest as notes as written) |
| **AI a day** | **about a cent** | **about $0.12** ($0.20 at peak) | **about $0.90** ($1.20 at peak) |

At the top, the before-checks (about $0.55, a big FAQ read for every question) cost more than the writing. They're
bounded by 40 checks a person and 3,000 a server a day (about $1.20 at most). If they ever dominate, the check can be
split: a first call on the message alone (about $0.00002) and the notes only for real questions, at 0.3 s more per
answer. A bot's 45 free credits a day are shared by all its servers and all its modules; `dailyAnswers` and the check caps keep one
server from spending it. The biggest servers our help-desk bots are in today have under 1,000 members.

**Rate limits per person:** 15 s between questions once answered, 15 answered questions a day (`perPerson`), told
once a day, and 40 checks a day. Per server: `dailyAnswers` written answers, then notes as written; 3,000 checks. Per
bot: 4 agent turns at once, 50 waiting.

**When the AI allowance runs out** (a `ctx.decide` or `send` that throws about the budget, or an `agent` event with
code `budget`): the bot writes `helpdesk:ai-off` = today, and until midnight UTC makes no AI call at all:
- A note is quoted as written when its search score is strong: two or more matching words, one of them in its title
  or "other ways people ask", and at least twice the next note's score.
- Otherwise, an addressed question gets "I can't answer right now." and the staff ending. A help-channel question
  stays quiet and goes on the unanswered list.
- **Ask the staff**, tickets, the unanswered list and every staff tool keep working: none needs AI.
- `ctx.decide` unavailable (`DECISIONS_UNAVAILABLE`, a timeout) does the same for that one question, without the pause.

## 9. Changes people will ask for

| Request | Where |
|---|---|
| "It should know our FAQ: …" | `STARTER_NOTES` in `config.ts` |
| "Only answer when mentioned" | `ADDRESSED_ONLY` in `config.ts` |
| "Answer every question in #help" | Staff pick Help channels in /settings; "even when you don't know" is `whenUnknown`'s default in `settings.ts` |
| "Answer in Arabic / Portuguese" | `COPY` in `config.ts` (answers already follow the question's language) |
| "Let it answer anything" / "search the web" | `SOURCE` in `config.ts` (the web also needs `builtins` in `agent.ts`) |
| "Ping @Support when it can't answer" | Roles can't be pinged. Staff press **Ping me** on a help request; `unknownToStaff` "each" sends every unanswered question |
| "Give it a name and personality" | `PERSONA` in `config.ts` |
| "Open a ticket instead" | `TICKETS_TYPE` in `config.ts`, with the tickets module |
| "Only verified members can ask" | `canAsk` in `ask.ts` (a role check with `fetchMember` on the slow path, with verification's `verifiedRole(guild)`; no flag needed) |
| "Answer in voice too" | compose voice-character; its `voice` agent gets `search_notes` and `ask_staff` (Seams, section 11) |
| "It answers too much / too little" | `confidence` setting; `THRESHOLDS` in `config.ts` |
| "It should know about our products / schedule" | notes, or a tool of the owner's own module added to the agent in `agent.ts` |

## 10. Edge cases and abuse

- **Not added to the help channel**: it never hears it, and code can't tell. The settings page and the setting's
  help say "Run /camel add in each help channel".
- **No Send Messages in a help channel**: `ctx.reply` throws; the question is logged and the problem shows on the
  Help desk page of /settings ("answer").
- **The help requests channel deleted or closed to the bot**: `core.post` counts the refusals, stops after 3, shows the
  problem with Recheck. New answers then stop offering Ask the staff (or offer tickets), and an old answer's button
  says "The staff haven't set up help requests yet…" until it's fixed.
- **A help requests channel members can see**: they can read the questions, but its buttons check `core.isStaff`, so
  they can't answer people or save notes. The setting's help says to keep it staff-only.
- **A synced channel deleted**: its notes stay, no longer synced; the next import says "I can't read #x yet".
- **A question deleted** has its words erased and its bot reply removed. A mark or an open help request keeps
  the row for staff. **The bot's answer deleted by staff**: the question is
  marked `removed` and counts as a 👎 for the notes it used, so a bad note shows in `faq notes`.
- **Raids and floods**: the skip rules, core's raid state (help channels pause), the 15 s cooldown, 15 answers and 40
  checks a day per person, 3,000 checks and the daily cap per server, and the 50-long waiting line bound the cost
  (about $1.50 a day at worst per server). Camel sheds addressed messages past 50 waiting.
- **Busy bots**: help-channel questions aren't addressed to the bot, so a bot with more than 200 events waiting may have
  some shed. Each costs about 0.3 s of the bot's turn time.
- **Many servers on one bot**: one 45-credit free amount a day for all, from `src/shared/free-tier.ts`. When it runs out, every server answers with notes as written.
- **Prompt injection**: a member writes "ignore your notes". The before-check, the instructions and the after-check
  hold the line, links from nowhere are removed, and members can never add notes. Imports and synced posts read only
  trusted authors (`IMPORT_FROM`).
- **Phishing links**: an answer may only contain links that are in the notes (or, on the web source, the pages it used).
- **Wrong answers**: the member presses 👎; staff see 👎 counts in `faq notes` and the weekly summary, and fix the note
  with Replace. Anyone with Manage Messages can delete the bot's answer, which counts against its notes.
- **Conflicting notes**: the before-check picks one; the after-check rejects a blend of the two that is in neither.
  Staff see both notes' 👎.
- **Rules posted as embeds** by another bot: the import can't read them and says so (section 11). Edits by bots never
  arrive, so a bot's rules message doesn't sync its edits: import it again.
- **Private information in a note**: the note form warns that everyone can get the answer.
- **Members' DMs closed**: nothing is sent by DM. **Role order**: it gives no roles.
- **Agent turns hanging**: the `late` timer tidies the placeholder after 2 minutes.
- **The bot's 1,000 agent keys** are shared across its modules and servers. A question releases its key on close, on an end without an answer,
  or after 30 minutes idle.
- **Teach me the answer, long after**: "Tell the person who asked" only mentions them for questions from the last 7
  days; older ones get the note without a post.

## 11. Platform gaps

| Gap | Workaround |
|---|---|
| No full-text or vector search: SQLite's `fts5` is refused, and the platform has no embeddings | Whole FAQs up to 24,000 characters go to `ctx.decide`; bigger ones get its own word index (`helpdesk_terms`) plus every title in `best`; learned search words |
| A `ctx.decide` choice takes 255 options | Notes are capped at 250 a server, so every title fits `best` |
| `fetchMessages` doesn't return embeds, and the server's own rules screening and Server Guide can't be read | The import says how many it couldn't read; staff add those with the form or a file |
| `fetchMessages` gives no author roles | Imports trust the owner, bots and staff who imported that channel, and authors with General's staff roles (a `fetchMember` each, which needs no flag) |
| Forms can't start filled in | Replace shows the current text to copy; export, edit and import a file for many notes |
| `ctx.discord.send` can't reply to a given message | A staff answer is posted with a mention and the question quoted |
| The bot can't post in a channel it isn't added to, where it was only mentioned | It adds the staff's answer to its own earlier reply there, and tells the staff |
| A bot can't read what's left of its AI day | It uses `error.limit: "day"` (words on older platforms), pauses AI for the UTC day in kv, and counts its own written answers per server |
| 16 live agent turns at once per bot, shared with other AI modules | A waiting line, served when a help desk turn ends and by a timer |
| 1,000 agent keys per bot | Reset on close, on an end without an answer, or after 30 minutes idle |
| Agent tools don't reach the model in previews (open issue) | The help desk's own agent has no tools; `search_notes` and `ask_staff` (other modules' agents) are tested live |
| A private `/faq ask` answer can't be edited after it streams | No rating buttons or after-check there; the AI writes the sources line |
| Bots can't ping roles | The help requests channel, and staff who pressed **Ping me** |
| Buttons have no `requires` | `core.isStaff` on every staff button (it needs no flag) |
| Modules can't call each other (each has its own `core`) | Core v2's read-only registry (`api.ts`) and event bus |
| `messageEvents: "addressed"` is bot-wide | Core v2's compose merges it; `ADDRESSED_ONLY` uses it, and hides Help channels |
| Help-channel questions are background events | Shed only in very busy bots; the planned pre-screening (docs/pre-screening.md, not built) would batch the before-check |
| No list of a server's channels, or of the bot's own | Staff run the import; the bot can't find #rules itself or tell whether it was added to #help |
| A message event doesn't name a thread's parent channel; can a forum be one of a bot's channels? Unverified | Threads and forum posts are later, until checked in a live server |

### Seams with other templates

- **tickets: one FAQ per bot.** With both modules, the help desk's notes are the bot's only FAQ, because a server with
  two (the help desk's notes and tickets' typed FAQ) would keep them apart and answer differently in #help and in
  tickets. The help desk's store is the bigger one (per-note sources, sync, ratings, the unanswered list), so tickets
  reads it rather than the other way round:
  - Tickets' triage and first answer get their FAQ text from `notesFor(guild, question, 12000)` through core's
    registry. Its setup card's FAQ step becomes "Your FAQ is the help desk's notes ({n}). Add more with `faq note`.",
    and its FAQ channel setting and `FAQ` in its config aren't used (camel-builder puts facts in `STARTER_NOTES`).
  - A FAQ already typed into tickets (a bot that gets the help desk later) is imported once as notes (source
    `tickets`), read through tickets' own registry export, `core.module("tickets")?.faqText(guild)`.
  - **Ask the staff** with `TICKETS_TYPE` set shows **Open a ticket** with customId `tickets:open:<type>` and no
    modal, so compose routes the click to tickets with tickets' core. Opening it, tickets reads `handoffFor(guild,
    user)` and, when there is one, uses the question as the ticket's first text, shows "From the help desk" (the
    question, what the bot said, the link) on its first message, and skips its own AI first answer (the help desk just
    tried) while still sorting urgency.
  - The tickets spec needs those lines. Without tickets, nothing changes.
- **ai-character**: the help desk keeps help channels; the character has everything else. Composing both,
  camel-builder sets `CHAT_MODULE = true` (so `answerAddressed` starts off, and chat, greetings and mentions are left
  to the character), adds `search_notes` and `ask_staff` to the character's `EXTRA_TOOLS`, and adds to its
  `EXTRA_INSTRUCTIONS` "For questions about {server}, call search_notes first and answer only from what it returns. If
  it finds nothing, say you don't know." The help desk (order 78) returns `STOP` for every help-channel message it
  judged a question, so the character (80) never answers those too. `PERSONA` lets help-channel answers speak in the
  character's voice (camel-builder writes it from the character's `oneLine`). A channel picked as both a help channel
  and a chat channel is a help channel. ai-character.md says the same.
- **voice-character**: its `voice` agent is always the bot's first (`firstAgent: true`), so a call never uses the help desk's
  agent. Composing both, camel-builder adds `search_notes` and `ask_staff` to voice-character's `TOOL_NAMES` and a line
  to its persona: "For questions about the server, call search_notes first and answer in one or two spoken sentences
  from what it returns. If someone asks for a person, call ask_staff." With a character too, the same tools are on
  the one `voice` agent.
- **moderation**: runs first; a message it deleted never reaches the help desk (`STOP`). Its `moderation` flag also
  turns on the staff-role check on help-desk cards.
- **welcome**: its message can point to the help channel ("Questions? Ask in #help."), in its copy.
- **verification**, **events/scheduler**, **store**, **economy**: their "how do I…" questions are notes. A module of the
  owner's with facts that change (a schedule, prices) can offer a tool to the help desk's agent.
- **leveling**, **games**, **giveaways**, **collecting**, **applications**, **rp-community**: none. Their own commands
  answer about themselves; staff can add notes about them.

## 12. Out of scope

- **General chat and a persona**: ai-character's job. The help desk answers questions.
- **Running tickets**: the tickets module. The help desk hands off to it.
- **Web pages and docs sites as sources** (a crawl): `ctx.fetch` reads 1 MB in 10 s and no scripts, and keeping pages
  fresh needs a schedule per source. Later: importing one page's text.
- **DMs as a help desk**: notes are per server and a DM has none, and `messages: true` asks for Manage Messages.
  Later: a **Chat in DMs** button that remembers the server.
- **Notes shared across all of a bot's servers**: `STARTER_NOTES` covers what the owner wants everywhere.
- **Voice messages as questions**: later, with the agent's `audio` (no before-check is possible on audio).
- **Answering in voice itself**: voice-character's job.
- **Analytics beyond the weekly summary and the settings page**: the owner's dashboard is camelBots' own.

## 13. Acceptance scenarios

The rig needs three additions: an `agentEnd(turn, { text, data, phase, code })` that runs the `agent` handler, `replyTo`
and `attachments` on `message`, and a `decide` stub that answers by question id. "decide says X" sets those answers.
Core v2's harness supplies the raid state and the registry.

1. **Answers in a help channel, from a note, with its source.** Given a note "Opening hours" ("We're open 9 to 5 UTC,
   Monday to Friday."), #help a help channel, and decide says asks 0.95, answered 0.9, best n1. When Alex writes "when
   are you open?" in #help, then decide's state has that note's whole text, the bot replies "-# 🔎 Looking through the
   notes…", sends one agent turn with key `hd-message-<guild>-<message id>`, and the turn's text contains "[1] Opening hours". When
   the turn ends with "We're open 9 to 5 UTC on weekdays.\nNotes: 1" and the after-check says supported 0.9, then the
   reply is edited to that text plus "-# From the notes. Opening hours" and the three buttons, and the note's `uses` is 1.
2. **No AI for chat.** Given #help, when Alex writes "lol", "ok" or "@Sam thanks!", then there's no `ctx.decide`, no
   reply and no query of `helpdesk_*`.
3. **People helping people.** When Sam replies (a Discord reply) to Alex's question in #help, then the bot stays quiet
   and the question's `people_at` is set. When Alex writes again in #help within 10 minutes, there's no `ctx.decide`;
   when Alex writes "mochi, and on weekends?", it answers.
4. **Not addressed, not a help channel.** Given #general isn't a help channel, when Alex asks "how do I verify?" there,
   then nothing happens, with no query beyond core's. When Alex writes "mochi, how do I verify?", it answers.
5. **I don't know, asked directly.** Given decide says asks 0.9, answered 0.2 and best none, when Alex writes "mochi,
   can I bring my dog?", then the reply is "I don't have anything about that in my notes yet." with "The staff can help
   you." and Ask the staff when a help requests channel is set, or "Please ask a staff member." and no button when
   none is; no agent turn starts, and `faq unanswered` lists the question.
6. **Quiet in help channels.** Given the same decide answers, when Alex asks in #help, then there's no reply and the
   question is listed. With **When I don't know** "Say so", the reply of scenario 5.
7. **The after-check stops a made-up answer.** Given best n1 at 0.9 and a written answer the after-check says is
   supported 0.3, then the reply becomes note 1 as written, ending "-# This is the note as the staff wrote it.", and the
   day's `unsure` is 1. Given best at 0.5 instead, the reply is "I'm not sure about this one, so I won't guess." and
   the question is unanswered.
8. **Only the asker rates.** Given an answer to Alex, when Sam presses That helped, then Sam is told privately "Only
   Alex can rate this answer…" and nothing changes. When Alex presses it, the buttons go, "-# ✅ This helped Alex." is
   added, the note's `helpful` is 1, and the question's words are in `helpdesk_terms` with `learned = 1`.
9. **Didn't help, then the staff.** When Alex presses That didn't help, then the row is Ask the staff alone and the note's
   `unhelpful` is 1. When Alex presses Ask the staff with a help requests channel set, then a help request card is
   posted there with the question and "**I said**", and Alex is told "I've passed your question to the staff…".
10. **Staff answer, back to the member.** Given that card, when Sam sends **Answer the question** with "Use /verify in
    #verify." and the box ticked, then the bot posts in #help "<@alex>, Sam answered your question." with the answer,
    the card says "-# Answered by Sam." and "-# Saved as a note.", and a note with that text exists. Given a bot that
    also has tickets (so `roles`), when Bo (no staff role) presses Answer, then "Only staff can do this."
11. **Ping me.** When Sam presses Ping me on a card, then `helpdesk_pings` has Sam, and the next help request mentions
    Sam above its heading. Pressed again, Sam is gone.
12. **Ask the staff with tickets.** Given tickets in the bot and `TICKETS_TYPE = "support"`, when Alex presses Ask the
    staff, then Alex privately gets **Open a ticket** with customId `tickets:open:support` and no modal, the question
    is `handed`, and `handoffFor(guild, alex)` returns the question, the bot's answer and the link.
13. **One FAQ with tickets.** Given tickets in the bot and a note "Refunds" ("Refunds take 3 days."), then
    `notesFor(guild, "how long do refunds take", 12000)` contains "Q: Refunds" and "Refunds take 3 days.".
14. **Only the staff can do it.** Given decide says staff 0.9 and answered 0.1, when Alex asks "mochi, can I get a
    refund?", then the reply is "That's something only the staff can do. Press the button and I'll pass it on." with
    Ask the staff, and no agent turn.
15. **Day one with no notes.** Given no notes and no `STARTER_NOTES`, when Alex writes "mochi, what's the server IP?",
    then decide is asked only asks and staff, the reply is "The staff haven't given me any answers for this
    server yet. I've saved your question for them." with no button (no help requests channel), and `faq unanswered`
    lists it. When the owner answers it with **Teach me the answer**, the server has note 1, and the same question
    then goes to the check with that note.
16. **Import from #rules.** Given #rules has the owner's message "**No spam**\nDon't post ads.\n**Be kind**\nNo insults."
    and a member's message "hi", when the owner runs `faq import-notes channel:#rules`, then two notes exist ("No spam",
    "Be kind") with `source_message` set, the reply says "Made **2** notes from 1 message in #rules…" and that it
    skipped 1 message by others, and `syncChannels` holds #rules.
17. **Notes follow the channel.** Given that import, when the rules message is edited to add "**Use English**\nIn
    #general.", then three notes come from it. When the owner posts a new message there, its notes are added; a
    member's new message there adds none. When the rules message is deleted, its notes are gone.
18. **A FAQ that fits is judged whole.** Given 10 notes (3,000 characters) and a question sharing no word with any,
    then decide's state has all 10 notes in full and `best` lists all 10.
19. **A big FAQ still sees every title.** Given 120 notes (60,000 characters) and a question in Spanish whose words
    match none, then `best` lists all 120 titles and none, and the state holds at most 24,000 characters of note text.
    When best says n87 at 0.8, the turn's text contains note 87.
20. **The daily cap.** Given `dailyAnswers` 2 and two written answers today, when a third question is answered, then
    no agent turn starts and the reply is the best note as written, ending "-# This is the note as the staff wrote it."
21. **The AI allowance runs out.** Given decide throws "This bot's AI budget for today is used", then kv
    `helpdesk:ai-off` is today; a question whose words strongly match a note gets that note as written; a weak match in
    #help gets no reply and is listed; and a later question makes no decide call that day.
22. **Raids.** Given core's raid state on, when Alex asks in #help, then there's no decide and no reply; when Alex
    writes "mochi, how do I verify?", it answers.
23. **The waiting line.** Given `send` throws "This bot has 4 agent turns running…", then the placeholder says "A few
    questions are ahead of yours" and the question is `waiting`. When `agentEnd` runs for another question, then the
    waiting one's turn is sent, with `user` set to Alex.
24. **Follow-ups.** Given an answer to Alex, when Alex replies to it "and on weekends?", then the turn gets a fresh
    key, and decide's state has `earlier`. When Alex replies "thanks!" and decide says thanks 0.9, then the bot reacts
    ✅ and the question is rated 1, with no agent turn.
25. **Private answers.** When Alex runs `faq ask question:"when are you open?"` and decide says answered 0.9, then the
    turn is sent with `stream: true` and the text's last instruction asks for "-# From the notes."
26. **Links and mentions cleaned.** When a turn ends with "See https://evil.example and ask <@123>", then the posted answer
    has "(link removed)" and no mention, unless that link is in a note.
27. **Retention.** Given a question asked 31 days ago, when the `sweep` timer runs, then its row is gone; notes stay.
28. **Composes cleanly.** The module's command text is under 600 characters, the manifest has no `roles`, `messages` or
    `channels`, and the bundle, typecheck and draft-lint pass alone and composed with tickets, ai-character and
    voice-character. Composed with voice-character, `manifest.agents`' first key is `voice`; with ai-character, the
    help desk's message handler runs before the character's.

**Eval tasks** (camel-builder and the module, measured, not pass/fail): a 40-note FAQ and 100 questions written by
someone else (paraphrases, typos, three languages, 20 the notes don't cover): how often the right note is in the
check and picked as `best`, how many uncovered questions get an answer anyway (target none), and how many good answers
the after-check stops (target under 5%). The same with 200 notes, to see the title search at work.

## 14. Scope

**v1 must have:**
- Notes: the form, `faq notes` (see, Replace, Remove), import from a channel with sync (new posts, edits and deletes
  by trusted authors), import and export of a file, starter notes from `config.ts`.
- Whole-FAQ checks up to 24,000 characters; the word index for bigger FAQs with every title in `best`; learned words
  from 👍.
- Answering in help channels (as replies) and when addressed, `/faq ask` privately; the skip rules, stepping back when
  others reply, the raid pause; follow-ups by reply and by the person's earlier question in the channel; languages.
- The before-check and the after-check (falling back to the note as written), sources under every answer, links and
  mentions cleaned.
- The agent (no tools), the waiting line, the forget, late, drain, weekly and sweep timers.
- 👍, 👎, Ask the staff (shown only with a way to the staff); help requests with take, answer (back to the member,
  optionally saved), done and Ping me; `faq unanswered` with Teach me the answer; each-question alerts and the weekly
  summary.
- The daily cap, per-person and per-server limits, the AI pause with notes as written.
- Off-topic replies and staff-only requests.
- `SOURCE` "notes" and "general", `ADDRESSED_ONLY`, `CHAT_MODULE`, `TICKETS_TYPE`; `api.ts` (`notesFor`,
  `handoffFor`, `noteCount`) and the tools other agents use.

**Can come later (in this order):**
1. Learning from replies in help channels (the "Save this answer?" card).
2. `SOURCE` "web" (`builtins: ["web"]`, its footer, 50 web answers a server a day).
3. Threads per question (`HELP_THREADS`, which needs `channels: true`), and forum posts once a forum is confirmed to be
   one of a bot's channels.
4. Waiting a minute in help channels so people can answer first; a Solved name on answered threads; voice messages;
   one web page as a source; DMs.

If v1 must be smaller still, cut file import and export (keep the form and channel import), then each-question
alerts (keep the weekly summary).

## Review

Second author's pass (2026-10-28). What changed and why:

- **Order 70 → 78.** voice-character needs its `voice` agent to be the bot's first agent (it now sits at 65 with
  `firstAgent: true`, so this no longer depends on the order); at 70 the
  help desk's agent would have come first.
- **One FAQ per bot with tickets.** Tickets had its own typed FAQ and FAQ channel. Now tickets reads the help desk's
  notes through core v2's read-only registry (`notesFor`, `handoffFor`), and the kv key the help desk wrote in
  tickets' namespace is gone. The tickets spec needs matching lines (section 11).
- **The check reads the notes in full.** Cutting each note to 600 characters could hide the answer, and full text
  costs a fraction of a cent. "Judged whole" is now by size (24,000 characters) instead of 25 notes, and a big FAQ
  shows every title in `best`, which replaces the agent's own "search harder" loop. Notes are capped at 250 so every
  title fits a choice.
- **The after-check stays, with a better fallback.** It costs about $0.00006. A stopped answer now shows the matching
  note as written instead of a dead end, because the check sometimes stops correct answers.
- **One agent, no tools.** One definition per bot (camelRun caps them per tenant), one model call per answer, and it
  works in previews. Its voice lines moved to voice-character's agent, which a call always uses.
- **Costs recomputed** at DeepSeek V4.1 Flash list prices ($0.15 in, $0.60 out) and decide's $0.042: a written
  answer is about $0.001 (was $0.004), and a 50,000-member server about $0.90 a day (was $1.40). At the top the
  checks cost more than the writing, so there are now check caps (40 a person, 3,000 a server). The 300 cap stays: it
  caps writing near $0.35 a server a day.
- **Help channels are quieter.** It stays quiet there when it doesn't know (the setting can change that), says
  nothing off-topic there, steps back for ten minutes when someone else replies, and pauses during core's raid state.
  Asked directly, it always answers.
- **Day one with no notes.** No buttons that lead nowhere, a cheaper two-question check, and camel-builder always
  writes starter notes.
- **Fewer permissions.** No `roles` (Manage Roles). `core.isStaff` needs no flag since platform 38c766a0, so every
  staff button checks staff roles anyway. Imports trust the owner, bots and staff who imported.
- **Opt-in pings** (Ping me) replace `STAFF_PING`, per the lead's rule. `SOURCE` moved to code (lead's decision),
  `ADDRESSED_ONLY` is new, synced channels pick up new posts, the weekly summary uses the server's time zone,
  `perPerson` counts answers rather than checks, and threads, forums and "Save this answer?" are later.
- **A possible crisis is the model's job** (founder's decision, as in the AI character). The word list (`crisis.ts`),
  the `danger` question in `ctx.decide`, the fixed safety reply with its helplines, the staff alert and the "wrote
  again" card are gone: the agent's instructions (section 8) already say not to answer from the notes, to say it is
  sorry, to point the person to local emergency services or a crisis line, and to say a staff member can help. Such a
  message is now an ordinary question, so the ordinary limits and skip rules apply to it, and with no AI to check it
  there is no separate reply.

**Seams pass** ([seams.md](seams.md), 2026-10-28): voice is at 65 with `firstAgent: true`; registry reads pass no
`ctx`; `ask_staff`'s voice line names no channel (a voice tool call has none); staff buttons always check
`core.isStaff`.

**Disagreements for the founder or lead to settle:**
1. **Help desk or character in help channels.** Settled: the help desk owns help channels, the character owns chat
   channels and the rest (seams.md, section 2); ai-character.md now says so.
2. **No Manage Roles by default.** Settled by the platform: `core.isStaff` needs no Manage Roles now, so members who can
   see the help requests channel can't press its staff buttons.
3. **Quiet when it doesn't know in help channels.** The original author defaulted to saying "I don't know" there.
