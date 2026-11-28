# Help desk

Answers members' questions from the server's notes (what its staff wrote), says where each answer came from, says
"I don't know" instead of guessing, and puts a person one press away. Questions it couldn't answer wait for staff,
who turn their answers into notes. The full design is docs/templates/ai-helpdesk.md.

## How it works

- **Where it answers.** In Help channels (a setting), the questions its notes answer, as a reply; elsewhere only when
  addressed (a mention, its name first, a reply to it). `faq ask` answers privately anywhere. In a help channel it
  stays quiet about the rest, skips chat (`skipped` in ask.ts), steps back 10 minutes once someone else replies to the
  asker, and pauses during core's raid mode.
- **Threads.** In a help channel's threads, the bot answers only when it's mentioned. The message event doesn't say
  whether a thread is private, and a private thread's questions would otherwise be kept and shown to staff and managers
  who can't see it. An addressed one takes the help channel's path (it's kept for staff when unanswered). Questions
  kept quietly in a thread before this (under the thread's id), or in a channel that's no longer a help channel, are
  left out of every list and count of kept questions (`SHOWN` in store.ts: the page, `faq unanswered`, the weekly
  summary, the /settings lines) and of the page's actions by id, until they're deleted at 30 days.
- **One check before, one after.** `ctx.decide` (check.ts) reads the notes (every note while they fit 24,000
  characters; else the 12 best by the word index, words.ts, and every title) and judges the message: thanks,
  didn't help, not a question, answered by a note, only the staff can do it, off-topic, or unknown. A written answer
  comes from the agent (agent.ts, no tools) after the handler returns; the after-check then judges that everything it
  says is in the notes. Stopped, it shows the best note as written, or "I'm not sure".
- **No AI when it can't.** Past the daily AI answers (AI answers a day), when the bot's AI allowance is
  used (every server's row says `ai_off` for the day, and a server first used later that day starts with it), or when
  decisions are unavailable, it shows a note as written when the words match clearly. The AI service saying it is busy
  is a different thing: nothing is guessed, the asker is told to ask again (a help channel stays quiet), a turn waits
  in line, and an answer the after-check couldn't judge is judged again 30 s later (`recheck`) until its 2-minute
  `late` timer ends it. It never shows an unchecked answer.
- **Safety.** A possible crisis is the model's job: the agent's instructions (agent.ts) say not to answer from the
  notes when someone talks about hurting themselves or others, to say it is sorry, to point them to local emergency
  services or a crisis line, and to say a staff member can help. Code does not check messages for it.
- **A person, one press away.** Ask the staff opens a ticket (with `TICKETS_TYPE` and the tickets module) or posts a
  help request in the Help requests channel. Staff take it, answer it back to the member (and save it as a note), or
  mark it done. Every button there, and on `faq unanswered`'s and `faq notes`' private replies (Answer, Dismiss,
  Replace, Remove, their pages), checks the presser at each press (`staffPress`: a staff role, the server's owner, or
  Manage Server as the press carries it, and on those replies Manage Messages too, which the commands take; never timed
  out), before anything is read, shown or written; so does `faq note`'s own form. The cards' work, `faq unanswered`'s
  Answer and Dismiss and the page's all go through `workQuestion`, which checks the question again on each press.
  Staff may follow up on a finished AI answer. When Answer reaches the person, or Teach tells them, the question
  keeps a delivery receipt in `staff_answer`. If the bot added the answer to its own reply, the answer block is the
  receipt. Marking that question again lets staff track a follow-up in Discord. The page refuses a second Answer
  through the mark. If the member then asks for staff, the new help request has its own Answer.
  Older rows can have a card line as their only record of a direct post. Delivery on those rows is unknown.
  A question taught before this release has no stored fact that staff told the asker. For the rest of its 30 days,
  staff can mark it and answer it again.
  A Teach that saved a note and told nobody puts “Done by {staff}.” on the card. Staff can still follow up.
  A question the lists hide (`SHOWN`) is gone to the cards too, and Dismiss and Teach close only the shown ones
  worded the same way. Ping me puts staff on the ping list. Ping a role (off until `ROLE_PINGS`) pings a role.
- **Notes.** `faq note` (a form), `faq notes` (see, Replace, Remove), `faq import-notes` (a channel, which then stays in
  sync, or a .txt/.md file), `faq export-notes`, and Teach me the answer on `faq unanswered`. Embeds are read as text.
  A file's note of the same title (any case) changes in place, so export, edit and import again never makes doubles;
  rename a note with Replace, since a changed title in a file is a new note. A short numbered rule ("1. No ads.") or a
  `Q:` line is a note; loose text under 20 characters is not. An import checks each author for a staff role once (30
  authors at most), and one that runs short of platform calls (a note costs 3, a change 4) goes on from an `import` timer.
  The help requests channel can't be imported or followed (it is the staff's talk, and notes are answers anyone gets),
  and a channel @everyone can't see imports with a line saying so. A file read again compares titles with their spaces
  collapsed and the other ways people ask as saved, and at the 250-note cap skips the new piece and keeps pairing the rest.
- **Cost.** A message outside help channels, not addressed: nothing beyond core's two queries. Thread parents arrive
  on the message event; no channel lookup is needed. A help-channel message the skip rules catch: nothing more. A
  question: 12 queries in all (core's 2, 6 on its tables, the cooldown, the timer's 3; an addressed one has no
  cooldown), one `ctx.decide`, and (written) one agent turn that ends in 12 more.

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
| What it says to someone in danger | the agent's instructions: the "hurting themselves or others" line in `RULES` in `agent.ts` |
| Facts that change (products, a schedule) | notes, or a tool of the owner's own module added to `AGENT` in `agent.ts` |
| The agent's rules | `RULES` in `agent.ts`; the check's questions in `check.ts` |
| Limits (notes, sizes, checks a day, timings) | `LIMITS` in `config.ts`; AI answers a day: `DAILY_ANSWERS` |
| With the AI character in the bot | `CHAT_MODULE = true` in `config.ts`: Answer when mentioned starts off, and chat and mentions outside help channels are the character's |

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `config.ts`)

`page.tsx` is a bot's `ui/helpdesk.tsx`. Server managers open it (`access="guildAdmin"`, and every handler needs
`manageServer`); volunteer staff keep the help requests channel's cards and the `faq` commands in Discord, as its first
line says. From the top: four tiles (Waiting for staff, Couldn't answer in 30 days with how many times those were
asked, Answered this week, Said it helped this week), AI answers today (while the bot's AI allowance is used up, the
bar turns amber and says it's paused until midnight UTC, written in the server's time zone), then notices: the help
requests channel's problems (what's broken, then each problem's fix by its kind, the channel, and Check again), and
the setup steps not done yet (notes, help channels with `/camel add`, the help requests channel) as a numbered list.
The page calls the answers the AI writes "AI answers", and a note sent as written "Note word for word". Five tabs:

