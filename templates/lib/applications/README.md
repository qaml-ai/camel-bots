# Applications

Staff and role applications. Staff make positions with their own questions in Discord. Members apply from a panel,
answer one question at a time in a private thread, and hear the result there. Reviewers get one card per application
(answers, facts, AI notes, votes, notes) and decide with a reason; accepting gives the position's roles.

Not offered by camel-builder yet: the catalog entry is `"offered": false` until the module's size is settled
("Size" at the end).

## How it works

- `apply post-panel` posts the panel. With no review channel set, the bot makes a private `#staff-applications` for the
  reviewers (`MAKE_REVIEW_CHANNEL` in `config.ts`). Whoever posted it goes on the ping list, and reviews until reviewer
  or staff roles are set. The private setup card picks the role Staff gives, who reviews, and the review channel.
- **Apply** checks who may apply (`eligibility.ts`), then opens a private thread in the panel's channel. Questions come
  one at a time (`thread.ts`). Answers save as they go. Before Send, any answer changes by replying to its question,
  pressing another choice, editing the message (read back at the check card and at Send: `reread.ts`), or Change an
  answer on the check card.
- **Send** (`send.ts`) posts the review card (`views.ts`) in the review channel, pinging the ping list and the Ping a
  role setting; AI notes (`ai.ts`) are read onto it. One reminder comes after Remind reviewers after (`pings.ts`).
- **Accept, Deny, Interview, Reopen, Give role** (`decide.ts`). Votes, notes, Full answers, Join thread (`votes.ts`).
  Accepted threads are archived; denied ones locked too (`LOCK_DENIED`, `LOCK_ACCEPTED`).
- **Ending early** (`end.ts`): Cancel, Withdraw, running out of Time to finish (one nudge a day before). Answers go at
  once, the thread a minute later through the queue.
- **Keeping** (`sweep.ts`): answers, AI notes, votes, notes and threads go Keep answers for (90 days) after a decision,
  and the card is cut down. Rows go a year after a decision (`RECORD_DAYS`); at Keep answers for's maximum the row
  takes its answers and card with it. Cancelled and expired ones after 30 days (`ENDED_DAYS`). Stale panels are
  re-rendered daily.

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
   the end of `decide` in `decide.ts`. The thread stays the main place.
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
counts as core's), 2026-11-02: its own code bundles to 143,021 bytes. `BUNDLE_BUDGET.module("applications")` is
150 KB (153,600), so it has 10,579 bytes spare, about 11 KB. That is an exception like moderation's 210 KB and
roblox's 160 KB in the harness's `FLAGSHIP`; it is still a tier 1 module in `TIERS`, as tickets and helpdesk are.

The founder's decision: ship it complete rather than cut votes and interview. The spec's own cut order
(docs/templates/applications.md section 14), measured by deleting each from a copy, is votes at 2,510 bytes and
interview at 1,386 (3,896 together, which left 92 bytes under the old 135 KB ceiling), then the welcome post at 934,
then the non-answer check and the records page's counts. Two of the spec's v1 features gone, and a third for any
headroom, is not a size to build on; 150 KB keeps all of them and leaves about 11 KB for fixes.

Positions, answers, panels and votes are written with `insert or replace` rather than naming every column twice in
an upsert. `saveApp` builds nothing: it writes one fixed 32-column statement (142,044 bytes with a dynamic
`update … set ${key} = ?` instead, which is 977 smaller, but the draft lint in `src/api/draft-lint.ts` refuses SQL
built from field names, and every template checks with no warnings).
