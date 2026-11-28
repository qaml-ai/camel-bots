# Applications

Staff and role applications. Staff make positions with their own questions in Discord. Members apply from a panel,
answer one question at a time in a private thread, and hear the result there. Reviewers get one card per application
(answers, facts, AI notes, votes, notes) and decide with a reason; accepting gives the position's roles.

## How it works

- `apply post-panel` posts the panel. With no review channel set, the bot makes a private `#staff-applications` for the
  reviewers (`MAKE_REVIEW_CHANNEL` in `config.ts`), always a new one, as main does: the record (state, roles let in,
  the line) moves to it, and one it made before is no longer followed.
  Whoever posted it goes on the ping list, and reviews until reviewer or staff roles are set. The private setup card
  picks the role Staff gives, who reviews (Reviewer roles, checked as /settings checks them: `core.checkSettingIn`),
  and the review channel. `/apply records`' Post again is a reviewer's and never while timed out, as on the page.
- The review channel the bot made follows who reviews (Reviewer roles, else General's staff roles) wherever reviews go,
  on any change to Reviewer roles, General's staff roles or the review channel, from the setup card, /settings or the
  page (`settingsChanged`, `syncReviewChannel`): new roles let in, the ones it let in that left taken out.
  - The roles it may have let in are kept in the bot's kv (`applications:review-roles:<server>`, no table change). Every
    role a sync may let in is on record before Discord changes, and only a whole sync records exactly who is in.
  - A busy Discord keeps the change, and the `sync` timer lets every role wanted in again and takes out the rest.
  - A refusal is the `review-access` problem (the page's Needs fixing and /settings), cleared by the next whole sync.
    /settings' Recheck on it runs the sync again (`recheckReviewChannel`): the line comes back unless it's whole.
  - A channel made before this kept no record: it starts from who reviewed before the change, of the roles that see
    it, so a role a manager let in by hand stays. (From /settings, which can't say who reviewed before, nothing is
    taken out at that first change.) A deleted channel is forgotten.
- A reply or redraw after an event changed Discord (`tell`, the setup card and builder redraws, Apply's answer) lets a
  busy Discord go (`orBusy` in `thread.ts`), as a thrown busy would undo the event's writes while Discord kept the
  change. Send reads Discord before its first change.
- **Apply** checks who may apply (`eligibility.ts`), then opens a private thread in the panel's channel. Questions come
  one at a time (`thread.ts`). Answers save as they go. Before Send, any answer changes by replying to its question,
  pressing another choice, editing the message (read back at the check card and at Send: `reread.ts`), or Change an
  answer on the check card. If Discord is busy, the step timer checks the draft again in 30 seconds. It posts a
  missing intro first, then the question or check card the draft needs. The intro's message ID lives under
  `intro` in `question_messages`. An empty string means the intro met a busy Discord. Older drafts and drafts whose intro
  was refused have no such key. A check card being replaced stays until the new one is posted.
- **Send** (`send.ts`) posts the review card (`views.ts`) in the review channel, pinging the ping list and the Ping a
  role setting. AI notes (`ai.ts`) are read onto it. A rate limit or camel's backlog retries the post in 30 seconds.
  After a timeout, connection error or Discord 5xx, staff can use Post the review cards. The attempted review
  channel with no message ID tells older timers to skip that application. Post them again resumes a batch at the refused
  card after a rate limit. After one uncertain post it tries the next card. After two in a row it leaves the rest
  for staff. If the thread's Sent! message was busy,
  its own timer posts it with Withdraw while the application is still waiting or in interview and has no sent message ID. A busy edit queues one update
  per application. It reads the latest decision when it runs. One reminder comes after Remind reviewers after (`pings.ts`).
- **Accept, Deny, Interview, Reopen, Give role** (`decide.ts`). Votes, notes, Full answers, Join thread (`votes.ts`).
  Accepted threads are archived; denied ones locked too (`LOCK_DENIED`, `LOCK_ACCEPTED`).
  - Reopen keeps each role it gave (`given_roles`) and took (`taken_roles`) on record until Discord changed it back.
    One it couldn't is on the module's one `roles-back` problem (`problems.ts`, from the applications holding such
    roles: one member's names and roles, or up to 3 members and "and N more"), and the reopen's answer says so, on the
    card and the page. A Deny keeps the record, so a Reopen tries again. An Accept counts a role still held as given;
    one the position doesn't give now stays on record (`outcome.kept`) and on the line. Delete their records takes the
    member off it (and out of the kept words, even after a Recheck cleared the line); Recheck says it isn't retried.
- **Ending early** (`end.ts`): Cancel, Withdraw, running out of Time to finish (one nudge a day before). Answers go at
  once, the thread a minute later through the queue.
- **Keeping** (`sweep.ts`). Keep answers for defaults to 90 days after a decision. The bot removes its stored answers,
  AI notes, votes and notes, queues the thread for deletion and cuts the answers from the review card. Rows go a year
  after a decision (`RECORD_DAYS`). At Keep answers for's maximum the row takes its answers and card with it.
  Cancelled and expired ones go after 30 days (`ENDED_DAYS`). Stale panels are
  re-rendered daily.
- **Discord copies** (`cleanup.ts`). Delete their records queues both the thread and the review card for deletion.
  A busy Discord waits. If Discord refuses to cut down a card, the bot tries deleting it. After three refused
  attempts, /settings and Needs fixing show the affected application numbers. Let the bot see the channels and
  give it Manage Threads in the threads' parent channels. Recheck in /settings queues each listed item that
  has no job pending, including ones whose application row is gone. Staff can also delete the copies themselves and press Recheck. The warning clears
  when all refused copies have been cleaned up or Discord says they're gone. Recheck holds up to 200 items per
  server in `applications:left:<guild>`. When full, an ordinary refusal moves the oldest item to
  `applications:cleanup-wait:<guild>:left:<address>`. A late refusal from the catch-up waits there too.
  The line counts distinct numbered applications across both lists, shows the first three numbers and how many
  more, and mentions older copies with no number. A later sweep puts waiting items back on Recheck and retries them.

- **Version 33 catch-up**. The hourly sweep retries every card cut-down and thread delete earlier versions may have
  lost, using the IDs on old records. Most already succeeded in Discord. If a card is now unreachable, its
  application appears on the leftovers line even if the card was already cut down. Each sweep queues at most
  200 applications in total across the servers it visits, including work resumed by a timer. With empty leftovers
  lists, 1,000 applications in one bot database take five hourly sweeps to queue.
  Each application can add a card edit and a thread delete. A refused edit can add a card delete.
  The shared lanes run up to 30 edits and 50 deletes a minute.
  `applications:cleanup-v33:<guild>` holds the cursor and becomes `true` once the old applications were queued.
  A full leftovers list pauses this work for that server. If a record expires before its turn,
  `applications:cleanup-wait:<guild>:<number>` keeps its Discord addresses for a later sweep.
  For a record already gone at the update, the bot needs IDs left on a job or the Recheck list.

The message handler reads every message in the bot's channels only to find answers in its own threads: one indexed
query (`appInThread`), and almost every message ends there. Answers in a thread aren't addressed to the bot, so the
manifest says `messageEvents: "all"`. **Don't change it to "addressed"**: the bot would never hear an answer.

## Commands (group `apply`)

- `post-panel` (Manage Server): the panel, here, and the setup card.
- `positions` (Manage Server): the builder. Open, close, add or change positions and questions, roles it gives and
  takes away, who can apply, its own reviewers and review channel. Every button and form on its pages checks Manage
  Server again (`canBuild`): a private page can still be pressed after its maker loses the permission.
- `records [member]` (reviewers, checked in code; "Staff:"): a member's applications, or what's waiting and the
  numbers. Post them again (cards a channel refused), Delete records (staff roles or the owner).
- `status` (anyone): your own applications.

## Settings (/settings, the Applications page)

Review channel, Reviewer roles, Ping a role (off until picked; the page says when the role isn't mentionable), Wait
after a no, Applications at once, Time to finish, Remind reviewers after, AI notes, Welcome accepted members in,
Welcome message, Can't apply roles, Keep answers for, Panel title and text. Each position's own settings live in
`apply positions`.

## Positions: in code and in Discord

What a position **says** (name, emoji, description, what staff look for, questions) comes from `DEFAULT_POSITIONS` in
`positions.ts` until a server edits it in `apply positions`; then that server keeps its own copy. What a position
**does** in a server (open, roles, who can apply, reviewers, review channel) is always the server's. So a change in
`DEFAULT_POSITIONS` reaches every server that hasn't edited that position. A server that did sees "⚠️ The bot's
version of this position has changed" and one button, **Use the bot's new version**. Tell the owner so.

## Where to change what

1. **A new position for every server** ("Builder", departments, factions, a whitelist): add it to `DEFAULT_POSITIONS`
   in `positions.ts` (`id`, `open`, `emoji`, `name`, `description`, `criteria`, `questions`). Never change a shipped
   position's `id`. Question kinds: `long`, `short`, `one` (choices), `many` (choices), `yesno`, `file`; `optional`,
   `help`, `good` (what a good answer says, for reviewers and the AI). Presets for the builder are `PRESETS`.
2. **"Ping @Staff when someone applies"**: the Ping a role setting in /settings (the role must allow anyone to mention
   it). People can also press Ping me for new ones on any card. For a one-server bot, user ids go in `DEFAULT_PINGS`
   (`config.ts`). Don't put role mentions anywhere else in a message: the manifest's `mentionRoles` makes every role
   mention in the bot ping, so cards and results name roles in embeds or edits.
3. **The words** (or another language): `copy.ts`; the presets' questions in `positions.ts`; the panel's title and text
   in /settings.
4. **Also DM them the result**: add `messages: true` to the manifest and `ctx.discord.dm(app.user_id, …)` in a try at
   the end of `decide` in `decide.ts`. The thread stays the main place: on Camel's app a bot may DM only people who
   used it in the last 7 days (docs/operations/camel-app-rules.md), so a decision a week after they applied isn't
   sent.
5. **A role while they wait, or "remove Trial on accept"**: takes away is in the builder (Who can apply). A role at Send
   is a new position field and a line in `sendClick` (`send.ts`).
6. **"They must be level 10 / verified / here a month"**: required roles and time in the server are in Who can apply;
   a level is one check in `whyNot` (`eligibility.ts`) with `core.module("leveling")?.levelOf(guild, user)`.
7. **After accepting: a roster entry, a nickname, coins**: an `on: { "applications:decided": … }` listener in the
   module that owns that thing, or in the bot's own `custom` module (`economy:reward` for coins). This module doesn't
   change.
8. **Post results publicly**: Welcome accepted members in (/settings). Denials stay private on purpose.
9. **A quiz with right answers**: a `correct` field on pick questions and a score line in `reviewCard` (`views.ts`).
10. **"Three yes votes accept"**: a `votesToDecide` position field read in `voteClick` (`votes.ts`), calling `decide`.

Limits and AI thresholds: `config.ts`. Founder calls there too: `MAKE_REVIEW_CHANNEL`, `AI_SUMMARY`,
`HOLD_NON_ANSWERS` (the one cheap check that holds "brb" back, with a button to keep it), `LOCK_DENIED`, `LOCK_ACCEPTED`.

"May not be their own words" is the flag likeliest to be unfair (translated answers read generic): read the answer
before trusting it.

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `copy.ts`)

`page.tsx` is a bot's `ui/applications.tsx`. `dashboard.ts` declares the handlers (inputs, closed outputs, `empty`);
`dashboard-reads.ts` has the reads and `dashboard-actions.ts` the methods, which call the cards' own plain functions.
Server managers open it (`access="guildAdmin"`, and every handler needs `manageServer`). From the top: four tiles (Waiting, Waiting longest, Accepted in 30 days, Time to decide), the help line
(reviewers who can't open the page keep using the review cards and `/apply records`), the module's problems (a role it
couldn't give, a thread it couldn't open, a channel that refused a card: `core.problems`), a notice when waiting
applications have no review card (Post the review cards), and four tabs.

Who sees what: everyone with Manage Server in the server reads every position's applications, answers included (a
manager can make themselves a reviewer in settings, so reading is no escalation). So can the bot's owner and its
editors, in servers the bot reached without a public link. Acting is the cards' rule, checked fresh on every press by
`reviewerCheck` (`reviewers.ts`): in the server, not timed out, a reviewer of that application's position (`canReview`:
the position's own reviewer roles, else Reviewer roles, else the General page's staff roles, else whoever posted the
panel while they still hold Manage Server, else the server's owner), not their own application, and the application's
state now. A manager who isn't a reviewer of that position reads and gets one `missing_line` saying why. A manager's
own application hides its votes, notes and AI notes from them (the list row, the window, the answers' marks), and who
decided or reopened it, as the cards keep them from the applicant. The review card can't: a reviewer who applies sees their own card in the review
channel, votes and notes included, as a channel message shows the same to everyone who can read it. Reopen takes back
the roles an acceptance gave and gives back the ones it took, so it checks role order first (`core.mayActOn`, on the
card and the page), when it changes any. Delete their records (`forgetRecords`, the card's and the page's) takes the staff
roles or the owner, never one's own records and never while timed out, and deletes with one statement a table however
many applications there are. The position roles check (`roleProblem` in builder.ts, thread A's rule; one for
`core.checkIdsIn` once core has it), on the page, the positions card and the setup card: Roles it gives and takes away
refuse @everyone and a bot's or an integration's role (Discord would refuse to give or take them), a role at or above
the bot's, and (to give) one roblox keeps in step; Needs and Reviewers instead refuse @everyone only (a bot's or an
integration's role, like Server Booster or Twitch Subscriber, is fine), and only for the ids a save adds, so ids
already kept stay as they were.

- **Waiting**: the waiting list first (filters Position, Show, Order; search by name, user ID or number), then a By
  position table when there are two or more, then Ping me for new ones (a Switch). **History**: every sent application
  (filters Outcome, Position, Sent). With no panel posted, Waiting says to post it. **Positions**: New position, Post
  the panel, where the panel is (or that there's none yet), and each position with an Open switch (Closed when off).
  **Settings**: the 14 settings of /settings' Applications page in five forms, with live previews of the panel and the
  welcome post. Staff roles and the time zone stay on /settings' General page.
- **Application** window (a click on a row): its facts, AI notes, the whole answers (10 a page), votes and notes (while
  there are some, or the viewer can add one), the outcome, links to the thread and the card, Their records in a fold
  (how many it keeps, their other applications, Delete their records), and Accept, Deny, Interview, Join their thread,
  Reopen, Give the role again at its foot. **Position** window: what it says, roles and reviewers,
  the questions (Add, Change, Remove, Required, drag by the dots at a row's left to reorder), Use the bot's version,
  Remove position.

Data (read-only, `guild_id = ?` first; a field that doesn't apply is left out, never null). Times on tiles and in the
table are rounded down to whole days past a day, whole hours past an hour, else whole minutes. `empty` (what core
serves before the tables are there) is `newServer()`: the answers of a server that changed nothing, from the code's
positions and settings, with no command in the words (core can't know the bot's command names then), and previews of
the panel and the welcome post from the defaults. Words the page shows go through one cleaner (`cleanText`: no control
characters but line breaks, no direction or zero-width marks, and Discord's mentions, times, commands, custom emoji and
bare ids as words). A position's own words, which its window's forms edit, keep their markup (`cleanSource`), and its
emoji goes out only as one the emoji Field takes.

- `applications_overview`: no args. `waiting waiting_hint? oldest_ms? oldest_hint? accepted denied_hint? decide_ms?
  decide_hint`, `positions` (`id title waiting accepted oldest_ms? decide_ms?`), `many_positions`, `pinged`, `ping_hint`,
  `no_cards`, `no_cards_line?` (why: no review channel set, or the one set refused), `no_panel_line?`, `help_line`, `problems` (`id text
  at channel?`, from `core.problems`: the text says "the channel", and the page shows `channel` by name; the module's
  own `roles` and `thread` problems in `PAGE.problem`'s words, the roles one naming who was last accepted without
  their role, and every post problem by its `kind`, never Discord's or the host's words; `review-access` and
  `roles-back` in the words kept when they were raised, names included, and `answers-left` with the old application
  numbers, `problem-words.ts`). No Discord read.
- `applications_list`: `view` (waiting, history), `page` (1,000 at most), `limit` (25 at most), `q`, `position`, `show`
  (open, waiting, interview), `order` (oldest, newest), `outcome` (all, open, accepted, denied, withdrawn), `when` (all,
  30d, 90d, year). `rows`, `total`, `positions` (the Position filter's choices). A row:
  `id number user_id name avatar sent_at tag tone position` (a waiting row's tag is how long it has waited);
  waiting `votes_line ai_line? history_line?` (phrases; the history line only when they applied before); history
  `decided_line? reason? deleted_line?` (phrases; a waiting row's tag is how long, as on Waiting). No Discord read.
- `applications_app`: `app` (the number), `part` (answers, notes), `page`, `limit`. With no part, the window: `number
  user_id tag tone position sent_at account_at joined_at? about_line`, `ai_line? ai_summary? ai_done`, `has_answers
  deleted_line?`, `has_review has_notes votes_line? my_vote_line? voters vote_for_label vote_against_label`,
  `decided_line? decided_by? reason? again_line? roles_line? problem_line?`, `records_line others_line?`, `thread_id? review_channel?
  review_message_id?`, the `can_*` flags (`accept deny interview vote note join reopen roles retry_ai forget`),
  `missing_line?`, and the windows' lines (`accept_line accept_role_line? deny_line interview_line reopen_line
  forget_line roles_label again_choices again_default`). `accept_role_line`: a role the position gives that's at or
  above the bot's own, by the check setup makes when a role is picked (`roleProblem`: the bot's role, and the server's
  roles the window lists anyway); Accept still records the decision. `part: "answers"`: one row a question (`question fit_line? flags_line? answer? skipped?
  files_line? thread_id? message_id?`). `part: "notes"`: newest first (`user_id text at`). Discord: the viewer's
  member (and the server and their permissions on the panel poster's path), and one listRoles when it names roles.
- `applications_setup`: no args, the Positions and Settings tabs (`positions` with `id name title open facts_line
  who_line origin_line?`, `presets`, `full full_line?`, `settings` (every setting by key), `ping_line?`,
  `general_line`, `panel_line?` (none with one panel, whose link says it), `panel_channel? panel_message?` (the newest
  panel)); `position` for its window (`position` with the form's defaults and lines, and `questions`: `kind_line`, each text once, the
  hint cut to 100 characters and the good answer to 300, and each question's choices while the answer stays under
  60,000 characters, else none, which keeps them; new choices take 1,000 characters at most in all, as the card's box); `part:
  "panel"` or `"welcome"` with the forms' values for the live previews. At most one listRoles.

Methods (all `needs` Manage Server; each plain function checks the cards' rule again, fresh). Done answers `{ done }`,
the words to show after the press:

- `applications_decide`: `app`, `action` (accept, deny, interview, reopen, roles), `message`, `reason`, `again` (wait,
  now, never). The card's Accept, Deny, Interview, Reopen and Give role again (`decideApp`, `interviewApp`,
  `reopenApp`, `retryRoles` in `decide.ts`). Two reviewers at once stay safe: the write is guarded on the state it
  read, and the second is told it was decided since.
- `applications_review`: `app`, `action` (for, against, note, join, ai, pings, repost, forget), `note`, `on`. The card's
  votes, Add a note, Join thread, Try AI notes again (the page queues it: the AI runs in a `notes` timer, as a page call
  has 30 s), Ping me, `/apply records`' Post the cards again and Delete their records.
- `applications_position`: `position`, `action` (new, words, rules, open, remove, undo, panel, q-add, q-edit,
  q-required, q-remove), and the forms' fields. `apply positions`' builder (`changePosition`, `newPositionFrom` in
  `builder.ts`) and `apply post-panel` (`postPanelIn` in `setup.ts`).
- `applications_reorder`: `position`, `ids`. Only the questions list calls it (drag to reorder): the ids must be
  exactly the position's questions.
- `applications_settings`: `part` (reviewing, ai, applying, panel, welcome, keeping) and that part's keys (pickers
  prefixed `applications_`). Each value is checked with `core.checkSettingIn` (/settings' checks, and a channel or role
  must be this server's), saved with `core.setSetting`, then `settingsChanged` (`setup.ts`) runs, the same function
  /settings calls.

A page call is camel's record of who and where, but its args are whatever was sent: a channel or role id a form adds
must be this server's (the panel's channel and a position's own review channel against one `listChannels`, its new
roles against one `listRoles`), or cards would post into another server.

Picker, emoji and multiple Fields are named `applications_…` (one type per name across a bot's pages); the methods map
them back.

Applications sends no DM and kicks or bans nobody: its words to applicants go in their private thread, and pings and
the welcome post are channel posts, so Camel's app limits on DMs, kicks and bans don't reach it (item 4 above says
what a DM would meet).

Safe to change: the page's layout and its fixed words (keep each true for every application it shows on), which tabs
show and their order, page sizes (`most` in `pageOf`), and the words in `PAGE`.

Not safe to change, as bots keep old copies of the page: a released handler's name, args and fields (add-only: new
names, optional args and fields are free; `released-ui.json` and `tests/templates-pages-copy.test.ts` guard it);
`needs` (only grows); the checks inside each method (`reviewerCheck` fresh, the application's state); `guild_id = ?` on
every read; data stays read-only (no write, no send). A refusal goes through `who.refuse` with page words (`PAGE`),
never a card's text, which holds mentions and timestamps.

## For other modules

- On the bus: `applications:sent`, `applications:decided` (`outcome`, `by`, `gaveRoles`, `tookRoles`) and
  `applications:reopened` (`was`), after applications' own writes. `gaveRoles` are the roles applications gave itself.
- A position that gives verification's Verified role asks verification with `verification:grant` at Accept, so the
  pass is verification's record; a false answer shows on the card.
- With roblox in the bot, a role it keeps in step with group ranks (`boundRoles`) can be a position's role only while
  Rank from accepted applications is on (`ranksFromDiscord`); roblox sets the rank when it hears
  `applications:decided`.

## Tables (`store.ts`)

`applications_positions` (a server's settings and own copies), `applications_apps` (one row an application: status,
the questions it was asked, thread, card, decision, AI notes), `applications_answers`, `applications_votes`,
`applications_notes`, `applications_pings`, `applications_panels`, `applications_state` (the number counter, who set
it up, the channel it made). Add a column with a new migration at the end of `MIGRATIONS`.

The bot needs Manage Roles, and its role above the roles positions give; Create Private Threads and Send Messages in
Threads in the panel's channel (members need Send Messages in Threads too). Refusals show on the Applications page of
/settings (`roles`, `thread`, `review`).

## Size

Measured the repo's way (`BUNDLE_BUDGET` in `tests/template-harness.ts`: core whole on both sides, so a core helper
counts as core's), 2026-11-18: its own code bundles to 221,482 bytes, 147,243 of them before the dashboard. It is a
tier 1 module (`TIERS`): a 200 KB target (204,800) and a 300 KB ceiling (307,200). The dashboard (its reads, its
actions and their words, about 74 KB) takes it 16,682 bytes past the target, well inside the ceiling.

The founder's decision (2026-11-02): ship it complete rather than cut votes and interview. The spec's own cut order
(docs/templates/applications.md section 14), measured then by deleting each from a copy, is votes at 2,510 bytes and
interview at 1,386, then the welcome post at 934, then the non-answer check and the records page's counts.

Positions, answers, panels and votes are written with `insert or replace` rather than naming every column twice in
an upsert. `saveApp` builds nothing: it writes one fixed 32-column statement (142,044 bytes with a dynamic
`update … set ${key} = ?` instead, which is 977 smaller, but the draft lint in `src/api/draft-lint.ts` refuses SQL
built from field names, and every template checks with no warnings).