- **Waiting** includes open help requests and questions a manager marked **Check on them**. The tile and tab count
  each question once. Oldest comes first, by hand-off time for requests or by question time otherwise.
  A marked row shows who has taken it (or that nobody has), then who marked it. If the marker has left, the page shows their Discord ID.
  Answer posts where the person asked and mentions them.
  A staff member can answer a marked question after Teach's seven-day tell limit because it is their own follow-up.
  I'll take it claims a marked question or an open request. A new request card shows the existing claim. Done finishes
  an open request. A marked request stays in Waiting after Done and staff can still answer it there. With tickets
  (`TICKETS_TYPE`) most requests are tickets.
- **Couldn't answer**: one row per wording, newest first, 30 days, how many times it was asked in the row's small
  line; Teach me the answer (the question in quotation marks, whose it is and how often it was asked; Save it as a
  note for everyone, on; the note's title; Tell the person who asked, within 7 days, in their channel: only this
  row's asker, as a card's Teach tells only its own question's, and the switch's hint says so; with no switch, why
  nobody can be told), Dismiss (every question worded the same). Marking and clearing belong to individual
  questions in the Questions and Waiting tabs. A marked question's Couldn't answer window shows the tag and who
  marked it. The claim line stays hidden there.
- **Notes**: Notes, Used this week (of the notes), Rated down; Add notes (up to 10 at once); From channels (Import a
  channel, each synced channel's Import again and Stop following, and a line naming `faq import-notes` and
  `faq export-notes` for files, which stay in Discord); every note (From, Show, Order filters; Most used puts the notes
  rated down first; Needs a look is the second column, so a phone shows it) opening the note window (a rated-down
  note says so at its top and what to do; a note anyone rated down lists the newest 3 questions it didn't help with,
  from the last 30 days, never a private one; Edit note, Remove note). Import a channel says everyone can get its
  answers.
