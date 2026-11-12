# Tickets

Private help tickets from a panel (docs/templates/tickets.md is the full spec). Someone with Manage Server runs
`/… ticket panel` in the channel where members should find it: the panel is posted at once, and a private card offers
three optional extras (staff roles, a staff channel, a FAQ). Members press a button, fill in a short form, and get a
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
  member writes, after 2 answers, or when the day's AI budget is used, and never closes a ticket on its own. Links the
  FAQ doesn't have and mentions are taken out of its answers. Everything runs in queued jobs.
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
- **A staff leaderboard, more stats**: `statsCard` in `queue.ts`.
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

The checks that need no change: every catalog entry with tickets must still check with no problems and no warnings
(the first test in `tests/templates-tickets.test.ts`), and the module stays under its 135 KB ceiling.

## Tables (`store.ts`)

`tickets_tickets` (guild_id, number: who, where, its cards, state, people's words as JSON; `checked_at` is when the daily
sweep last found its thread or channel there), `tickets_state` (guild_id:
the next number, the setup person, overflow categories, the AI-off day, recent opens), `tickets_pings` (guild_id,
user_id, type: `on`), `tickets_panels` (guild_id, message_id), `tickets_faq` (guild_id: the typed FAQ and the FAQ
channel's text). Answers, notes, reasons and summaries are wiped 90 days after a ticket closes, and rows at 400.

The bot needs Manage Threads (threads) or Manage Channels and Manage Roles (channels), and Manage Roles to add people
to a ticket. Refusals show on the Tickets page of /settings.
