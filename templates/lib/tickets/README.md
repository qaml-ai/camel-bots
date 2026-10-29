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
- **Who hears about it** (`staff.ts`): a ping list per type. Staff join it with **Ping me for new tickets** (on the staff
  channel's first message, on a staff card that pinged the owner, on their first Join or Claim, and in `/… ticket
  queue`). Whoever posts the panel is on it from the start. A type nobody asked for pings the server's owner, so every
  ticket reaches someone. With no staff channel, the pinged are added to the ticket and pinged there. **Ping a role**
  (a setting) also pings a role, when the server lets anyone mention it (the Tickets page says when it doesn't).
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
  staff, and the panel's poster while Ticket staff is empty. Who may press each button is the `ACTIONS` table in
  `index.ts`.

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
- **"Ping @Support when a ticket opens"**: the server picks the role in /settings, **Ping a role**. It must allow anyone
  to mention it. Staff can also press **Ping me for new tickets**; for a one-server bot, `PING_USERS` in `config.ts`
  pre-fills the list with user ids.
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
- **The look of a card**: `cards.ts`. Tables and queries: `store.ts` (`MIGRATIONS`: add a new statement at the end).

## Tables (`store.ts`)

`tickets_tickets` (guild_id, number: who, where, its cards, state, people's words as JSON), `tickets_state` (guild_id:
the next number, the setup person, overflow categories, the AI-off day, recent opens), `tickets_pings` (guild_id,
user_id, type: `on`), `tickets_panels` (guild_id, message_id), `tickets_faq` (guild_id: the typed FAQ and the FAQ
channel's text). Answers, notes, reasons and summaries are wiped 90 days after a ticket closes, and rows at 400.

The bot needs Manage Threads (threads) or Manage Channels and Manage Roles (channels), and Manage Roles to add people
to a ticket. Refusals show on the Tickets page of /settings.