- **Questions**: a 30-day chart (shown once there is a question; its series in order Passed to staff, Note word for
  word, AI answers, Couldn't answer, so AI answers take the green its tags have and Couldn't answer the amber), and
  every question, newest first, with What happened and Rating filters. A private question (`faq ask`) is listed only
  while it is unanswered or went to the staff; answered ones are counted, never listed. A mention in a question reads
  "someone", "a role" or "a channel", and a Discord time is written out in the server's time zone; the question
  window shows it whole, as their message. The rows open the question window. A marked row shows Check on them in
  the status slot, followed by its rating if any, and names the marker. Its window shows the mark.
  Managers can mark shown, public questions from the last 30 days in their Questions or Waiting window, once the
  AI has finished any queued or active turn. Managers can clear a mark there or on the Waiting row. Clearing it
  also releases the claim if the question never became a help request. The mark stays on the manager page.
  An answer delivered to the person clears it, including Teach with a successful tell. Dismiss, Done and saving a
  note alone keep it.
- **Settings**: Where I answer, How I answer, Help requests, Staff and time zone (the server's staff roles and time
  zone, shared by every part of the bot). The tone (`PERSONA`) stays in code.

Who: anyone with Manage Server in the server, the server's owner, and the bot's owner and editors (reads). Every
action asks Discord fresh, and the plain functions the cards call check again: staff (a staff role, the server's
owner, or Manage Server), never while Discord has them timed out (the cards refuse timed-out staff too). The page
never labels, counts or sorts a question as a crisis: such a message is a question like any other (see Safety).
Camel's app limits: the help desk DMs nobody and kicks or bans nobody. Answers go in the question's own channel.

### Privacy on the page and cards

- Answer and Teach's tell mention the asker in the original channel and post the staff's answer. The SDK's
  `discord.send` has no reply reference, so both omit the question text. An edit or deletion erases the stored
  words and the bot's stored answer. An edit leaves a finished public reply as posted, including when someone rates
  it, asks for staff or thanks the bot. If a staff answer can't be posted, the page reports that it couldn't reach
  the asker. A member can correct a public question up to twice while it is queued or being written. The first
  correction can also replace a written answer still waiting on Discord. The bot checks the new words against
  the notes and uses the same placeholder.
  The timer checks the current help channels, mention settings and quiet-channel rules. A correction that fails
  those gates or its last retry gets the changed-message notice. For an addressed thread, the timer uses the
  parent from the original message, saved in the pending question's `prompt` JSON. Older rows without a parent
  use the thread's own id and the current mention settings. A verdict that keeps no question clears the words
  and replaces the placeholder with its reply, or deletes it if it has nothing to say. A missing placeholder is
  replaced in the same channel. If Discord is busy, the bot retries the edit and counts the check once.
  Each correction counts towards the usual limits. Once the question has gone to staff, has a card, claim,
  Check on them mark or staff answer, or has used both corrections, an edit during a turn changes the placeholder
  to “You changed your message, so ask again and I'll look.” A newer edit also gets that notice while a
  correction's reply is waiting on Discord. A repeated or older edit leaves the waiting reply alone.
  Later edits keep the notice, including while Discord is busy posting it.
  Deleting the question removes it.
  Erasure invalidates the old attempt and schedules its reset. A separate timer asks the corrected question.
  Each new question starts a fresh AI conversation keyed by its server and Discord message or interaction id.
  A rolled-back send can leave a turn running. Its result is discarded and its own key is reset.
  If a queued follow-up rolls back after the AI accepts its turn, the asker may see their own words posted back
  to them in the channel where they asked.
  Ratings, thanks, handoffs and staff replies act on the original question's row.
  For an erased question the page says “They edited their message.” and links to Discord. Each erased question
  that still needs an answer stands on its own in Couldn't answer. If the message also supplied a synced note,
  that note follows its source's edits as usual.
