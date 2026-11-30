# Tickets

Private help tickets from a panel (docs/templates/tickets.md is the full spec). Someone with Manage Server runs
`/… ticket panel` in the channel where members should find it: the panel is posted at once, and a private card offers
three optional extras (staff roles, a staff channel, a FAQ). Every press on that card needs Manage Server (or
Administrator) as the press carries it, so an old card is no pass, and Ticket staff is checked as /settings checks it
(`core.checkSettingIn`, then `settingsChanged`, as /settings: a busy Discord keeps it and the staff channel follows by
the `sync` timer). Make one for me makes a staff channel only while none is set. Members press a button, fill in a short form, and get a
private thread (or channel). Staff are pinged by name, an AI answers only what the server's FAQ answers, quiet tickets
close themselves politely, and a closed ticket leaves a rating, a reopen window and a transcript.

## How it works

- **Opening** (`open.ts`): checks, cheapest first: the type still exists, one open ticket of a type per person (a
  setting), more than 20 tickets in 10 minutes pauses new ones (a raid), the Can't open tickets role, raid mode for
  members who joined after it began, and a minute between one person's tickets. Then a private thread in the panel's
  channel (or a private channel in the category, with overflow categories "Tickets 2", "Tickets 3" when one is full),
  the welcome card, the staff card, the pings, the AI's triage and the check timer. A ticket that can't open tells the
  member honestly and puts the fix on the Tickets page of /settings.
- **When Discord is busy** (`isBusy`: a rate limit, "fetch failed", "timed out"): a click saves first and changes
  Discord after, and once a change in Discord can't be undone, nothing after it may throw busy (core would undo the
  click's saves and Discord would keep the change). So the thread is made, and a busy step after it sets the `staffcard`
  timer: the welcome card, the staff told, the warning about threads (`finishOpen` in `open.ts`; what is done is marked,
  so a timer doesn't say it twice). A move's or a reopen's ping, the bus's ping and close, and the lock on a closed
  ticket set the `again` timer (`notifyAfter` in `staff.ts`), and the staff channel following Ticket staff, changed on the
  /settings page, the `sync` timer. They try again in a minute. A last touch (a card edited, an answer given) is `quietly`
  or `orBusy`, and a ping comes before it. Keep to this in any new click. A transcript job over an event's 32 files (or
  48 MiB) waits for the next event like a busy one (`transcript.ts`).
