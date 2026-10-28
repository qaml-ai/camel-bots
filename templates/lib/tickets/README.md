# Tickets

Staff post a panel with `/… ticket panel`. Members pick a ticket type on it (a button each, or a select when there are
more than four), answer that type's form if it has one, and get a private ticket: a thread in the panel's channel, or a
private channel. Staff claim it, let people in, and close it; a closed ticket's messages go to the log channel as a file.

## How it works

- **Opening**: one open ticket of each type a person (the cap is a setting). The ticket is named `<type>-<number>`
  (`support-12`); numbers count up in each server. Its first message thanks them, shows the form's answers, names the
  ticket staff roles, and has **Claim** and **Close** buttons. The log channel gets an alert with a **Join** button.
- **Staff pings**: camel bots ping people, never roles: a role mention shows but doesn't notify. So staff hear of new
  tickets from the alert in the log channel. A private thread is hidden from staff without Manage Threads until they
  press Join (or someone adds them); a private ticket channel lets the ticket staff roles in from the start.
- **Claim** is for staff: a ticket staff role (this module's setting), a staff role from /settings' General page, or the
  server's owner. Buttons have no `requires`, so `isTicketStaff` in `staff.ts` checks.
- **Close** (who opened it, or staff) asks first. Then: the first message loses its buttons, the ticket says who closed
  it, the transcript is posted, and a thread is archived and locked, or a channel made read-only and deleted after
  `Delete closed channels after` (a core timer). A closed ticket is never reopened; its person opens a new one.
- **Transcripts**: up to the newest 1,000 messages, read 100 at a time while the event has time (`core.timeLeft()`), as
  a `.txt` file; the post says when the oldest were left out.
- A form opens before the bot runs (Discord's rule), so the cap is checked when it is sent.

## Commands (group `ticket`)

- `panel` (Manage Server, private): post the panel in this channel. The bot must be added there.
- `add-member member`, `remove-member member` (staff, in a ticket): let someone in, or take them out.

## Settings (/settings)

Ticket staff roles, log channel, threads or channels, ticket category (for channels), open tickets of a type a person
(1), delete closed channels after (1h), transcripts (on).

## Where to change what

- Ticket types, their emoji and description, and their forms' questions: `TICKET_TYPES` in `config.ts`. Each type with
  `questions` gets a form (`tickets-<id>`, 5 questions at most). Never change the `id` of a type in use.
- The panel's words and the button/select switch (`BUTTONS_UP_TO`); what a new ticket says (`OPENED_TEXT`) and a claim
  (`CLAIMED_TEXT`): `config.ts`.
- The look of the panel, the first message, the confirm and the staff alert: `views.ts`.
- Who counts as staff: `isTicketStaff` in `staff.ts` (to let the opener add people too, check
  `ticket.opener_id === event.user.id` in `memberCommand`).
- Opening (the cap, how the thread or channel is made): `open.ts`. Closing (what happens to the thread or channel):
  `close.ts`. The transcript's lines and size: `transcript.ts`.
- Defaults and new settings: `settings.ts`. Commands: `COMMANDS` in `index.ts`.
- Table (`store.ts`, `MIGRATIONS`): `tickets_tickets` (guild_id, number, type, opener, kind, channel, first message,
  status, claimed_by, answers and members as JSON, times). Add a column with a new migration at the end of the list.

The bot needs Manage Threads (threads) or Manage Channels and Manage Roles (channels): refusals show on the Tickets page
of /settings ("open", "close", "delete"), and posts to the log channel that fail ("log", "transcript").