- A deletion or an edit with no words removes the question and the bot's finished reply. If a mark or open request still
  needs follow-up, staff keep the row, its claim and “They deleted their message.” An answer still mentions the
  asker. The row goes once they are answered, or once both the mark and open request are cleared. Every posted
  help request and “I couldn't answer” card is redrawn on an edit or deletion that erases the words. It shows
  the notice and drops the answer. A closed card keeps its done look. Discord being busy delays a redraw by
  30 seconds, including when the row has already gone. Older cards use the configured help requests channel
  because their rows only recorded the message id. If Discord refuses the redraw, staff can delete the old card.
  Cards of questions erased before version 33 keep their old words until staff delete them.
  New cards keep their channel and staff action receipts by card kind. The message IDs stay in the original cards list.
- Answer and Teach on the page start with an empty note title. Staff type a title when saving a note.
  Both Discord Teach forms require a title. A help request card's Answer with Save ticked and
  an empty title sends the answer and tells staff that the note was skipped.
- A question asked privately (`faq ask`, by its mode or its shape: `askedPrivately` in `store.ts`) is never answered
  back, told, or put in a note in its own words. Teach for it has Save it as a note off to start, no title from their
  words, no "other ways people ask", and nobody told; with Save off, or no title of the staff's own, it is refused and
  says so. On a card it opens its own form, `helpdesk-teach-private` (Save unticked, a title of their own); a card
  posted before that form opens the old one, whose empty title is refused the same way. Private asks have their
  own conversation keys. For “Earlier, they asked”, the check and the answer read the member's stored wording
  from the last 30 minutes in the same channel or thread. A public ask uses a public question and a private ask
  uses a private one. A reply to a question's recorded `answer_id` uses that question at any age if it was
  public, belongs to the same person in that channel or thread, and still has its words. If it fails those
  checks, or the reply is to its changed-message notice (`changed_reply`), the reply gets no earlier wording.
  Replies to other messages, including a member's post, an unrecorded “Sorry…” or a separate staff answer, use
  the ordinary 30-minute window. A reply rating an older answer still rates that answer. A queued turn
  rechecks its source before sending. The bot checks again at completion,
  on timeout, on a delayed after-check and before delivering a delayed answer. If the source was erased or corrected, the
  intact follow-up keeps its placeholder and gets one fresh turn with its own words. A turn from before source
  tracking whose context cannot be checked also discards its draft. The pending prompt keeps the matched reply's
  target ID and loses it with the words on an edit or deletion, even under earlier versions. For a corrected reply or an
  addressed question whose reply status is unknown, the bot looks up the reference on the asker's original Discord
  message. If that lookup fails, the correction uses just the corrected words. All earlier wording comes from the
  help desk's own rows.
- Import a channel and Import again read the channel only for someone who may read it in Discord themselves: View
  Channel and Read Message History there, asked fresh (`memberPermissions` with the channel), since Manage Server
  doesn't show every channel. Otherwise refused in the page's words, before anything is read. A help channel saved
  from the page is checked the same way (each one the save adds, before anything is saved), since the page lists what
  people ask there (security round 2).
- A synced channel trusts the people it trusted at its import (the owner, whoever imported it, staff then) until it
  is imported again: their later posts there become notes even after they lose staff or Manage Server. Reading that
  fresh needs `roles` (Discord tells a message event no one's permissions), which the help desk doesn't take; import
  the channel again, or stop following it, after someone leaves the staff.
- Each question row's longest words are cut to 500 characters (the question, sent once; what the bot said; the staff's
  answer) and its notes' titles to 300, so ten rows of the longest messages stay under the 64,000-character answer.
- Problem lines are the help desk's own words by the problem's kind (`PAGE.problemWhy`), never Discord's or the
  host's text, with its fix, beside the channel; Check again clears an answer's problem too.