- **Who hears about it** (`staff.ts`): a ping list per type. Staff join it with **Ping me for new tickets** (on the staff
  channel's first message, on a staff card that pinged the owner, on their first Join or Claim, and in `/… ticket
  queue`). Whoever posts the panel is on it from the start. A type nobody asked for pings the server's owner, so every
  ticket reaches someone. With no staff channel, the pinged are added to the ticket and pinged there. Every ping goes
  through one place (`reach` and `notify` in `staff.ts`), because a mention in a private thread adds that person to it:
  it names only people who are staff for the ticket's type right now (anyone who isn't leaves the ticket's pinged list),
  and inside the ticket only those already in it. Words typed by people (close reasons, outcomes, notes, summaries) are
  shown without live mentions (`noPings`). **Ping a role** is off (`ROLE_PINGS` in `config.ts`); on, it pings one role
  for a new ticket, when the server lets anyone mention it (the Tickets page says when it doesn't). Nothing else
  mentions a role.
- **The AI** (`ai.ts`): one `ctx.decide` call per ticket rates urgency and asks whether the FAQ answers it. Only then
  does `ctx.ai` write an answer, with "Yes, close my ticket" and "I need a person" under it. It stops when a staff
  member writes, after 2 answers, or while the bot is out of AI (it tries again every hour), and never closes a ticket on
  its own. Links the FAQ doesn't have and mentions are taken out of its answers. Everything runs in queued jobs.
- **Quiet tickets** (`timers.ts`): one `check` timer a ticket. Waiting on staff: a reminder after "Remind staff after"
  (a quarter of it for urgent tickets, 4 times for low), and one more at 4 times that. Waiting on the member: after
  half of "Close quiet tickets after" a close request, then closed. An opener who left is closed out when a timer acts.
- **Closing** (`close.ts`): a reason, a rating (and a comment), 24 hours to reopen or get a copy (channels: "Delete
  closed channels after"), then the thread is archived (still locked) or the channel deleted. A transcript file with a
  two-sentence AI summary goes to the Transcripts channel, or onto the staff card (`transcript.ts`).
- **The message handler** costs one query outside a ticket and no Discord call; in a ticket one more write, a timer on
  a side's change, and a queued job for the opener's words while the AI may answer. It answers nothing and never STOPs.
- **Staff** are the server's owner, General's staff roles, the type's team ("{Type} team" setting) or else Ticket
  staff, and the panel's poster while Ticket staff is empty and they still hold Manage Server. Who may press each
  button is the `ACTIONS` table in `index.ts`. Timed-out staff can read the queue and Stats but cannot act as staff or
  change pings.

## Commands (group `ticket`)

`panel` (Manage Server), `open`, `close [reason]` (the opener or staff), `add-member member`, `remove-member member`
(staff), `queue` (staff: the open tickets, urgent and longest waiting first, and Stats). Copy that names a command uses
`core.command(...)`, so it reads right whether the bot's commands are grouped or not.

## Settings (the Tickets page of /settings)

Ticket staff, Staff channel, Transcripts channel, Tickets are (threads or channels), Category for ticket channels, one
"{Type} team" per type, Open tickets per type, Can't open tickets, Ping a role, AI (off, sorts, also answers first),
FAQ channel, Remind staff after, Close quiet tickets after, Delete closed channels after, Ask for a rating, Transcripts.

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `config.ts`)

`page.tsx` is a bot's `ui/tickets.tsx`. Server managers open it (`access="guildAdmin"`, and every handler needs
`manageServer`). From the top: four tiles (Waiting on staff, Unclaimed, Closed today, Waiting longest: how long the
ticket waiting on staff the longest has waited, and its number), a line saying the ticket staff keep working in
Discord, and four tabs. The Open tab's red count is every open ticket, as its list shows them by default (Show's
closed state doesn't say what it's set to, so the list starts on All open). First-answer times are in Stats only.

Who sees what: everyone with Manage Server in the server reads every ticket of every type, staff notes included (a
manager can make themselves ticket staff under Settings anyway), except their own: on a ticket they opened or were
added to, the window leaves out its staff notes and the AI's summary (written from them) and says so in one line
(`notes_hidden_line`), as the cards keep them from the member. So can the bot's owner and its editors, in servers
the bot reached without a public link. Acting on a ticket follows the same rule as Discord, read fresh on every press,
through the same plain function as the card: staff for that ticket's type (the owner, General's staff roles, the
type's team or else Ticket staff, and the panel's poster while Ticket staff is empty and they still have Manage
Server), never while Discord has them timed out. The opener may also close their own ticket now and reopen it (as
`/ticket close` and the closed card let them), and add or remove people while `MEMBERS_MAY_ADD` is on. A manager who
can't act reads, and the ticket's window says why in one line (`missing_line`). Volunteer staff without Manage Server
don't get the page: they keep the staff cards and `/ticket` commands.

- Each list says its order in a line above it (or its window's line).
- **Open**: the open tickets, waiting on staff first, then unclaimed, then by priority, then the longest waiting;
  Show (all, waiting on staff, unclaimed, mine, waiting on the member, closing soon) and Type filters; search by name,
  ID or number. **Closed**: the closed tickets, newest first, with When, Type and Rating filters. **Stats**: 7 days,
  30 days and all time, as `/ticket queue`'s Stats (`statsOf`: counts exact, times from the newest 5,000 tickets; the
  page counts a removed type's tickets too, the card only the types the viewer handles), tickets a day for 30 days in
  the server's time zone, open now by type (waiting on staff, unclaimed), and the staff for 30 days. **Settings**: what
  needs fixing (`core.problems`), Ping me, every Tickets setting from /settings, the types' teams, posting and updating
  panels, the FAQ, and Who's pinged (a fold: whom a new ticket of each type pings, read only once it's opened, as it
asks Discord about the first 3 people on each type's ping list, then "and N more on the list"). A ticket of a type taken out of `config.ts` shows with "(type removed)" and can still be closed.
- **Ticket** window (a click on a row): where an open one stands, its priority, who has it, the first answer, how a
  closed one ended (reason, outcome, rating, the member's comment, the AI's summary, the transcript), the form's
  answers, staff notes (the newest 15, and Add a note), the newest 50 messages in a fold (read from Discord only while
  it is open; the fold sits in an untitled Section so a tall window can't squeeze it shut, until the renderer's own fix
  is on main), the people in it (Add someone, Remove from ticket), their other tickets (how many open and closed, each
  with when it opened), and the staff card's actions in a footer that stays in view: Claim (which lets them in too, so
  Join shows only beside someone else's claim, as "Join to help"), Take it over, Unclaim, Priority, Move, Close (now,
  or ask them first) and Reopen.
- **A new server** (before the module's tables exist): each read's `empty` is built from the code, so the page shows
  the ticket types, the panel to post, and every setting at its default, and the Open, Closed and Stats tabs say the
  next step (`start_line`, `stats_line`).

Data (read-only, `guild_id = ?` first; a field that doesn't apply is left out, never null):

- `tickets_overview`: `part` (top, stats, setup).
  - `top`: `open waiting unclaimed closed_today`, `longest` (how long the ticket waiting on staff the longest has
    waited, in words, as its queue row counts it, or "Nobody") and `longest_hint` (its number), `start_line` (only
    while there's no ticket and no panel posted). No Discord call.
  - `stats`: `periods` (`id label opened closed first_half first_most close_half rating`), `days` (`id day opened
    closed`), `by_type` (`id type open waiting unclaimed`: every type, then a removed one with open tickets), `staff`
    (`id user_id helped closed rating`), `ai_line`, `cap_line`, `stats_line` (only before the first ticket). No
    Discord call.
  - `setup`: `problems` (`id text at channel?`: tickets' own words by the problem's kind and purpose, never Discord's
    or the host's; core's own words only for a post the bot isn't added to, may not post in, can't see, or whose
    channel is gone; and the channel's id to show as a mention), each
    setting by its key (`staffRoles logChannel transcriptChannel where category maxOpen blockedRole pingRole ai
    faqChannel remindStaff quietClose deleteAfter ratings transcripts`), `role_pings faq_here faq_text faq_empty_line helpdesk_line` (`faq_empty_line`
    while the AI is set to answer and has no FAQ words or FAQ channel to answer from),
    the viewer's pings (`can_ping pinged ping_line no_ping_line`), `ping_role_line`, `types` (`id type form_line
    handled_by team`; `handled_by` is Discord markdown of role mentions), `panels` (`id title offers_line`), `posted`
    (`id message_id channel_id panel_title posted_at stale`). One fetchMember for the viewer, the panel poster's Manage
    Server while Ticket staff is empty, and a listRoles while Ping a role is set.
  - `pinged`: `pinged_types` (`id type pinged`; `pinged`, Discord markdown of user mentions, is whom a new ticket of
    the type pings now, as the ping finds them: people on its ping list or `PING_USERS` who are staff for the type
    right now, else the server's owner, or nobody with `OWNER_FALLBACK` "no-staff-channel" and a staff channel). Only
    the first 3 on each type's list are checked, then "and N more on the list" (the owner is said only when the whole
    list was checked): one fetchMember for each of those (each read once), at most 3 a type. Only Who's pinged's fold
    reads it, and a fold keeps its data once opened, so a live page reads it again on every refresh after that.
- `tickets_tickets`: `view` (open, closed, member), `page` (1,000 at most), `limit` (25 at most), `q`, `show`, `type`,
  `when`, `rating`, `member`, `except`. `rows`, `total`, `type_choices`. Each row has `id number ref title type_name
  name avatar opener_id opened_at removed`; open rows `stands stands_tone priority priority_tone claimer_id?`; closed
  rows `closed_at closed_by? took stars?`; member rows `stands` (the queue's words for an open one) and `opened_line`. No Discord call.
- `tickets_ticket`: `number`, `part` (messages). The window's facts and lists (`ticketOutput` in `dashboard.ts` is the
  whole list: `stands_line priority_tag has_line` only while open, `closed_at took_line` and the ending only once
  closed), `move_choices close_choices`, the window lines (`close_line reopen_line take_line missing_line others_line notes_line`) and
  `can_join can_claim can_take can_unclaim can_note can_priority can_move can_close can_reopen can_add` (each true
  only when the viewer may act and it applies; a flag only hides a button), and on one's own ticket
  `notes_hidden_line` in place of `notes` and `summary`. One fetchMember (the viewer's staff check). `part:
  "messages"`: `messages messages_line`, one fetchMessages, cleaned (no mentions, links, timestamps or ids).

Every word the page shows that a person, a module or Discord wrote goes through one cleaner (`words` in
`dashboard.ts`): no control, direction or zero-width characters; a person, role or channel mention, a time, a command
and an emoji become words, and a bare id of 15 digits or more becomes "someone".

Methods (both need Manage Server, asked fresh; each answers `{ done }`, the words to show after the press). Tickets'
share of the all-in-one is 3 data and 3 methods, so one method is free.

- `tickets_act`: `action` and its args. Each is the card's own action through the same plain function (staff.ts,
  close.ts), which checks again who may (`ruleOf` names the rule) and that the ticket is open (or closed): `join`,
  `claim`, `take`, `unclaim`, `note` (`note`), `priority` (`priority` 0-3), `move` (`to`: a type id), `close` (`how`:
  now or ask, `reason`), `reopen`, `add` (`tickets_member`, a member picker: `/ticket add-member`), `remove` (`member`:
  `/ticket remove-member`), and `pings` (`on`: the state wanted, never a toggle: the Ping me button's; turning them off says when a type's new
  tickets now ping the server's owner, counting only the people a ping would still reach, as Who's pinged does). The page also
  re-checks the state its window showed (it's yours already, nobody has it, a close request already out, it's that
  type already). A busy Discord before a claim or move changed anything in Discord is a refusal ("try again"), and the
  press again does it all once; after a step Discord can't take back (the cards say who has it, a rename), the claim
  or move stands and what's left to say in the ticket is said a minute later (an `again` timer), so a press again
  never says or renames it twice. The card's buttons behave the same.
- `tickets_setup`: `action`: `settings` (`form`: staff, opening, ping, quiet, ratings, transcripts or ai, and its
  fields: each value checked as /settings checks it, `core.checkSettingIn` for a channel or role, nothing saved when
  one doesn't fit, `core.setSetting` for each that changed, then the module's own `settingsChanged` once with them),
  `team` (`type`, `tickets_team`: its "{Type} team" setting), `panel` (`panel` and `tickets_channel` to post a panel,
  or `message` to update a posted one: `/ticket panel`'s post, which also puts the poster on the ping lists), `faq`
  (`faq`, `tickets_faqChannel`: the setup card's FAQ and the FAQ channel setting; refused with the help desk). A new
  FAQ channel is saved only when the caller can read it (View Channel and Read Message History there, read fresh): the
  AI reads its messages and answers ticket openers from them. Refused in plain words when they can't, or when Discord
  won't say (then /settings in Discord, whose picker shows only the channels they see). The FAQ box sent back
  unchanged keeps the FAQ as it was typed. A picker
  field's name starts `tickets_` so it can't clash with another module's page in an all-in-one bot.

Camel's app (docs/operations/camel-app-rules.md): tickets kicks and bans nobody and sends no invites. Its one DM is
the transcript to the opener when `TRANSCRIPT_DM` is on; on Camel's app it reaches only an opener who used the bot in
the last 7 days, within the DM caps, and a refused one is skipped (the transcript is still posted for the staff). The
page sends no DM.

Safe to change: the page's layout and its fixed words (keep each true for every ticket it shows on), which tabs show
and their order, page sizes (`pageOf`), and the words in `PAGE`. Types, their questions and panels stay in
`config.ts`: the page says to ask camel-builder for those.

Not safe to change, as bots keep old copies of the page: a released handler's name, args and fields (add-only: new
names, optional args and fields are free); `needs` (only grows); the checks inside each plain function (who may for
the type, timed out, the ticket's state, read fresh); `guild_id = ?` on every read; data stays read-only (no write,
no send). A refusal goes through `who.refuse` with `PAGE` words, never a card's text, which holds mentions. A safety
fix never touches a handler's shape.

## For other modules (docs/templates/seams.md)

- On the bus, tickets listens to `tickets:open` (open one for someone, with your heading, answers, lines and one row
  of your own buttons; it answers `{ opened }` or `{ refused }`), `tickets:update` (new lines or row; `side` counts as
  that side writing), `tickets:close` (with an outcome) and `tickets:ping`. It emits `tickets:opened`,
  `tickets:closed` and `tickets:rated`. Act only on your own tickets (`from` your id, or a type you brought).
- Through the registry, `core.module("tickets")`: `isTicketStaff(guild, user, type?)`, `ticketIn(guild, channel)`,
  `getTicket(guild, number)`, `faqText(guild)`.
- A plain `tickets:open:<type>` button on your own message opens that type, as from the panel.
- With the help desk in the bot, its notes are the only FAQ, and its Ask the staff hand-off opens the ticket.

## Where to change what

- **Add, rename or remove a ticket type, or change its questions** ("an Order ticket that asks for the item"):
  `TICKET_TYPES` in `config.ts`. Never change an `id` in use. Each type with questions is one form; a bot has 25.
- **Any words, or another language**: `TEXT`, `PANELS`, `FORMS` and a type's `welcome` in `config.ts`. The AI already
  answers in the member's language (`AI_INSTRUCTIONS`).
- **"Ping @Support when a ticket opens"**: set `ROLE_PINGS = true` in `config.ts`, then the server picks the role in
  /settings, **Ping a role**. It must allow anyone to mention it, and it pings in the staff channel only (a role
  mentioned inside a private thread would add all its members to it). Staff can also press **Ping me for new tickets**,
  which needs no setup; for a one-server bot, `PING_USERS` in `config.ts` pre-fills the list with user ids (they are
  pinged only while they are ticket staff).
- **Channels in a Tickets category instead of threads**: /settings (Tickets are, Category). The default is `where` in
  `settings.ts`.
- **Different panels in #support and #shop**: `PANELS` in `config.ts`; `/… ticket panel` then asks which goes there.
- **A banner on the panel, another color**: `image` and `color` of the panel in `PANELS`.
- **Answer questions from our rules with AI**: `FAQ` in `config.ts`, or the FAQ channel in /settings, or Add your FAQ
  on the setup card. Stricter or looser: `AI_ANSWER_AT`.
- **"Close after 12 hours of no reply", "remind staff after 30 minutes"**: /settings (Close quiet tickets after, Remind
  staff after); defaults in `settings.ts`.
- **DM the member the transcript**: `TRANSCRIPT_DM` in `config.ts` (it asks servers for Manage Messages).
- **Only Level 10+ can open Partnership tickets**: `rolesNeeded` on the type in `TICKET_TYPES` (role ids).
- **When claimed, only the claimer can talk**: `CLAIM_LOCKS` in `config.ts` (channel tickets only).
- **Name tickets after the member**: `NAME_FORMAT` (`"{type}-{user}"`).
- **The owner pinged only without a staff channel**: `OWNER_FALLBACK` in `config.ts`.
- **A staff leaderboard, more stats**: `statsOf` in `queue.ts`, which `/ticket queue`'s Stats card and the page share.
- **Which files from a form are kept on the welcome card**: `FILE_TYPES`, `FILE_MAX` and `FILES_MAX` in `config.ts`.
- **The look of a card**: `cards.ts`. Tables and queries: `store.ts` (`TICKET_COLUMNS` is the ticket table; once a bot
  has shipped, add changes to `MIGRATIONS` as new statements at the end).

## Tests a change updates

The tests are `tests/templates-tickets.test.ts` (the spec's scenarios, numbered like docs/templates/tickets.md section
13), `tests/templates-tickets-round1.test.ts` and `tests/templates-tickets-round2.test.ts` (one test for each fix after
each review). Run all three after a change, one file at a time: `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<file>`. Tests quote
the default copy and types, so a change to them is a change to the tests that name them:

| You change | Update |
| --- | --- |
| A type's name, questions or id (`TICKET_TYPES`) | Scenarios 1-5, 12-15, 19-22 and 24-31 (the panel's buttons, the Support and Report forms, Report's list of pingers), "45" (Move to Report) and the files test |
| Any words (`TEXT`, `PANELS`, `FORMS`, a type's `welcome`) | Every test that quotes the old words: search the test files for them |
| `ROLE_PINGS` or Ping a role | "Ping a role (ROLE_PINGS on)", and the two `ROLE_PINGS` tests in the round-1 file |
| `FAQ`, `AI_ANSWER_AT`, `AI_MAX_ANSWERS`, `AI_INSTRUCTIONS` | Scenarios 32-41 and the second-answer test |
| "Remind staff after", "Close quiet tickets after" (`settings.ts`) | Scenarios 48-51 (a reminder at 1 hour, a close request at a day) |
| `NAME_FORMAT`, `CLAIM_LOCKS`, `MEMBERS_MAY_ADD` | Scenarios 19-22 (thread and channel names `support-1`), 42-47, and the Move test (`report-1`) |
| `COOLDOWN_MS`, `BURST`, `maxOpen` | Scenarios 12-18 and the cooldown test in the round-1 file (other tests clear `core_cooldowns` to open twice) |
| `OWNER_FALLBACK`, `PING_USERS`, `PING_MAX` | Scenarios 24-31 |
| `TRANSCRIPT_DM`, `TRANSCRIPT_MAX`, `RETENTION` | Scenarios 52-59, 68, and the round-1 transcript DM and retention tests |
| `rolesNeeded` on a type | The `rolesNeeded` test in the round-1 file |
| `FILE_TYPES`, `FILE_MAX`, `FILES_MAX` | The files test in the round-1 file |
| The stats (`queue.ts`) | Scenario 66-67 and the 5,000-ticket stats test |
| A column or table (`store.ts`) | The no-prototype-migrations test and any test that inserts rows by hand |
| The page, its handlers or `PAGE` words (`page.tsx`, `dashboard.ts`) | `tests/templates-tickets-page*.test.ts`, which also hold the page's fixed labels to the cards' words |

The checks that need no change: every catalog entry with tickets must still check with no problems and no warnings
(the first test in `tests/templates-tickets.test.ts`), and the module stays under its 135 KB ceiling.

## Tables (`store.ts`)

`tickets_tickets` (guild_id, number: who, where, its cards, state, people's words as JSON; `checked_at` is when the daily
sweep last found its thread or channel there), `tickets_state` (guild_id:
the next number, the setup person, overflow categories, the AI-off hour, recent opens), `tickets_pings` (guild_id,
user_id, type: `on`), `tickets_panels` (guild_id, message_id), `tickets_faq` (guild_id: the typed FAQ and the FAQ
channel's text). Answers, notes, reasons and summaries are wiped 90 days after a ticket closes, and rows at 400.

The bot needs Manage Threads (threads) or Manage Channels and Manage Roles (channels), and Manage Roles to add people
to a ticket. Refusals show on the Tickets page of /settings.