- Words people wrote go through one cleaner (`tidy`: control, direction and zero-width characters), and every line is
  cut (the stands line keeps its newest presses, a file's name 100 characters).
- Once an answer or a tell is posted, Discord being busy after it never fails the press (that would undo what it
  saved, and a retry would post again): the card is drawn again by a `redraw` timer, and the press says it's done.

Data (read-only, `guild_id = ?` on every query, no Discord calls; a field that doesn't apply is left out, never
null). A new server's page (before the bot's first event there, no tables) gets each data's `empty`: the code's
defaults (the settings' defaults, `STARTER_NOTES` as notes 1 to n, the first setup tip, the file line without the
commands' names, which depend on the bot). Until that first event writes the starter notes, the reads count and list
them as they will be, and Edit note or Remove note writes them first.

- `helpdesk_overview`: no args. `waiting unanswered unanswered_hint asked answered helped unhelped helped_hint written
  written_hint daily_answers notes used_week flagged`, `asked_hint? written_tone? written_off_line? down_line?
  problems_line? problem_channel? setup_line? setup_steps? tickets_line? used_unit? days_any?`, `notes_unit files_line
  ping_on show_help_channels show_ping_role`, `days` (30,
  oldest first: `id label written quoted unknown handed`; a new server's `empty` has none), `synced` (`id channel_id
  notes_line`), `settings` (every value, `staffChannel`/`pingRole` only when set, General's `staffRoles` and
  `timezone`).
- `helpdesk_questions`: `view` (waiting, unanswered, all, rated), `page`, `limit` (10 at most), `q` (words or name; in
  all, also an exact user id), `what` (all, answered, quoted, unknown, handed, removed), `rating` (all, helped,
  unhelped, none), `note` (rated: the newest 3 questions rated down that the note answered, 30 days, none asked
  privately). `rows` and `total`. Each row: `id at name said tag tone tell_ok can_take can_answer can_done can_teach
  can_dismiss checked checked_by can_check can_uncheck` (`checked_by` is the marker's user id or an empty string), and
  `text` or `spoiler_text`, `rating_tag rating_tone channel_id message_id where_line sources_line
  stands_line staff_answer times times_line missing_line teach_line dismiss_line tell_why` when they
  apply. For an erased message, `where_line` holds the notice and `said` is empty. The optional `title_default`
  field stays in the schema for older pages. `said` and `staff_answer` hold markdown.
- `helpdesk_notes`: `page`, `limit`, `q`, `source` (all, staff, import, file, setup, tickets), `show` (all, flagged,
  unused), `order` (used: rated down first, then by uses; newest; title). `rows` (`id title tag uses helpful unhelpful
  body also_list source_line uses_line remove_line`, and `flag flag_tone also_line source_channel source_message
  detach_line` when they apply) and `total`.

Methods (each needs Manage Server, asked fresh; done answers `{ done }`):

- `helpdesk_question`: `action` (take, done, answer, teach, dismiss, ping, check, uncheck), `question`, `answer`, `save`, `title`,
  `tell`, `on`. The card's I'll take it, Done, Answer, Teach me the answer, Dismiss and Ping me, through `workQuestion`
  and `setPing`. The question's state is read again first (taken, done, answered or dismissed since: refused). A page
  press edits the question's newest card in the help requests channel when it is the card the action belongs to.
  Answering a marked question with an open “I couldn't answer” card closes that card and removes its buttons.
  Check and uncheck require a shown question that wasn't asked privately. They send nothing to Discord.
  Teach with the note off answers without one and says so; with the note off and nobody to tell, it is refused. A
  question asked privately: see Privacy above.
- `helpdesk_note`: `action` (edit, remove), `note`, `title`, `body`, `helpdesk_also`. `faq notes`' Replace and Remove;
  editing a note from a channel stops it following its message.
- `helpdesk_add`: `helpdesk_new` (up to 10 rows of `title body helpdesk_also`). `faq note`, at the 250-note cap.
- `helpdesk_settings`: `action` (save, import, reread, unsync, recheck), `part` (where, how, requests, staff), the
  part's fields (`helpdesk_helpChannels answerAddressed whenUnknown`, `topic confidence dailyAnswers perPerson`,
  `helpdesk_staffChannel helpdesk_pingRole unknownToStaff`, `helpdesk_staffRoles timezone`), `helpdesk_channel`
  (import), `synced` (reread, unsync). /settings' own checks, each channel and role as this server's
  (`core.checkSettingIn`, General's staff roles too: never @everyone or a managed role, nor verification's Verified
  role when the bot has verification, as verification's page refuses it), and each help channel the
  save adds one the person may read in Discord, all before anything is saved, then `core.setSetting` per changed key,
  then `settingsChanged` (a new help requests channel clears the old one's problems, in /settings too); staff roles and
  time zone through `core.setGeneral`. Import is `faq import-notes`' channel
  import (never the help requests channel; only a channel of this server, and one the caller may read there);
  Recheck is /settings' Recheck, and clears an answer's problem too. Hidden keys
  (`helpChannels` with `ADDRESSED_ONLY`, `pingRole` without `ROLE_PINGS`) and any other arg are refused.

Safe to change: the page's layout and fixed words (keep each true for every row it shows on), which tabs show and
their order, page sizes (`pageOf`'s most, so a result stays under 64,000 characters), and the words in `PAGE`.

Not safe to change, as bots keep old copies of the page: a released handler's name, args and fields (add-only);
`needs` (only grows); the staff and timed-out check and the state read at the start of each method; `guild_id = ?` on
every query; data stays read-only. A refusal goes through `who.refuse` with `PAGE` words, never a card's text, which
holds mentions. Answered private questions stay unlisted.

## Files

`index.ts` (commands, forms, routing), `settings.ts`, `config.ts`, `store.ts` (tables, queries), `words.ts` (the word
index), `check.ts` (the before-check), `ask.ts` (a question, to its placeholder), `agent.ts` (the agent, its turn, the
after-check, the waiting line), `answers.ts` (the posted answer and its buttons), `staff.ts` (help requests channel
cards, the weekly summary), `notes.ts` (saving, the list, Replace, Remove, Teach), `importer.ts` (channels, files,
sync), `views.ts` (private lists, the /settings lines), `tools.ts`, `api.ts`, `dashboard.ts` and `page.tsx` (the
dashboard).

## Tables and keys

`helpdesk_notes`, `helpdesk_state` (note count and size, starter notes added, question numbers, the day the AI
allowance ran out), `helpdesk_terms` (the word index), `helpdesk_questions` (30 days, swept daily; `handoff_at` is Ask the
staff pressed with tickets, `handed_at` is it handed over), `helpdesk_pings`, `helpdesk_people` (a person's checks
today, and when they were told they had asked too much; swept daily), `helpdesk_days` (180 days). Deleting a
committed question leaves its number retired. A rolled-back event also rolls back `next_question`. kv:
`helpdesk:sync:<guild>:<channel>` (who is trusted in a synced channel) and `helpdesk:checks:<guild>` (question id to
the user id of the manager who marked it, up to 200 per server). Each write counts only rows that still exist,
are shown, were asked publicly and are within 30 days. A retained row for a deleted message can still hold a mark.
The `forget` timer resets a question's camelRun conversation after 30 minutes idle, or as soon as it is answered,
done, dismissed or erased. A quiet turn, a refusal, or a turn that produces no answer is due for reset immediately.
At the key cap the bot quotes a strong note when it has one, or gives the busy reply. A refused send may have
allocated a key and gets cleanup too. The timer retries a refused
reset. Erased words may stay in camelRun until the reset. Older idle timers still clean up member conversations.
With 16 turns running and 50 questions queued, one attempt each uses up to 66 keys. With both corrections
and slow resets those questions can use 198 keys, or 396 if every wording also needs a fresh turn after losing
its earlier context. Character's 900 and voice's one bring the one-attempt example to 967, leaving 33 keys.
The bot can fill all 1,000 before cleanup. A corrected turn's key includes its Discord message id, edit time and
a fresh suffix so that a rolled-back send cannot answer a replay.
Other timers include
`reask` (the notes check for corrected words), `late` (a turn that never ended), `recheck` (an answer the after-check was too busy to judge), `show` (an
answer's last edit or delete Discord was too busy for), `rating` (redraw an earlier answer rated by a correction
when Discord was busy), `drain` (the waiting line), `card` (a help request or "couldn't
answer" card Discord was too busy for: `<question>-<kind>`), `redraw` (a busy card edit after an erase, an
answer or a tell: `<question>-<message>`), `import` (a long import going on), `weekly` (Mondays 10:00
in the server's time zone). Add a column with a new migration at the end of `MIGRATIONS`.

## For other modules

- `core.module("helpdesk")`: `notesFor(guild, text, maxChars)` (the notes as "Q: …\nA: …" blocks: tickets' FAQ),
  `handoffFor(guild, user)` (their Ask the staff in the last 15 minutes: tickets uses it as the ticket's first text),
  `noteCount(guild)`.
- Tools for another module's agent: `search_notes { query }`, `ask_staff { question }`.
- It returns `STOP` for a help-channel message it judged a question, so a chat module after it (order 78, the
  character 80) never answers it too.
