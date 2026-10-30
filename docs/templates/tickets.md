# Tickets

The spec for `templates/lib/tickets/`: private help tickets from a panel. It replaces the prototype's design (panel,
claim, close, transcript), keeps its customIds and command names where they still fit (the builder eval already uses
`tickets:open:<type>`, `panel`, `add-member` and `remove-member`, and the setting keys `staffRoles`, `logChannel`,
`where`, `category`, `maxOpen`, `deleteAfter`, `transcripts`), and adds what makes a ticket system work for a real
server: a panel that is up after one command, a ticket that always reaches a person, an AI first answer that knows
when to stay quiet, tickets that close themselves politely, ratings, staff stats, and a small seam on core v2's event
bus and registry (5.9) that other modules use to open tickets: store orders, moderation's appeals, the help desk's
"Ask the staff", verification help and prize claims.

Read with [README.md](README.md) (the format), [templates/README.md](../../templates/README.md) and
[templates/lib/core/README.md](../../templates/lib/core/README.md) (what core gives), and
`src/runtime/bot-sdk.d.ts` (every platform call named here is in it, or is listed in section 11).

## 1. Who it's for

**What people build.** 338 of 1,721 published bots (20%) include tickets, the second most common kind after
moderation; 105 are mainly a ticket bot. Tickets rarely come alone: 161 of the 338 also moderate, 79 manage staff
(applications, ranks), 70 welcome, 60 verify, 53 run a store, 50 have games. 213 of the 338 (63%) run on their own
Discord app, often named for the server ("Liberty Support V2", "Sp Store - Ticket"); 125 on the shared camel app.

What their descriptions ask for (share of ticket bots naming it; summaries are one line, so these are lower bounds):
staff ping 37%, ticket types (order, appeal, report, partner, application) 29%, private channel 28%, claim 13%, AI
first answer 11%, close 9%, transcripts 7%. Store bots add order tickets (62% of stores), payment info and reviews or
"vouches"; staff bots add applications reviewed by staff. Communities: roleplay (ER:LC, FiveM, city RP: 34 bots),
Roblox and game shops (about 50, several paid by Pix in Portuguese), Minecraft SMPs, creators.

**How they're used.** Most servers are small: of the 245 ticket bots whose server size is known, the median's
biggest server has 19 members; 38 have one of 100 or more, 5 of 1,000 or more (the largest 21,873). 262 had events
in the last week, 89 reached 5 or more people.
Ticket bots get built far more than they get used: 38% were used by someone other than the owner, and only 5% were
still used in their second week, the lowest of any kind. A ticket is a rare event in a small server, so the template
has to work the first time someone presses the button, weeks after setup, with permissions that changed since.

**Its jobs for a server.**
1. Give members one obvious, private way to reach the staff, sorted by what it's about.
2. Make sure a person on the staff hears about it and answers, and that nothing waits forever.
3. Answer the easy questions without a person, when the server has said what the answers are.
4. Close tickets cleanly, keep a record, and tell the staff how they're doing.

**Who touches it.**
- **The owner** (Manage Server): runs `/ticket panel` once, maybe picks staff roles, a staff channel and a FAQ on the
  card it answers with, and may never open /settings.
- **Staff**: hear about tickets in their staff channel or the ticket itself, join, claim, answer, write notes, take
  over, move, close, read stats in `/ticket queue`.
- **Members**: press a button, maybe fill in a short form, talk in their ticket, rate it.

## 2. What's out there

How the most-used ticket and modmail bots work (their docs and listings, read 2026-10-28). Ideas only.

**Panels.** A message with a button per ticket type, or a dropdown when there are many. Several panels per server, in
different channels, each with its own types. Many bots let staff design the panel's embed on a web dashboard.

**Types ("categories").** Each type has its own name, staff roles, welcome message, form, and often its own Discord
category for its channels. Forms (Discord modals, up to 5 questions) are asked before the ticket opens.

**Where a ticket lives.** Channel mode (a private channel per ticket, under a category) is the classic. Thread mode (a
private thread in the panel's channel) is newer and avoids channel clutter and the 50-channels-a-category limit, but
in most bots it loses features: no claiming, no permission changes, no add or remove, and staff must each press a
Join button in a notification channel, because a private thread starts with no staff in it. One bot offers "on-call"
staff who are added to every new thread automatically.

**Claiming.** Claim and unclaim; options to rename the channel on claim, move it to a "claimed" category, make it
read-only for the rest of the team, or let only the claimer close it. Transfer to another type ("escalate"), which
re-applies that type's permissions and can unclaim.

**Closing.** Close with a reason; a "close request" the member accepts or declines with buttons; auto-close on
inactivity, on no first response, or when the opener leaves; "awaiting member" categories; reopen; delete after a
delay. Some run per-panel automations ("if no message from the owner in 24 h, close").

**Transcripts.** Usually HTML pages, sometimes hosted on the bot's site, sent to a log channel and sometimes to the
member. Free tiers often keep them 30 days or only on request.

**Ratings.** 1-5 stars after close, sometimes with an exit-survey form; averages and per-star counts on an analytics
page.

**Staff stats.** Tickets handled, first response time, time to close, ratings per staff member, mostly on paid plans.

**Guards.** One open ticket per type, blacklists, account-age and server-age gates, support hours that close the panel
outside them, cooldowns.

**AI.** Paid add-ons that answer from a knowledge base or the server's docs when a ticket opens, then hand off to
staff. The lesson their builders write about: answer only when confident, treat "I don't know" as a good outcome,
let staff take over at any point, and stop talking once they do.

**Modmail.** A member DMs the bot; the bot opens a staff-only channel or thread; every later DM is relayed there, and
staff replies are DM'd back, often anonymously. Snippets (saved replies), scheduled close ("close in 2 hours"),
blocking, account-age gates, and a log link on close.

**What admins like.** One-click panels, forms that make members say what they need, private threads that keep the
channel list tidy, transcripts, claiming so two staff don't answer at once.

**What they complain about.**
- The basics behind paywalls: transcripts, ratings, analytics, more than a few panels.
- Staff never hear about thread tickets: role pings need the bot to hold Mention Everyone, most support roles aren't
  mentionable, and in thread mode each staff member must join by hand.
- Thread mode losing claiming and add/remove; categories filling at 50 channels.
- Members who open a ticket and vanish; tickets that sit open for weeks; troll and spam tickets.
- Dashboards and command lists that feel dated or too complex for a small server.

**Discord's own features that matter.**
- **Private threads** can only be made in text channels. Only their members and people with Manage Threads see them;
  camel-bots makes them with `invitable: false`, so members can't pull others in by mentioning them. A server has up
  to 1,000 active threads, which don't count toward its channel limits. Threads archive after 1 hour to 1 week of
  quiet; a new message unarchives one unless it is locked; a locked thread takes messages only from Manage Threads.
  In an archived thread slash commands don't work. Members need Send Messages in Threads in the parent channel to
  write in their ticket.
- **Private channels**: 500 a server, 50 a category. camel-bots allows 200 bot-made channels per server.
- **Forum channels**: every post is public, so a forum can't hold private tickets (and camel-bots can't make a forum
  post yet).
- **Role pings** need the sender's Mention Everyone permission or a mentionable role. camel-bots sends with
  `allowed_mentions: users`, so its bots ping people, never roles or @everyone.

## 3. Principles

1. **One command, and the panel is up.** `/ticket panel` posts a working panel at once and checks the channel's
   permissions as it posts. The private card it answers with says in one sentence what happens next ("you'll be added
   to each new ticket and pinged"), then offers three optional extras (staff roles, a staff channel it can make
   itself, the FAQ). A 19-member server needs nothing more. Every failure later shows on the Tickets page of /settings
   in plain words, with the fix, and the member who hit it is told honestly.
2. **Every ticket pings at least one person, by name.** camel-bots can't ping roles, and a role ping is noisy anyway.
   Staff opt in with **Ping me for new tickets**, offered where staff already are: the staff channel's first message,
   any staff card that pinged nobody, their first Join or Claim, and `/ticket queue`. Whoever posts the panel is on
   the list from the start. A type with nobody on its list pings the server's owner, so no ticket goes unseen. A
   ticket nobody answers pings again. Without a staff channel (the small-server default), the people pinged are added
   to the ticket itself, where they can answer straight away.
3. **The AI answers only what the server's FAQ answers, then gets out of the way.** A `ctx.decide` check first asks
   whether the FAQ covers the question; only then does `ctx.ai` write an answer, with "Yes, close my ticket" and "I
   need a person" under it. It stops for good the moment a staff member writes, after two answers, or when the AI
   budget is used. It never closes a ticket unless the member says so.
4. **One cheap AI triage per ticket.** The same `ctx.decide` call rates urgency (low, normal, high, urgent). Priority
   sets how soon staff are reminded and the queue's order; staff change it with one click.
5. **Tickets end politely and leave a record.** When the staff answered last and the member goes quiet, the bot asks
   before it closes. Closing takes a reason the member sees. Then a rating, a 24-hour window to reopen or get a copy,
   and a transcript file with a two-sentence AI summary for the staff.
6. **Everything the paid tiers sell is built in, in Discord.** Transcripts, ratings, notes, take over, staff stats
   and the queue are part of the template, with no dashboard to learn.
7. **Other modules reach tickets through core, not through each other's files.** A store's order, moderation's
   appeal and a giveaway's prize claim emit `tickets:open` on core v2's event bus, with their own answers and staff
   buttons; tickets does the rest. The help desk's "Ask the staff" is a plain tickets button, and tickets reads the
   hand-off, and the help desk's notes as the bot's one FAQ, through core v2's read-only registry (5.9).
8. **Private by default; people's words expire.** Members see only their own tickets. Staff notes never reach the
   member. Form answers, notes, reasons and summaries are wiped 90 days after a ticket closes, and rows at 400. The AI
   is on by default and the setup card says so in plain words; ticket text goes to camelRun with data collection
   denied.

## 4. Out of the box

### The moment it's added

A bot made from this template has three ticket types in code (Support, Report a member, Appeal), one panel offering
them, tickets as private threads, AI set to "also answers first" (which only sorts by urgency until the server gives a
FAQ), and no staff roles or channels (server ids can't be defaults). Nothing is posted until someone with Manage
Server runs `/ticket panel`.

When that person runs it and does nothing else:
- The panel appears in that channel at once. Tickets open as private threads under it.
- That person counts as ticket staff until Ticket staff roles are picked, and is on the ping list for every type.
- With no staff channel, each new ticket adds the people on the ping list to its thread and pings them there. So the
  owner of a 19-member server is pinged in every new ticket and can answer right there, with no further setup.
- AI urgency sorting runs (it needs no FAQ). AI answers wait for a FAQ.

### The two-minute setup: the card `/ticket panel` answers with

A private card (5.1) under the "panel is up" line, each part optional:
1. **Want others to help?** A role picker. Sets Ticket staff.
2. **Want a staff channel?** **Make one for me** creates a private `#ticket-staff` channel that the staff roles and
   this person can see (the bot owns it, so it can always post there), or a channel picker. A picked channel gets the
   staff channel's first message at once (with **Ping me for new tickets**), so a channel the bot can't use is caught
   here, not at the first ticket, and one that everyone can see gets a warning.
3. **Want the AI to answer simple questions?** A form for up to 4,000 characters of questions and answers. The FAQ
   channel setting in /settings is the other way.

Run again in a channel that already has the panel, it updates that panel in place instead of posting a second one,
and shows the same card with what is set.

### A small server, start to finish

Every line a 19-member server sees when the owner, Ada, runs `/ticket panel` in #help and changes nothing, and Bo
opens a ticket two weeks later. The exact words are in section 5; this is the whole set.

1. **#help, public, the panel:** `## 🎫 Need help?` · "Pick what it's about below. You'll get a private ticket that
   only you and the staff can see." · one line a type ("🛟 **Support** · Questions and problems with anything here.",
   "🚩 **Report a member** · Report someone breaking the rules.", "⚖️ **Appeal** · Ask us to look again at a
   warning, mute or role.") · buttons Support, Report a member, Appeal.
2. **Ada, privately:** `## ✅ Your ticket panel is up` · "Members press a button on it to open a private ticket. It
   opens as a thread in this channel, and only they and the staff can see it." · "You'll be added to each new ticket
   and pinged there. Press a button on the panel to see what members see." · the three optional extras · "-# The AI
   reads new tickets to sort them by how urgent they are. It answers questions only once you add a FAQ. You can turn
   it off on the Tickets page of /settings."
3. **Bo presses Support:** the form "Support ticket", one box "What do you need help with?" ("Tell us what happened
   and what you've tried.").
4. **Bo, privately:** "Your ticket is open. Go to #support-1."
5. **In #support-1 (Bo and Ada):** `## 🛟 Support ticket #1` · "Thanks, @Bo. Here's what you told us. A staff member
   will answer soon, and you can add more here." · his answer · "⏳ Waiting for the staff since <t:…:R>." · a Close
   button (no Claim: Ada handles tickets alone) · "-# Only you and the staff can see this ticket." Then a second
   message: "🔔 @Ada, a new ticket is waiting."
6. **If Ada hasn't answered in an hour** (15 minutes if the AI rated it urgent): "⏰ @Ada, this ticket has waited 1
   hour for an answer." Once more at 4 hours, then no more.
7. **Ada answers and Bo goes quiet for a day:** "@Bo, this ticket has been quiet for a day. Is there anything else we
   can help with? If not, it closes by itself <t:…:R>." · Yes, close it · I still need help.
8. **Closed** (by either, with Close, or by itself a day later): `## 🔒 Ticket closed` · "Closed by @Ada. Reason: Role
   given." · "**How did we do?** Your rating helps the staff." · five star buttons · Reopen · Get a copy · "-# You can
   reopen this ticket or get a copy until <t:…:R>." After a rating: "Thanks for rating it ★★★★☆." · Add a comment.
9. **A day later:** the buttons go, the last line becomes "-# Closed <t:…:R>.", and the thread is archived (locked,
   still readable by Bo and Ada).

What can go wrong for them, and what they see: the panel channel isn't a text channel (refused at step 1 with how to
fix it); members can't write in threads there (a warning on Ada's card at step 2); the bot lost a permission since
(Bo is told "I couldn't open your ticket, because I'm missing a permission in this channel. Please tell a staff
member about it.", and the Tickets page says which one); Bo already has a Support ticket open, or opened one a minute
ago (told where it is, or when he can).

### What most servers never change

One open ticket of a type per person, a minute between new tickets, staff reminded after an hour without an answer
(15 minutes for urgent ones), quiet tickets asked after a day and closed after two, ratings on, transcripts on, closed
ticket channels deleted after a day, closed threads locked and kept.

## 5. Members' side and staff's side

Words in this section are the template's defaults, kept in `config.ts` (`TEXT`, `PANELS`, `TICKET_TYPES`) so
camel-builder can change or translate them. `{…}` are filled in; `<t:…:R>` is a Discord relative time. "@Alex"
stands for a user mention (it pings); "#support-12" for a channel mention. Every card is a Components V2 layout
built with core's `card()` unless a component list is given. Customids start `tickets:` and stay under 60 characters.

### 5.1 Setup card (`/ticket panel`, Manage Server, private)

Command: `panel`, group `ticket`, "Post the ticket panel here and set up tickets", `requires: ["manageServer"]`,
ephemeral. Outside a server: "Tickets work in a server. Run this in one."

**Running it posts the panel first**, in order:
1. With more than one panel in `PANELS`, nothing is posted yet: the card is only `## 🎫 Which panel goes here?` and a
   select `tickets:setup:panel` (one option per panel: its title, "Offers Support, Report a member and Appeal").
   Picking one carries on from step 2 with it. With one panel (the default), it's that one.
2. Thread mode: `getChannel(event.channel)`. Not a text channel: the card says "Private threads can only be made in a
   text channel. Run this in a text channel, or switch tickets to channels on the Tickets page of /settings." and
   nothing is posted. @everyone's overwrite denies `threads` (Send Messages in Threads): post anyway, and warn (item 4
   below). getChannel failing is not a reason to stop: post and skip the check.
3. A panel with this id is already stored for this channel: edit it to the current layout (`ctx.discord.edit(message,
   …, channel)`) instead of posting another. The edit fails (it was deleted): forget it and post a new one.
   Otherwise `core.post({ purpose: "panel" })` the panel (5.2). Failure: the card says "I couldn't post the panel
   here. {post's text}" (core words it: not added, no permission), and nothing is stored.
4. Store it in `tickets_panels`. Put the person on the ping list for every type (unless they turned pings off
   before: running it again to update a panel doesn't undo that), and record them as the setup person
   (`tickets_state.setup_by`) if there is none yet.

**The card** (one container, about 20 of 40 components). Every click edits it in place. It is private, so only the
person who ran the command (Manage Server, by the command's `requires`) can press its buttons; they need no check of
their own.
1. text `## ✅ Your ticket panel is up` (an existing panel was updated: `## ✅ The panel here is up to date`)
2. text, how tickets open. Threads: "Members press a button on it to open a private ticket. It opens as a thread in
   this channel, and only they and the staff can see it." Channels: "…It opens as a private channel in {category},
   and only they and the staff can see it." Channels with no category: "…It opens as a private channel at the top of
   your channel list. Pick a category on the Tickets page of /settings to keep them together."
3. text, who hears about it. No staff channel: "You'll be added to each new ticket and pinged there. Press a button
   on the panel to see what members see." Staff channel: "New tickets show up in #ticket-staff. Pinged for them: @Ada,
   @Sam." (as small text with `-#`; mentions in an ephemeral card ping nobody)
4. text, warnings, only when they apply, one line each: "⚠️ Members can't write in threads here. In this channel's
   settings, allow Send Messages in Threads for @everyone, or members won't be able to answer in their tickets."
5. separator
6. text `**Want others to help?** Pick your staff roles.` then, with none: "Until you do, only you and the server's
   owner can handle tickets." (the person is the owner: "Until you do, only you can handle tickets."; with General's
   staff roles set, they're named too: "…only you, the owner and @Moderators…"); with some: "They can join, claim
   and close tickets."
7. row: roleSelect `tickets:setup:roles`, placeholder "Pick your staff roles", min 0, max 10, defaults = Ticket staff.
8. text `**Want a staff channel?** Staff see every new ticket there, with a button to join it. It helps once more than
   one person answers.` With one: "Now: #ticket-staff."
9. row: channelSelect `tickets:setup:channel`, placeholder "Pick a staff-only channel", channelTypes text, max 1,
   defaults = Staff channel.
10. row (no staff channel yet): button `tickets:setup:make` "Make one for me", emoji 🛠️, secondary.
11. text `**Want the AI to answer simple questions?** Add your FAQ, and the AI answers from it before a person does.`
    With one: "Your FAQ has {n} characters." and its first 300 characters as `-#` small text (a form can't start
    filled in); with an FAQ channel, "It also reads #faq." With the help desk in the bot (5.7) instead: "**Your FAQ
    is the help desk's notes ({n}).** Add more with /faq note." and no button.
12. row (no help desk): button `tickets:setup:faq` "Add your FAQ" (with one: "Replace your FAQ"), emoji 📝,
    secondary, `modal: "tickets-faq"`.
13. separator
14. text "-# The AI reads new tickets to sort them by how urgent they are. It answers questions only once you add a
    FAQ. You can turn it off on the Tickets page of /settings, with the rest of the settings." (with the help desk:
    "…It answers questions from the help desk's notes. You can turn it off…")

The clicks:
- **Roles picked**: saved to Ticket staff (core v2's `settingsChanged` then lets them into a staff channel the bot
  made, with `setPermissions`, however the setting was changed). With no staff channel, the card adds under item 6:
  "-# Tip: a staff channel lets them see new tickets. Press Make one for me."
- **Channel picked**: `getChannel` first. @everyone isn't denied View Channel there: the card says "⚠️ Everyone can see
  #x, so they'd see each ticket's details there. Pick a staff-only channel, or press Make one for me." with a button
  `tickets:setup:anyway:<channel>` "Use it anyway" (secondary), and nothing is saved yet. Then (or on "Use it
  anyway") the staff channel's first message (5.6) goes there through `core.post` (purpose `staff`). Failure: "I
  can't post in #x. Add me to that channel, or press Make one for me." and the setting isn't changed. Success: saved.
- **Make one for me**: `createChannel({ name: "ticket-staff", members: [clicker], roles: Ticket staff (≤ 24),
  topic: "New tickets show up here. Only staff can see this channel." })`, saved as Staff channel, then the staff
  channel's first message. Card notice: "Made #ticket-staff. Only staff can see it." With no staff roles yet: "Made
  #ticket-staff. Only you can see it for now. Pick staff roles above and they'll be let in."
- **Add your FAQ** opens form `tickets-faq`: title "Your FAQ", one paragraph field `faq`, label "Questions and
  answers", description "The AI answers only from this. Write it as you'd tell a new member.", max 4,000, required
  false, placeholder "Q: How do I get verified? A: Press Verify in #welcome." Saved to `tickets_faq.text` (empty
  clears it). Card notice: "Saved. Your FAQ has {n} characters." (emptied: "Your FAQ is cleared. The AI only sorts
  tickets now.")

### 5.2 The panel (public)

From `PANELS` (config): each panel has `id`, `title`, `text`, `types` (ids), optional `color` and optional `image`
(an https picture, a banner many servers want: a gallery of one at the top). Default:
`{ id: "main", title: "🎫 Need help?", text: "Pick what it's about below. You'll get a private ticket that only you
and the staff can see.", types: ["support", "report", "appeal"] }`. A type need not be on any panel: another module's
button or event can still open it (5.9).

- **Up to 5 types: buttons.** Container: text `## {title}`, text `{text}`, text with one line a type
  `{emoji} **{name}** · {description}`, separator (no divider), one row of buttons `tickets:open:<type>` (label the
  type's name, its emoji; the first primary, the rest secondary; `modal: "tickets-<type>"` when the type has a form).
  About 10 components.
- **6 to 25 types: a select.** Container: title, text, row with select `tickets:open`, placeholder "What is your
  ticket about?", an option per type (label `{emoji} {name}`, description its description). A select opens only one
  form, so a type with a form answers with a private card: `## {emoji} {name}`, "Answer a few questions to open your
  ticket.", button `tickets:open:<type>` "Fill in the form" (📝, primary, `modal: "tickets-<type>"`).
- `tickets_panels.version` keeps a hash of the panel's layout. A click on a stale stored panel (types or words
  changed in a release) re-renders it in place (`edit(event.message.id)`) after handling the click, so panels update
  themselves. Only a message in `tickets_panels` is re-rendered: a `tickets:open:<type>` button on another module's
  message (5.9) is left alone.

### 5.3 Ticket types and their forms

`TICKET_TYPES` in `config.ts`, in panel order. Each type:

| Field | Meaning |
|---|---|
| `id` | 1-16 lowercase letters, digits, `-`. In customIds, form names, ticket names, settings keys. Never changed once used. |
| `name`, `emoji`, `description` | Shown on the panel (description ≤ 100 characters). |
| `questions` | 0-5 form fields (`ModalField`: text, paragraph, select, radio, checkboxes, file). None: the ticket opens at once and the member writes in it. |
| `ai` | The AI may answer this type first (true by default). Off for anything only staff can decide. |
| `welcome` | The welcome text instead of the default (optional). |
| `rating` | Ask for a star rating when it closes (true by default). False leaves the closed card's star row out: the store's `order` type, whose own review asks instead. |

Types another module opens (`order` for the store, `prize` for giveaways, `request` for economy, `verify-help` for
verification, `appeal` for moderation's appeals) are ordinary types here, usually with no questions (the module passes
its own answers, 5.9) and `ai: false`; the store's `order` also has `rating: false` and is on no panel. camel-builder
adds them when it composes those modules. Applications is its own module, not a ticket type: with it in the bot, no
"Apply" type is added (applications runs its own threads, applications.md section 3).

Defaults:

- **Support** `support`, 🛟, "Questions and problems with anything here." Form `tickets-support` "Support ticket":
  `need`, paragraph, "What do you need help with?", required, min 10, max 1,000, placeholder "Tell us what happened
  and what you've tried." AI on.
- **Report a member** `report`, 🚩, "Report someone breaking the rules." Form `tickets-report` "Report a member":
  `who`, short, "Who are you reporting?", required, max 100, placeholder "Their name or @"; `what`, paragraph, "What
  happened?", required, min 10, max 1,000. Its `welcome` asks for screenshots in the ticket, where they stay:
  "Thanks, @Alex. Here's what you told us. If you have screenshots, add them here. A staff member will look at this
  soon." AI off.
- **Appeal** `appeal`, ⚖️, "Ask us to look again at a warning, mute or role." Form `tickets-appeal` "Appeal":
  `what`, short, "What are you appealing?", required, max 200, placeholder "A warning, a mute, a role…"; `why`,
  paragraph, "Why should we change it?", required, min 10, max 1,000. AI off.

Answers are stored as `{ label, value }`. Mentions typed in answers are shown, never pinged (`<​@` with a zero-width
space, as the prototype's `noPings`). A form can have a file field, but its file's link expires in about a day and
`ctx.fetch` keeps only files under 1 MB, so the defaults ask for screenshots in the ticket instead. A type with a file
field gets each file under 1 MB fetched and attached to the welcome card; bigger ones are listed with "Too big to keep
here. Please post it in this ticket."

Every type with questions is one manifest modal (`tickets-<type>`); a bot has 25 modals in all, and tickets itself
uses 5 more (close, staff close, note, rating comment, FAQ), so the defaults use 8. `config.ts` says so beside
`TICKET_TYPES`.

### 5.4 Opening a ticket

**Ways in.** A click on `tickets:open:<type>` (a panel's button, or the same button on another module's message), the
select `tickets:open` (a type without a form), a form's submit, `/ticket open`, or the `tickets:open` event from
another module (5.9: no form, the module passes its own answers). A `tickets:open:<type>` click that arrives without
its form's fields (the help desk's button has no modal) opens with the help desk's hand-off when there is one (5.9),
and otherwise, for a type with questions, answers with the private "Fill in the form" card (5.2). `/ticket open`
(anyone, private): "## Open a ticket" "What is it about?" and the first panel's buttons; with no panel posted in this
server: "Tickets aren't set up here yet. Ask the staff to post the ticket panel."

**Where it goes.** A thread goes in the channel of the newest panel offering its type. A type on no panel goes in the
channel where its button was pressed (verification's #verify), or the event's `channel`, or failing those the newest
panel's channel. With none of them: "Tickets aren't set up here yet. Ask the staff to post the ticket panel." A
channel goes in the Category for ticket channels (or its overflow).

Checks, cheapest first (each answer private):
1. Type gone from config: "That kind of ticket isn't offered any more. Pick another one from the panel."
2. Open tickets of this type ≥ "Open tickets per type": "You already have a {type} ticket open. Go to #support-12."
   (several: "…open. Go to #support-12 or #support-15.")
3. More than `BURST` (20) tickets opened in this server in the last 10 minutes: "A lot of tickets are opening right
   now. Please try again in a few minutes." and a problem on the Tickets page: "More than 20 tickets opened in 10
   minutes, so I paused new ones for a bit. If this is a raid, lock the panel's channel." (cleared by the next
   ticket that opens).
4. `fetchMember`, one call, only when Can't open tickets is set, core's shared raid mode is on, or another module
   opened it (5.9):
   - not in the server: "You need to be in {server} to open a ticket there."
   - has the Can't open tickets role: "You can't open tickets on this server. If you think that's a mistake, ask a
     staff member."
   - raid mode is on and they joined after it started: "Tickets are paused for new members for a little while.
     Please try again later."
5. `core.cooldown(guild, user, "open", COOLDOWN_MS = 60 s)`, last because it starts the wait: "You just opened a
   ticket. You can open another <t:…:R>."
6. When 2 or 5 refuse a form's submit (a form opens before the bot runs), the answer adds the member's answers so
   nothing is lost: "Here's what you wrote, so you can copy it." then each answer as a quote.

Then:
1. Number: `tickets_state.next_number` for the server, then +1 (rows get deleted later, so `max(number)` won't do).
2. **Who is pinged** ("the pinged" below): the type's ping list (`tickets_pings`), at most `PING_MAX` (10). Nobody on
   it: the server's owner (`getServer`). A ticket always pings someone.
3. Make the place:
   - **Thread**: `createThread(parent, { name: "{type}-{number}", private: true, autoArchive: 10080, members:
     [opener, …the pinged when there is no staff channel (≤ 9; each checked with fetchMember as staff for this type,
     and a ping-list row of someone who isn't any more is deleted)] })`.
   - **Channel**: `createChannel({ name: "{type}-{number}", category, topic: "{type name} ticket for {opener name}.",
     members: [opener, …the pinged when there is no staff channel], roles: the type's handlers (≤ 24 with the
     members), permissions: [{ user: opener, allow: ["attach", "embed", "history"] }] })`. A full category (Discord's
     50): make an overflow category named "{category name} 2" (then 3), kept in `tickets_state.overflow`, and say so
     on the Tickets page.
   - **Refused**: the member is told honestly and asked to pass it on, since a ticket that can't open is the one thing
     staff can't find out by themselves. A missing permission: "I couldn't open your ticket, because I'm missing a
     permission in #support. Please tell a staff member about it." The server's channel limits: "I couldn't open your
     ticket, because this server has too many ticket channels. Please tell a staff member about it." The Tickets page
     gets the fix in plain words (section 10), and with a staff channel a message there pings the pinged: "⚠️ @Bo
     couldn't open a {type} ticket. {the fix}" Nothing is stored.
4. The welcome card (5.5), sent into the ticket. Store the row, waiting on staff when there are answers, else waiting
   on the member (there's nothing to answer yet).
5. Tell the staff:
   - **Staff channel**: the staff card (5.6) through `core.post`, pinging the pinged, unless the AI may answer first
     (5.7: the type has `ai`, the AI setting is "Also answers first", there is a FAQ and no module opened it): then
     the card goes out without pings, and the triage either answers or pings (a few seconds later).
   - **No staff channel**: the pinged are already in the ticket. The line "🔔 @Sam @Kai, a new ticket is waiting."
     follows the welcome card, unless the AI may answer first: then they stay in it unpinged, see it in their thread
     list, and are pinged if it hands off.
   - **A staff channel that refuses** (deleted, access removed): the problem goes on the Tickets page and this ticket
     is handled as with no staff channel (the pinged are added with `addMember` and pinged in it).
6. AI on and there is text (a form, a module's answers, or a hand-off): queue a `triage` job (5.7). No text: the
   triage waits for the opener's first message.
7. Set the ticket's `check` timer (5.10).
8. `core.emit("tickets:opened", …)` (5.9).
9. Answer (a click, a form or a command; another module's event only when it asked tickets to answer): "Your ticket
   is open. Go to #support-12."

### 5.5 The welcome card (in the ticket, public)

Components:
1. text `## {emoji} {type name} ticket #{number}`
2. text, the welcome: no answers: "Thanks for opening a ticket, @Alex. Tell us what you need here, and add
   screenshots if they help. A staff member will answer soon." With answers: "Thanks, @Alex. Here's what you told us.
   A staff member will answer soon, and you can add more here." (the type's `welcome` instead, when set).
3. text, the answers: `**{label}**` then the answer as a quote, each cut to 700 characters, and the whole card fit
   to 4,000 with `fitMessage`. Answers another module passed come under its heading (`**From the help desk**`, 5.9),
   with its `lines` after them.
4. (fetchMember said the opener is timed out) text "-# You can't write here while you're timed out, but you'll see
   our answer here."
5. separator
6. text, the status, one of:
   - "⏳ Waiting for the staff since <t:…:R>."
   - "🤖 Checking our FAQ for an answer. A person can still help if you need one."
   - "🙋 @Sam is helping you."
   - "⏳ This ticket closes <t:…:R> unless someone writes." (a close request is out)
   - "🔒 Closed <t:…:R>."
7. row (while open): Claim `tickets:claim:<n>` "Claim" 🙋 primary, shown when unclaimed and the type's handlers are
   a team (Ticket staff or a type team is set; a server where only the panel's poster and the owner handle tickets has
   nothing to claim); Unclaim `tickets:unclaim:<n>` "Unclaim" secondary, shown when claimed; Close
   `tickets:close:<n>` "Close" 🔒 secondary, `modal: "tickets-close"`.
8. (no staff channel, and a module passed staff `rows`, 5.9) its row.
9. text `-# Only you and the staff can see this ticket.`

The welcome pings the opener (they're in the ticket, and it shows in their list). Edits never ping.

### 5.6 The staff card (Staff channel, staff only)

One message per ticket, edited as the ticket goes. Accent color by priority: low muted, normal brand, high warn,
urgent bad.

1. text `## {emoji} {type name} #{number} · {priority}` with priority "⚪ Low", "🟡 Normal", "🟠 High", "🔴 Urgent".
2. text "Opened by @Alex <t:…:R>. Go to #support-12." (The mention pings only people who can see the staff channel,
   so the opener isn't pinged unless they are staff.)
3. text, the answers and a module's heading and lines (as on the welcome card, cut to 400 each).
4. text, the status:
   - "⏳ Waiting for staff since <t:…:R>."
   - "🤖 The AI is answering from the FAQ. You'll be pinged if the member needs a person."
   - "💬 Answered. Waiting for @Alex since <t:…:R>."
   - "🙋 @Sam has it."  (plus the waiting line)
   - "⏳ Closes <t:…:R> unless someone writes."
5. text, notes (when any): `**📝 Notes**` then the newest 3: "{name}: {note} <t:…:R>" (300 characters each), and
   "-# {n} more in the transcript." when there are more.
6. text, pings, on the first post only: "🔔 @Sam @Kai" (the pinged, 5.4). When nobody was on the type's ping list and
   the owner was pinged instead: a section, text "🔔 @Ada" and "-# Nobody asked to be pinged for {type} tickets, so
   the owner was. Press Ping me to get these pings yourself.", accessory button `tickets:pingme` "Ping me" 🔔
   secondary.
7. separator
8. row: Join `tickets:join:<n>` "Join" 👋 secondary; Claim `tickets:claim:<n>` "Claim" 🙋 primary (Unclaim when
   claimed); Note `tickets:note:<n>` "Note" 📝 secondary, `modal: "tickets-note"`; Move `tickets:move:<n>` "Move" ↪️
   secondary (left out when the bot has one type); Close `tickets:sclose:<n>` "Close" 🔒 danger, `modal:
   "tickets-staff-close"`.
9. row: select `tickets:prio:<n>`, placeholder "Priority: {current}", options Low, Normal, High, Urgent (description
   "Set by the AI" on the current one when the AI set it).
10. (a module passed staff `rows`, 5.9) its row.
11. footer when the AI is off for the day: "-# The AI is off until tomorrow because today's AI budget is used up."

About 20 components. Closed, it shrinks to: `## 🔒 {type name} #{number} · closed`, "Closed by @Sam <t:…:R>. Took {2
hours}." "Reason: {reason}." ("Outcome: {outcome}." when a module closed it with one), "Rated ★★★★☆ by @Alex." (when
rated), "Summary: {summary}" (when made), the transcript file (when there's no separate Transcripts channel) or "-#
Transcript in #ticket-logs.", and, within the reopen window, a Reopen button `tickets:reopen:<n>`.

**The staff channel's first message**, posted when the channel is set (setup card, Make one for me, or /settings
through `settingsChanged`), through `core.post` (purpose `staff`):
1. text `## 🎫 New tickets show up here`
2. text "Each one gets a card with buttons to join it, claim it and close it."
3. text "Press Ping me to be pinged for every new ticket you can handle. Press it again to stop."
4. text "-# Tip: set this channel's notifications to All Messages to hear about every ticket without a ping."
5. row: button `tickets:pingme` "Ping me for new tickets" 🔔 primary.

It is one message for all staff, so the button doesn't show anyone's state; its answer does (5.13's Ping me).

**No staff channel.** No staff card. The pinged (checked as staff) are added to the ticket when it's made and the
welcome card is followed by one line in the ticket: "🔔 @Sam @Kai, a new ticket is waiting." Notes need the staff
card, so there are none. Channel mode with no staff channel: the handlers' roles already see the channel; the pinged
are added as members too and pinged the same way.

**A staff channel that stops working** (deleted, access removed): `core.post` refuses, the problem shows on the
Tickets page, and the ticket falls back to the no-staff-channel way above, so nobody misses it.

### 5.7 The AI first answer, and triage

All of it runs in the `triage` job (queued, so the click or message that triggers it answers at once), never in the
message handler.

**When.** Once per ticket, on its first text: the form's answers (or a module's) at open, or the opener's first
message in a ticket without them. Only when the AI setting isn't Off and the AI isn't off for the day. Urgency only,
no answer: for tickets another module opened or the help desk handed off (an order or an appeal has nothing for a
FAQ to answer, and the help desk just tried), and while the burst problem is on (so a ticket raid can't spend the
day's AI budget).

Every call goes to camelRun with data collection denied, and the setup card's last line tells the owner, in plain
words, that the AI reads new tickets (5.1).

**One `ctx.decide` call** (`TRIAGE` in `ai.ts`), state `{ type, question, faq }` (the FAQ cut to 12,000 characters,
the question to 4,000):

```ts
const TRIAGE = {
  urgency: { type: "score", instructions: "How soon the server's staff should answer this support ticket.",
    criteria: ["low: no hurry, a general question or an idea", "normal: a usual request for help",
      "high: they can't use the server, or lost something they paid for", "urgent: someone is in danger, harassed or scammed right now, or the server is under attack"] },
  answerable: { type: "noul", instructions: "The FAQ in the state answers the member's question, so no staff member is needed.",
    criteria: { true: "the FAQ states the answer", false: "the FAQ doesn't cover it, or only staff can do what they ask (refunds, bans, roles, anything about another member)" } },
} satisfies Questions;
```
`answerable` is asked only when the type has `ai`, the setting is "Also answers first" and there is a FAQ. With the
FAQ in the state the call is about 4,000 tokens, about $0.0002; without one, about $0.00002 (decide is $0.042 per
million input tokens, output free).

- Priority = `Math.round(urgency.score)` (0-3), marked as set by the AI, and the check timer re-timed for it. Staff
  changes win and stick.
- `answerable.noul ≥ AI_ANSWER_AT` (0.7): answer. Otherwise hand off silently: the welcome card's status becomes
  "⏳ Waiting for the staff since <t:…:R>." and the pinged are pinged: under the staff card, "🔔 @Sam @Kai, {type}
  #{n} needs a person." with Join and Claim; with no staff channel, in the ticket, "🔔 @Sam @Kai, a new ticket is
  waiting." The member is told nothing about the AI.

**The answer** (`ctx.ai`, `json: true`, system `AI_INSTRUCTIONS`, prompt below). Instructions (config, exact):

> You answer one member's question in a private support ticket on a Discord server. Use only the FAQ you are given.
> Answer in the member's language, plainly, in under 120 words. If the FAQ doesn't answer it, or only staff can do
> it (refunds, bans, roles, account changes, anything about another member), set handOff to true and leave answer
> empty. Never make up prices, dates, rules or links. Never ask for passwords, payment details or personal
> information. Never say you are a person or on the staff.

Prompt: "FAQ:\n{faq}\n\nTicket type: {type}\nWhat the member wrote:\n{question, then their later messages}\n\nReply
as JSON: {\"answer\": \"…\", \"handOff\": false}." The bot reads `json`, or JSON in `text`; anything else is a
hand-off. Before posting, it removes user mentions and every URL that doesn't appear in the FAQ (a member can't make
the AI post a phishing link), and cuts the answer to 1,500 characters.

**The AI card** (public, in the ticket):
1. text `### 🤖 From our FAQ`
2. text, the answer
3. separator
4. text "Did that answer your question?"
5. row: `tickets:solved:<n>` "Yes, close my ticket" ✅ success; `tickets:human:<n>` "I need a person" 🙋 secondary.
6. text `-# This answer was written by AI from the server's FAQ, and it can be wrong.`

The staff card's status says the AI is answering; nobody is pinged yet.

**After it.**
- **Yes, close my ticket** (opener only; others: "Only the person who opened this ticket can answer that."): closes
  it as the opener with reason "Solved by the FAQ answer." (5.8), counted as solved by the AI.
- **I need a person** (opener or staff): AI off for this ticket; in the ticket "Okay. I've let the staff know, and
  someone will be with you soon."; staff pinged as above; the AI card's buttons removed.
- **The member writes again** while the AI is on: one more answer (a new triage-free `answer` job with their messages
  since). After `AI_MAX_ANSWERS` (2) answers, their next message hands off with "I'll get a person to help with
  this. Someone will be with you soon."
- **A staff member writes** in the ticket: AI off for this ticket, silently; old AI cards keep their buttons
  (pressing one still works as above).
- **`handOff` true, an empty answer, a refusal, a throw, or no budget**: a silent hand-off, as when `answerable` is
  low. Out of budget also marks the server "AI off today" (the staff card footer) until the next UTC day.

**Why `ctx.ai` and not an agent.** An agent turn wouldn't hold the bot's one-at-a-time event line, and it streams.
But a ticket needs buttons on the answer (a stream posts text only), the answer has to be checked (links, mentions)
before anyone sees it, a bot has 4 agent turns running at most, each ticket would leave a camelRun agent to reset,
and every tickets bot would add an agent definition (a tenant hit camelRun's 200-definition cap on 2026-10-17). One
`ctx.ai` call of one to three seconds, in a queued job, a few times a day per server, is the better fit. `ai.ts` is
the one place to switch if a very busy bot needs it.

**The FAQ.** Three sources, joined in this order and cut to 12,000 characters: `FAQ` in `config.ts` (what the owner
told camel-builder), the FAQ typed in setup (`tickets_faq.text`), and the FAQ channel's newest 50 messages (their
text; `fetchMessages` can't read embeds, so a FAQ posted as embeds isn't seen: the setting's help says so). The
channel is read at most once an hour per server and kept in `tickets_faq.channel_text` with `read_at`. A channel the
bot can't read: problem "faq" on the Tickets page: "I can't read #faq. Add me to that channel, or add your FAQ with
/ticket panel."

**With the help desk in the bot: one FAQ per bot.** The help desk's notes are the bot's only FAQ (ai-helpdesk.md,
section 11), so a server never keeps two that answer differently in #help and in tickets. Tickets reads them through
core v2's read-only registry: the triage's and the answer's FAQ text is
`core.module("helpdesk")?.notesFor(guild, question, 12000)`, and `FAQ` in `config.ts`, the typed FAQ and the FAQ
channel aren't read. The setup card's FAQ part says so (5.1). A FAQ typed into tickets before the help desk was added
is imported once by the help desk as notes, through tickets' own registry export `faqText(guild)` (in `api.ts`: the
config FAQ and the typed one).
Tickets the help desk handed off skip the first answer (5.9).

### 5.8 Staff actions

Every button and select here checks `isTicketStaff(guild, user, type)` (5.12) itself: buttons have no `requires`.
Not staff: "Only the staff can do that." (Join: "Only the staff can join tickets." Claim: "Only the staff can claim
tickets.") A ticket that's gone or closed: "This ticket is closed." / "I can't find this ticket any more."

**The first Join or Claim** by someone not on the ping list for this type adds one line and a button to its private
answer: "Want a ping for every new ticket?" with `tickets:pingme` "Ping me for new tickets" 🔔 secondary. It's asked
once per person (`tickets_pings` keeps a row with `on` = 0 for those who didn't press it), so it never nags.

- **Join**: adds them (`addMember`; an archived thread is unarchived first, as Discord won't add anyone to one).
  Answer: "You're in. Go to #support-12." Already in: "You're already in this ticket. Go to #support-12." In channel
  mode a handler role already sees it: "You can already see this ticket. Go to #support-12."
- **Claim** (from either card): `claimed_by` set if empty (a conditional update, so two claims can't both win), the
  claimer added to a thread, both cards edited. In the ticket: "🙋 @Alex, @Sam is helping you now." Already claimed by
  someone else: "@Kai has this ticket already." with a button `tickets:take:<n>` "Take it over" (secondary).
- **Take it over** (staff): the claimer becomes the presser; in the ticket "🙋 @Alex, @Sam is helping you now."; under
  the staff card "↪️ @Kai, @Sam took over {type} #{n}." Answer: "Done. It's yours now." This is the whole "hand over"
  for v1: the person taking it presses the button, or a colleague unclaims it for them.
- **Unclaim** (the claimer or any staff): cleared, cards edited, nothing posted. Answer: "Unclaimed. It's back with
  the whole team."
- **Note** (staff card only; form `tickets-note`, "Note for staff", one paragraph field `note`, label "Your note",
  description "The member never sees this.", required, max 1,000): saved, staff card edited. Answer: "Note saved.
  Only staff see it."
- **Move** (staff card): a private card `## Move #{n}` with a select `tickets:move:<n>` placeholder "Move it to
  another type" (the other types; their teams' names in the descriptions). Picked: type changed, the thread or channel
  renamed `{new type}-{n}` (one rename; Discord allows 2 per 10 minutes, and the bot never renames for anything else),
  a channel's role permissions swapped to the new type's handlers (`setPermissions`), claim kept only if the claimer
  handles the new type. In the ticket: "This ticket was moved to {new type}. The right team will help." The staff card
  is edited and a ping message goes to the new type's pinged: "↪️ {old type} #{n} was moved to {new type}. 🔔 @…".
  Answer: "Moved to {new type}."
- **Priority** select: saved (marked staff), card edited, reminders re-timed. Nothing posted.
- **Close** from the staff card (form `tickets-staff-close`, "Close ticket": `reason`, short, "Reason (they'll see
  it)", required false, max 200; `when`, radio, "When", options "Close it now" (default) and "Ask them first. It
  closes by itself in a day if they don't answer."). "Ask them first" sends the close request (5.10) instead.
- **`/ticket close reason`** (opener or staff, in a ticket): closes now with the reason.
- **`/ticket add-member member`** and **`remove-member member`** (staff; the opener too when `MEMBERS_MAY_ADD`): in
  the ticket "➕ @Bo was added to this ticket by @Sam." / "➖ @Bo was taken out of this ticket by @Sam." Removing the
  opener: "That's who opened this ticket. Close it instead." A bot as `member`: "Bots can't be added to tickets."
  Outside a ticket: "Use this inside an open ticket."
- **`/ticket queue`** (staff, private): 5.13.

### 5.9 Seams: other modules open and close tickets

Other modules never import tickets' files, and tickets never imports theirs. They meet in core v2, as
[seams.md](seams.md) sets out: its event bus (`core.emit(name, data)`, and `on: { name: handler }` in `defineModule`),
which runs each listening module's handler in the same event and transaction, with that module's own `core`, and
gives back their answers; and its read-only registry (`core.module(id)`). Tickets' side is its `on` handlers and
`api.ts` (what others may read, with tickets' own `ctx` and `core` bound, so callers pass neither:
`isTicketStaff(guild, user, type?)`, `ticketIn(guild, channel)`, `getTicket(guild, number)`, and `faqText(guild)` for
the help desk). Every event's data names its `guild` (a click in a DM has none of its own). Nothing needs a `kinds.ts` or a change to
`assemble.ts`. This is the whole of what store orders and moderation's appeals use, so it stays small: four events
in, three out, four reads.

**A plain button needs no event.** Any module may put `tickets:open:<type>` on its own message (with `modal:
"tickets-<type>"` when the type has questions). compose routes the click to tickets, which opens the ticket as from
its panel (5.4); a type no panel offers gets its thread where the button was pressed. Verification's **I need help**
is this (type `verify-help`, in #verify), and so is the help desk's **Open a ticket** (below).

**What tickets listens to**

`tickets:open` opens a ticket for someone during the emitter's event (a click, form or command it hasn't answered):

```ts
const data = {
  guild, user: { id, name },           // who it's for; they must be in the server
  type: "order",                       // one of TICKET_TYPES; its form is skipped
  from: "store",                       // the emitting module's id
  ref: "order:812",                    // the emitter's own key, echoed in every event about this ticket
  heading: "From the store",           // optional: over the answers on both cards
  answers: [{ label: "Items", value: "VIP rank × 1" }],  // optional: shown like form answers, 5 at most, 700 characters each
  lines: ["Total: R$ 25. Paid by Pix."],                 // optional: under the answers on both cards, 3 at most
  rows: [/* optional: one Row of the emitter's own buttons, customIds "store:…" */],
  channel,                             // optional: where its thread goes when no panel offers the type
  answer: true,                        // false: the emitter answers the event itself
};
const [result] = await core.emit("tickets:open", data);
// result: { opened: { number, channel } } or { refused: "the sentence the person was (or would be) told" };
// undefined when the bot has no tickets module
```

Tickets runs 5.4 with it: every check but the form, the ticket, both cards, the pings, and the triage (urgency only,
5.7). With `answer` true it answers the event as 5.4 does; with false it says nothing, and the emitter reads the
answer `emit` gives back. A ticket opened with answers waits on staff (as a form's would); one opened with none waits
on the member until someone writes, or until a `tickets:update` with `side` says otherwise.

`rows` and `lines` are stored on the ticket (`extra`), so every re-render keeps them. The lines show on both cards
(the member may read them: an order's total, what an appeal is about). The row goes on the staff card, or on the
welcome card when there's no staff channel, where the member sees it too. The buttons are the emitter's: its own
handler gets the click and checks who may press it (`core.isStaff`, or its own setting), as every button must.

`tickets:update` `{ guild, number, heading?, lines?, rows?, side? }` changes what the emitter shows on a ticket (an
order marked paid: new lines, a new row). Tickets edits the card. `side` (`"staff"` or `"member"`) counts as that side
writing now, since button presses aren't messages: `"member"` makes the ticket wait on staff, so reminders start
(the store at I've paid); `"staff"` makes it wait on the member, so reminders stop and quiet close runs (the store at
Delivered). It moves the `check` timer as a message from that side would (5.10).

`tickets:close` `{ guild, number, by, reason, outcome }` closes it as 5.11 does, by `by`, and the closed cards say
"Outcome: {outcome}." ("Delivered", "Accepted"). The emitter has checked who may.

`tickets:ping` `{ guild, number, text }` gets a person on it, as only tickets knows who: the claimer, else the
pinged (5.4); under the staff card, else in the ticket. "🔔 @Sam, {text}" ("Alex says they've paid for order #12.").

**What tickets emits**, after its own writes, so a listener sees the ticket as it is now: `tickets:opened`,
`tickets:closed` (with `by`, `reason`) and `tickets:rated` (with `stars`, `comment`). Each carries `{ guild, ticket }`,
where `ticket` is `{ number, type, opener, channel, from, ref, status, claimedBy, outcome, rating }`. A listener acts
only on its own tickets: those whose `from` is its id, or of a type it brought. In v1 the store and economy listen to
`tickets:closed`; nobody listens to `tickets:opened` or `tickets:rated`.

**How each neighbour uses it**
- **Help desk** (ai-helpdesk.md, section 11: one FAQ per bot). Two reads through the registry, no event:
  - **Its notes are the FAQ** (5.7): `core.module("helpdesk")?.notesFor(guild, question, 12000)`.
  - **Ask the staff** (with `TICKETS_TYPE` set) privately shows **Open a ticket**, tickets' own button
    `tickets:open:<type>` with no modal. On that click tickets calls `handoffFor(guild, user)` (the person's
    latest Ask the staff in the last 15 minutes: `{ question, answer, link }`). With one, the ticket opens without the
    form: heading "From the help desk", answers "Their question" and "The help desk said" (cut to 1,000), the link as
    a line, the question as the ticket's first text, urgency sorted and no AI first answer (the help desk just
    tried). If they already have one of that type open, the hand-off is posted in it instead: "You already have a
    {type} ticket open, so I added your question to it. Go to #support-3." With none (over 15 minutes, say) and a type
    with questions, the click answers as a select does: the private "Fill in the form" card (5.2).
  - Nothing is written in the other's tables or kv keys either way.
- **Moderation** (moderation.md §5.7, appeals): when a member still in the server appeals a strike or timeout,
  `deliverAppeal` emits `tickets:open` with type `appeal`, `from: "moderation"`, `ref: "case:<id>"`, heading "Their
  appeal", the appeal form's answers, the case as a line, a row of **Accept** (`moderation:acc:<case>`) and **Keep it**
  (`moderation:keep:<case>`), and `answer: false`. Moderation answers in the DM itself, and on `refused` posts its
  appeal card as usual. It keeps `opened.number` with the appeal, and Accept and Keep it act as they do on the card,
  then emit `tickets:close` with that number and outcome "Accepted" or "Kept". Kicked and banned members always get
  the card.
- **Store** (store.md 5.15): an `order` type with `ai: false` and `rating: false`, on no panel, added by
  camel-builder. Buy emits `tickets:open` (`from: "store"`, no answers, so the ticket waits on the buyer and quiet
  close ends an unpaid order; the order's total, status and buyer warnings as lines; `answer: false`) and makes its
  order from the answer's `opened.number`. Then `tickets:update` with its order buttons as the row and new lines as
  the order moves, with `side: "member"` at I've paid and `side: "staff"` at Delivered; `tickets:ping` when the buyer
  says they've paid; and `tickets:close` with "Delivered", "Cancelled" or "Money back". It listens to
  `tickets:closed` only (a plain close cancels a waiting order). Tickets' rating isn't its review (the store asks for
  its own), and custom orders from tickets' panel are later. Its buttons check
  `core.module("tickets")?.isTicketStaff(guild, user, "order")`, so the Order team counts. It reads its order
  tickets' messages in its own message handler, pre-filtered, as its spec says. The owner fallback covers a shop
  whose poster isn't on the order ping list.
- **Giveaways** (a prize claim) and **economy** (a request item): emit `tickets:open` with a `prize` or `request`
  type and what was won or asked for as answers, and `answer: false`. Economy listens to `tickets:closed` for its
  `request` tickets (closing it is done).
- **Verification**: the plain button above. #verify lets members write in threads (Send Messages in Threads) but not
  make them, so the help thread works there (verification.md, setup).

### 5.10 Quiet tickets, reminders and the check timer

Every message in a ticket updates its row (who wrote last, when), and so does a `tickets:update` with `side` (5.9).
It doesn't touch timers, except when the side flips (member to staff or back): then the ticket's `check` timer (`core.timers`, kind `check`, key the number) is
set for the next thing due. When it fires, the handler re-reads the ticket and judges by the timer's due time (not
`Date.now()`, so previews and tests that fire alarms early see what live would), acts, and sets itself for the next
thing, or not at all.

**Waiting on staff** (the member wrote last, or the form's answers are all there is):
- After "Remind staff after" × the priority's factor (low 4, normal 1, high 0.5, urgent 0.25; 1 hour by default, so
  15 minutes for urgent): a reminder under the staff card. Unclaimed, to the pinged (5.4): "⏰ {type} #{n} has
  waited {1 hour} for an answer. 🔔 @Sam @Kai" with Join and Claim. Claimed: "⏰ @Sam, {type} #{n} has waited {1 hour}
  for your answer." With no staff channel it goes into the ticket, where the member reads it too: "⏰ @Sam @Kai, this
  ticket has waited {1 hour} for an answer." / "⏰ @Sam, this ticket has waited {1 hour} for your answer."
  "Remind staff after" at 0 turns reminders off.
- A second reminder at 4× that. Then no more: the queue shows it at the top.

**Waiting on the member** (staff or the AI wrote last, or a ticket without a form where the member hasn't written):
- After half of "Close quiet tickets after" (1 day of 2): the close request in the ticket.
- After the other half with no answer: closed, reason "Closed because nobody wrote for {2 days}."
- Each time, `fetchMember(opener)` first: gone from the server, closed with "Closed because @Alex left the server."
  (camel's shared app has no member-leave events without `members: true`, so this is checked when it matters.)

**The close request** (public, in the ticket; also from the staff card's "Ask them first"):
1. text: asked by staff: "@Alex, @Sam thinks this is sorted. Is it okay to close this ticket? It closes by itself
   <t:…:R> if nobody writes." Quiet: "@Alex, this ticket has been quiet for {a day}. Is there anything else we can
   help with? If not, it closes by itself <t:…:R>."
2. row: `tickets:done:<n>` "Yes, close it" ✅ success; `tickets:keep:<n>` "I still need help" 💬 secondary.

"Yes, close it" (opener or staff): closed, reason the staff member's reason, else "@Alex said it's sorted."; "I still
need help": "Okay. It stays open, and the staff will be with you." and it's waiting on staff again (staff pinged as for
a new ticket's reminder). Any message from the member does the same, silently. Others pressing either: "Only the
person who opened this ticket can answer that."

**A ticket's thread or channel deleted by hand**: the next action on it fails "unknown channel"; the ticket is marked
closed, reason "The ticket's thread was deleted.", the staff card edited, no transcript. The daily sweep also checks
open tickets quiet for 7 days with `getChannel`.

### 5.11 Closing, rating, reopening, transcripts

**Who may close**: the opener and staff (Close on the welcome card, form `tickets-close`: "Close this ticket",
`reason`, short, "Why are you closing it? (optional)", description "Everyone in the ticket will see this.", required
false, max 200; staff also from the staff card and `/ticket close`), the timer, or another module (`tickets:close`,
5.9). Others: "Only the staff or the person who opened this ticket can close it."

**Closing**, in order (the state first, so a second click finds it closed):
1. Row: `status = 'closed'`, `closed_by`, `closed_at`, `close_reason`, `outcome` (a conditional update; 0 rows:
   "This ticket is already closed.").
2. Welcome card: status "🔒 Closed <t:…:R>.", no buttons. Old AI cards and close requests keep their buttons;
   pressing them now answers "This ticket is closed."
3. The closed card, in the ticket:
   - text `## 🔒 Ticket closed`
   - text "Closed by @Sam. Reason: Refund sent." (no reason: "Closed by @Sam."; by the timer: the timer's reason)
   - (ratings on, the type's `rating` not false, and the opener is in the server) text "**How did we do?** Your
     rating helps the staff." and a row of
     five buttons `tickets:rate:<n>:<1-5>` labelled "★", "★★", "★★★", "★★★★", "★★★★★", secondary.
   - row: `tickets:reopen:<n>` "Reopen" 🔓 secondary; `tickets:copy:<n>` "Get a copy" 📄 secondary.
   - text `-# You can reopen this ticket or get a copy until <t:…:R>.`
4. Thread: locked (`editThread({ locked: true })`) but not archived, so the card's buttons work through the window.
   Channel: every member made read-only (`setPermissions` view and history, deny send).
5. The `after` timer at `closed_at + window`: threads 24 hours (`CLOSED_WINDOW`), channels "Delete closed channels
   after" (1 day by default).
6. Staff card to its closed form; a `transcript` job queued (transcripts on); `tickets:closed` emitted (5.9).
7. Step 3 is the event's `ctx.reply` when a person closed it (the command's answer, or the close form's), so the
   closed card answers them in the ticket. The timer, a staff-card close or a kind sends it with `ctx.discord.send`,
   and the staff-card form gets "Closed." privately.

**Rating** (opener only; others "Only the person who opened this ticket can rate it."): saved (a later click within
the window changes it). The closed card's rating row becomes "Thanks for rating it ★★★★☆." with a button
`tickets:rnote:<n>` "Add a comment" (form `tickets-rating`, "Your rating", paragraph `comment`, "Anything you'd like
the staff to know?", required false, max 500). Staff card and log card edited with "Rated ★★★★☆ by @Alex." and the
comment as a quote. `tickets:rated` emitted (5.9).

**Reopen** (opener or staff, within the window): thread unlocked and unarchived, or channel permissions back; status
open, waiting on staff; `after` timer cancelled; closed card's buttons removed; in the ticket "🔓 @Alex reopened this
ticket."; staff card back to open with a ping message: claimed "🔓 @Sam, {type} #{n} was reopened by @Alex.", else
to the pinged (5.4); with no staff channel, the same line in the ticket. A closed ticket can be reopened 3 times (`MAX_REOPENS`); then "This ticket can't be reopened again.
Open a new one from the panel." After the window: "This ticket is closed for good. Open a new one from the panel."

**Get a copy** (opener, added members or staff; `core.cooldown` 60 s): the transcript built again from the ticket's
messages, without staff notes, as a private reply: "Here's a copy of your ticket." with the file. The thread or
channel gone: "This ticket's messages are gone, so I can't make a copy. Ask the staff if you need one."

**After the window** (`after` timer): the closed card's buttons removed and its last line becomes "-# Closed
<t:…:R>."; a thread archived (it stays locked; members who were in it and staff with Manage Threads can still read
it); a channel deleted (`deleteChannel`; already gone is fine; a refusal goes on the Tickets page).

**The transcript job** (lane other; 3 tries):
1. Read the ticket's newest `TRANSCRIPT_MAX` (1,000) messages, 100 a page, oldest first, while `core.timeLeft()` is
   above 8 seconds.
2. Write the file `{type}-{number}.txt` (UTF-8):
   ```
   Support ticket #12 on My Server
   Opened by Alex (300000000000000002) on 2026-10-28 14:05 UTC
   Claimed by Sam
   Closed by Sam on 2026-10-28 15:10 UTC. Reason: Refund sent.
   Priority: Normal (set by the AI). Rating: 4 of 5. "Quick help"

   What they wrote in the form
   What do you need help with?
     I paid but didn't get my role.

   Staff notes
   [14:20] Sam: checked the payment, it went through

   Messages (37)
   [2026-10-28 14:05] Alex: hi
   [2026-10-28 14:06] Sam (staff): Hi! Looking now.
   [2026-10-28 14:06] My Bot (bot): 🤖 From our FAQ …
     File: receipt.png  https://discord.com/channels/…/…/… (open the message to see it)
   ```
   Times are in the server's time zone (core v2's one setting), named as here; UTC until one is set. Files are
   listed with a link to their message, not their CDN link, which expires in about a day. "(staff)" marks
   anyone who isn't the opener, an added member or a bot (5.12). When the oldest were left out: "(The oldest
   messages were left out. This keeps the newest 1,000.)"
3. The summary (AI not Off, not off for the day, no burst problem; a ticket with 3 or more people's messages):
   `ctx.ai` with the transcript's first 8,000 and
   last 4,000 characters: "Sum up this support ticket for the server's staff in at most two short sentences: what
   the member needed, and how it ended." Kept in the row; skipped quietly when the AI fails.
4. Post it: with a Transcripts channel, a log card there through `core.post` (purpose `transcript`):
   `## 🗂️ {type} #{n} closed`, "Opened by @Alex <t:…:R>. Closed by @Sam after {2 hours}.", "Reason: {reason}.",
   "Summary: {summary}", "First answer after {12 minutes}. {37} messages.", the file, "-# Open the ticket: #support-12"
   (threads). Without one, the file and summary go onto the closed staff card (an edit with `files`). With neither a
   staff channel nor a Transcripts channel, no transcript is posted (members can still Get a copy).

### 5.12 Who counts as staff

`isTicketStaff(guild, user, type)`, with one `fetchMember` whose roles go to core v2's `isStaff(guild, user, roles)`:
- the server's owner, or General's staff roles (`core.isStaff`);
- or the type's **handlers**: its team roles ("{Type} team" setting) when set, else Ticket staff;
- or, while Ticket staff is empty, the person who posted the panel (`tickets_state.setup_by`).

Plus core's `getServer` for the owner. In channel mode the handlers' roles are let into the
channel; Ticket staff don't see a type with its own team (a Report team keeps reports from the support helpers).

In the message handler nobody is looked up: in a ticket, a person who isn't the opener, an added member or a bot can
only be there as staff (private thread: let in, or Manage Threads; channel: a handler role, or an admin), so they
count as staff for "who wrote last", first-answer times and the transcript's "(staff)".

### 5.13 The staff queue and stats (`/ticket queue`, staff, private)

Not staff: "Only the staff can see the ticket queue."

**Queue view** (types the viewer handles; owner and General staff see all):
1. text `## Open tickets ({n})`
2. text, up to 10 lines, urgent first, then the longest waiting: "🔴 **#12 Support** · Alex · waiting 2 hours ·
   #support-12", "🟡 **#9 Report** · Bo · answered, waiting for Bo · Sam has it · #report-9", "🟡 **#7 Support** ·
   Cy · closes <t:…:R> · #support-7". None: "No tickets are open."
3. pager (core's `pager`, `tickets:q:<page>`) when more than 10.
4. row: `tickets:pingme` "Ping me for new tickets" 🔔 primary, or "Stop pinging me" 🔕 secondary (this card is the
   viewer's own, so it shows their state); `tickets:q:stats:7` "Stats" 📊 secondary.

**Ping me** (`tickets:pingme`, the same button on the staff channel's first message, a staff card that pinged the
owner, a first Join or Claim, and here) turns the presser's pings on or off for every type they handle now (their
roles, one `fetchMember`). Here it edits the card; elsewhere it answers privately. On: "You'll be pinged for new
{Support and Report a member} tickets. Press the button again to stop." Off: "You won't be pinged any more." Off, and
nobody else is pinged for a type: "You won't be pinged any more. Nobody else is pinged for {Support} tickets, so the
server's owner will be." Not handling any type: "You aren't on the staff for any ticket type yet."

**Stats view** (`tickets:q:stats:<7|30|0>`), for the viewer's types:
1. text `## Tickets in the last 7 days` (30 days, "All time")
2. text "**23** opened · **20** closed · **7** open now"
3. text "Half got a first answer within **14 minutes**, and nine in ten within **2 hours**." (no answered tickets:
   "No first answers yet.")
4. text "Half were closed within **3 hours**."
5. text "Rating **4.6** ★ from 12 ratings." (none: "No ratings yet.")
6. text "The AI solved **5** of 23 by itself." (AI answers first only)
7. text `### Staff` then up to 10: "@Sam · helped with 9 · closed 8 · ★ 4.8" (helped: wrote in it; ratings go to the
   claimer, else the first staff member to answer)
8. row: "7 days", "30 days", "All time" (the current one disabled), "Back" `tickets:q:0`.

First-answer time counts from when staff were asked: the ticket's opening, or the AI's hand-off.

### 5.14 The ticket's life, in one list

opened (thread or channel, welcome card, staff card, check timer) → triaged (priority; AI answers or hands off) →
waiting on staff / waiting on the member (flips with each message; reminders; close request; quiet close) →
claimed, taken over, moved, noted, people added (any time) → closed (reason, outcome, rating, 24-hour window to
reopen or copy) → archived or deleted (`after` timer) → its words wiped at 90 days, its row at 400.

## 6. Settings

The Tickets page of /settings, in this order. Ticket types, panels and words are code (`config.ts`).

| Key | Kind | Label | Default | Why |
|---|---|---|---|---|
| `staffRoles` | roles (≤10) | Ticket staff | none | Who handles tickets of every type without a team of its own. Help: "They can join, claim, close and add people. The owner and General's staff roles can too." |
| `logChannel` | channel (text) | Staff channel | none, "None (pinged staff are added to each ticket)" | Where staff cards and reminders go. The prototype's key, which meant the same ("new tickets with a Join button, and transcripts"), so servers that set it keep it. Help: "Keep it staff-only. New tickets show up here with buttons to join them." |
| `transcriptChannel` | channel (text) | Transcripts channel | none, "The staff channel" | Many servers keep an archive apart from the working channel. Help: "Keep it staff-only." |
| `where` | choice | Tickets are | `thread` | Threads need no category, keep the channel list tidy, and have no 50-a-category cap. Choices: `thread` "Private threads in the panel's channel", `channel` "Private channels". Existing tickets keep their own. |
| `category` | channel (category) | Category for ticket channels | none | Channel mode only. |
| `team_<type>` | roles (≤10), one per type | {Type name} team | none, "Ticket staff" | Reports and appeals often belong to moderators, not helpers. Made from `TICKET_TYPES`. |
| `maxOpen` | number 1-5 | Open tickets per type | 1 | One conversation per problem; more is usually spam. |
| `blockedRole` | role | Can't open tickets | none, "Nobody" | Staff block abusers with a role they already know how to give. |
| `ai` | choice | AI | `answer` | Choices: `off` "Off", `sort` "Sorts by urgency and sums up closed tickets", `answer` "Also answers first from your FAQ". Answers need a FAQ, so `answer` costs nothing extra until there is one. Help: "The AI reads new tickets. It answers only from your FAQ, and a person is always one press away." |
| `faqChannel` | channel (text) | FAQ channel | none | Help: "The AI reads its newest 50 messages. Add the bot to it. Embeds can't be read. Not used when this bot has the help desk, whose notes are the FAQ." |
| `remindStaff` | duration, 0-7d | Remind staff after | 1h | An unanswered ticket is the worst outcome; urgent ones remind at a quarter of this. Help: "0 turns reminders off." |
| `quietClose` | duration, 0-30d | Close quiet tickets after | 2d | Counts from the staff's last answer; the member is asked at half. Help: "0 never closes them." |
| `deleteAfter` | duration 1h-30d | Delete closed channels after | 1d | Channel mode only; also the reopen and rating window there. Help: "Closed threads are locked and kept." |
| `ratings` | toggle | Ask for a rating | on | Cheap, and the only signal of quality most servers get. |
| `transcripts` | toggle | Transcripts | on | Help: "A file of each closed ticket's messages, for the staff." |

The page's `panelText`: "Panels: #support (2 days ago). FAQ: 1,240 characters typed in, plus #faq. Pinged for new
tickets: @Sam, @Kai. Open now: 3." (each part left out when empty).

**In code (`config.ts`)**, what camel-builder changes when the owner asks: `TICKET_TYPES`, `PANELS` (with `image`), `TEXT` (every
message in section 5), `FAQ`, `AI_INSTRUCTIONS`, `NAME_FORMAT` ("{type}-{number}"), `COOLDOWN_MS` (60 s), `BURST`
(20 in 10 minutes), `AI_ANSWER_AT` (0.7), `AI_MAX_ANSWERS` (2), `PRIORITY_FACTORS` ({ low: 4, normal: 1, high: 0.5,
urgent: 0.25 }), `CLOSED_WINDOW` (24 h), `MAX_REOPENS` (3), `TRANSCRIPT_MAX` (1,000), `PING_MAX` (10),
`MEMBERS_MAY_ADD` (false), `CLAIM_LOCKS` (false: true makes a channel ticket read-only for other handlers once
claimed), `PING_USERS` ([]: user ids always on the ping list, for a one-server bot), `RETENTION` ({ words: 90 days,
rows: 400 days }).

Commands (group `ticket`, about 380 characters): `panel` (Manage Server, `requires`), `open`, `close [reason]`,
`add-member member`, `remove-member member`, `queue` ("Staff: The open tickets, oldest first, and stats": shown to
everyone, refused in code). These six names are unique across the templates, so they work whether or not command
events carry their group ([seams.md](seams.md), section 6; applications posts its panel with `apply post-panel`). Staff notes are the staff card's Note button only (a notes command in no-staff-channel mode would
write notes nobody sees).

## 7. Data

Every table is keyed by `guild_id` first; Discord ids are TEXT; made by `MIGRATIONS` in `store.ts`, append-only. The
prototype's `tickets_tickets` shipped, so v1 adds columns with `alter table` (the prototype's columns keep their
meaning) rather than a new table.

**`tickets_tickets`** (guild_id, number) — one row a ticket.
- Who and where: `type`, `type_name` (as it was, for a type later removed), `opener_id`, `opener_name`, `kind`
  (the prototype's column: `thread` or `channel`, how it was made), `channel_id`, `parent_id` (the panel's channel or
  the category), `message_id` (the welcome card), `staff_message_id`, `staff_channel_id`, `members` (JSON: who was
  added), `helpers` (JSON: staff who wrote in it), `from_module` and `ref` (who opened it through `tickets:open`, and
  their key), `extra` (JSON: that module's heading, lines and row).
- State: `status` (`open`, `closed`), `claimed_by`, `priority` (0-3), `priority_by` (`ai`, `staff`, ""), `ai_state`
  (`""`, `waiting`, `answering`, `off`), `ai_answers`, `asked_at` (when staff were asked: open or hand-off),
  `first_reply_at`, `first_reply_by`, `last_at`, `last_side` (`member`, `staff`, `bot`), `last_member_at`,
  `reminders`, `close_asked_at`, `reopens`.
- End: `closed_at`, `closed_by`, `close_reason`, `outcome`, `rating` (0-5), `rating_note`, `summary`,
  `transcript_message_id`, `solved_by_ai` (0/1).
- People's words: `answers` (JSON), `notes` (JSON: by, at, text), `close_reason`, `rating_note`, `summary`, the lines
  in `extra`.
- Indexes: (guild_id, channel_id) for the message handler; (guild_id, opener_id, type, status) for the cap;
  (guild_id, status, priority, asked_at) for the queue; (guild_id, closed_at) for stats and the sweep.

**`tickets_state`** (guild_id) — `next_number`, `setup_by`, `overflow` (JSON: overflow category ids), `ai_off_day`
(the UTC day the budget ran out), `burst` (JSON: recent open times, the last 10 minutes only).

**`tickets_pings`** (guild_id, user_id, type) — `on` (1: pinged for that type; 0: offered Ping me on a first Join or
Claim and didn't take it, or stopped), so the offer is made once. A row of someone found not to be staff any more is
deleted.

**`tickets_panels`** (guild_id, message_id) — `panel_id`, `channel_id`, `posted_by`, `posted_at`, `version`.

**`tickets_faq`** (guild_id) — `text` (typed in setup, ≤ 4,000), `channel_text`, `channel_id`, `read_at`. Kept
until changed: it's the server's own text.

**What is kept and for how long.** No message of a ticket is stored: transcripts are built from Discord when needed
and live in the transcript channel's file. 90 days after a ticket closes, a daily sweep (one core timer, guild "")
clears `answers`, `notes`, `close_reason`, `rating_note`, `summary` and `extra`'s lines; at 400 days it deletes the
row (stats then
lose it). `tickets_state.burst` holds only times of the last 10 minutes. Closed threads stay in Discord, locked;
closed channels go after "Delete closed channels after".

## 8. Using the platform well

| Need | Platform piece | How |
|---|---|---|
| Panel, cards, queue | Layouts (Components V2) | One container each, ≤ 20 of 40 components, texts cut with `fitText` to stay under 4,000 characters. |
| Forms | Manifest modals | One per type with questions (file fields for screenshots), plus close, staff close, note, rating, FAQ. Opened by buttons; a select opens one form only, hence the extra step for selects. |
| Posting to staff and transcript channels, panels | `core.post` | Purposes `panel`, `staff`, `remind`, `transcript`: refusals counted, shown on the Tickets page, retried every 6 hours after 3. |
| Answering the event | `ctx.reply` | Private answers to clicks and commands; the close and claim lines in the ticket. |
| Messages into a ticket the bot made | `ctx.discord.send` | A ticket is the bot's own channel; failures there are the ticket's (5.10), not a setting's. |
| Threads, channels | `createThread`, `createChannel`, `addMember`, `removeMember`, `setPermissions`, `editThread`, `editChannel` (rename on move), `deleteChannel` | `channels`, `roles` and `history` in the manifest. |
| Who is staff | `fetchMember` + `core.isStaff` | Only on clicks and commands, never per message. |
| Urgency, "does the FAQ answer it" | `ctx.decide` | One call per ticket, two questions, in the triage job. |
| The answer and the summary | `ctx.ai` | In queued jobs, never in a click or the message handler. |
| Reminders, quiet close, archive, delete, sweep | `core.timers` | One `check` and one `after` timer per ticket, one daily sweep. Never `ctx.schedule`. |
| Triage, answers, transcripts | `core.queue` | Lane `other` (60 a minute). Jobs retry 3 times, so each writes its state before it posts. |
| Abuse | `core.cooldown`, `tickets_state.burst` | 60 s per person; 20 per server per 10 minutes. |
| Long reads | `core.timeLeft()` | The transcript stops reading at 8 seconds left. |
| Other modules opening and closing tickets | core v2's `core.emit` and `on:` | `events.ts` (5.9): four events in, three out; `api.ts` for reads through the registry. |
| A staff channel that follows Ticket staff | core v2's `settingsChanged` | Roles changed anywhere: `setPermissions` on the channel the bot made. A staff channel set in /settings gets its first message the same way. |
| Raids | core v2's shared raid state | Read on open: new members wait while it's on (5.4). |

**The cheap path for every message.** The message handler runs for every message in the bot's channels (the panel's
channel, tickets, anything else it's added to):
- Not a ticket: one indexed query (`tickets_tickets` by guild and channel, status open), then return. No Discord
  call, no AI.
- In a ticket: that query and one `update` (last_at, last_side, first reply, helpers). On a side flip, one timer
  upsert. On the opener's first message without a form, or a message to the AI, one queued job.
- Never `STOP`. It reads messages addressed to other camel bots too (`forOtherBot`), on purpose, because they're
  activity in the ticket; it only answers (queues the AI) for the opener's own messages. DMs are skipped (tickets has
  no DM features in v1).
- The manifest leaves `messageEvents` at "all": tickets must hear every message in its tickets. compose keeps
  "addressed" only when every module asks for it (a note for compose once #552's field lands in templates).

**Cost per day** (AI on "Also answers first" with a full 12,000-character FAQ; ticket volume assumed). Per ticket:
the triage decide about $0.0002 with the FAQ in its state (decide is $0.042 per million input tokens, output free;
$0.00002 with no FAQ); each answer about $0.0007 and the summary about $0.0005. The last two are estimates: `ctx.ai`
runs on the bots' model, today DeepSeek V4.1 Flash at $0.15 per million input tokens and $0.60 output on its list
price, up to twice that at its hosts' peak rates, for about 3,500 tokens in and 250 out. So a ticket costs about
$0.001 to $0.002 at most.

| Server | Tickets a day | AI calls a day | AI cost a day | Discord calls a day |
|---|---|---|---|---|
| 100 members | 0.5 | ~2 | about $0.001 | ~15 |
| 5,000 members | 15 | ~45 | about $0.02 to $0.03 | ~400 |
| 50,000 members | 100 | ~300 | about $0.15 to $0.20 | ~2,500 |

A raid that fills the burst cap all day is 2,880 tickets, but the burst problem turns answers and summaries off
(5.7), so it is about $0.60 of decides, and the burst problem on the Tickets page tells staff. Event time per ticket:
the open click under a second; the triage job 0.3 s plus up to 3 s for an answer; a transcript job 1 to 5 seconds.

**When the AI budget runs out.** `ctx.decide` and `ctx.ai` throw: priority stays Normal, the ticket goes straight to
staff with pings, no summary is written, and staff cards say "The AI is off until tomorrow because today's AI budget
is used up." Everything else works. `tickets_state.ai_off_day` stops further AI calls that day.

**Size budget.** Core + tickets today: 128 KB of code, 86 KB bundled, 394 command characters. v1 targets: tickets
alone ≤ 80 KB bundled, ≤ 600 command characters, warm typecheck ≤ 0.25 s, so an all-in-one bot of eight modules stays
well under the 512 KB bundle limit. Files, one job each: `index.ts`, `config.ts`, `settings.ts`, `store.ts`,
`setup.ts`, `open.ts`, `cards.ts`, `staff.ts`, `close.ts`, `timers.ts`, `ai.ts`, `transcript.ts`, `queue.ts`,
`events.ts` (the bus), `api.ts` (read-only registry exports), `README.md`.

## 9. Changes people will ask for

| Request | Where |
|---|---|
| "Add an Order ticket that asks for the order number" / rename or remove types, change questions | `TICKET_TYPES` in `config.ts` (never change a used `id`). |
| "Say 'Welcome to Acme support'", other words, another language | `TEXT`, `PANELS` and each type's `welcome` in `config.ts`; `AI_INSTRUCTIONS` already answers in the member's language. |
| "Ping the @Support role when a ticket opens" | Explain once: camel-bots can't ping roles, so each staff member presses **Ping me for new tickets** (on the staff channel's first message, or in `/ticket queue`) and is pinged by name. Until someone does, the owner is pinged. For a one-server bot, `PING_USERS` in `config.ts` can pre-fill the list with user ids. |
| "Use channels in a Tickets category instead of threads" | /settings: Tickets are, Category. In code: `where` default in `settings.ts`. |
| "Different panels in #support and #shop" | `PANELS` in `config.ts`; `/ticket panel` then asks which one goes in the channel. |
| "Put our banner on the panel" / "make it red" | `image` and `color` of the panel in `PANELS`. |
| "Answer questions from our rules with AI" | /settings FAQ channel, or `/ticket panel` → Add your FAQ, or `FAQ` in `config.ts`. Stricter or looser: `AI_ANSWER_AT`. |
| "Close tickets after 12 hours of no reply" / "remind staff after 30 minutes" | /settings: Close quiet tickets after, Remind staff after. |
| "DM the member the transcript" | Needs `messages: true` (servers are asked for Manage Messages): `TRANSCRIPT_DM` in `config.ts` turns it on and adds the flag. Default: Get a copy. |
| "Applications with Accept and Deny that give a role" | The applications template, which runs its own threads (not tickets). |
| "Open an order ticket when someone presses Buy in my shop" | The store template, through `tickets:open` (5.9); by hand, the button's handler in the bot's own module emits it. |
| "Only Level 10+ can open Partnership tickets" | A type field `rolesNeeded` checked in `open.ts` (role ids in code for a one-server bot, or a generated `who_<type>` roles setting). |
| "When claimed, only the claimer can talk" | `CLAIM_LOCKS` in `config.ts` (channel tickets only; threads can't hide from members in them). |
| "Name tickets after the member" | `NAME_FORMAT` ("{type}-{user}"; names are visible to staff, so it's an owner's choice). |
| "Staff leaderboard" | Already in `/ticket queue` → Stats; more columns in `queue.ts`. |

## 10. Edge cases and abuse

| Case | What happens |
|---|---|
| Bot not added to the channel `/ticket panel` runs in | core.post refuses: "I couldn't post the panel here. This bot isn't added to this channel yet. Add it, then try again." (core's words for not_added.) |
| Panel in a forum or announcement channel, thread mode | Refused at setup (5.1). An existing panel there: createThread fails; the member gets the plain message, the Tickets page says "Private threads can only be made in text channels. Move the panel." |
| No Create Private Threads / Send Messages in Threads / Manage Threads | createThread or addMember throws with Discord's missing permission; the Tickets page: "I need {permission} in #support to open tickets. Give my role that permission there." |
| Members can't write in threads | Caught at setup (warning); later, nothing can tell, so the setup warning stays on the Tickets page until the next panel post finds it fixed. A type opened from another module's button in a channel that isn't a stored panel's (verification's #verify) is checked on open with one `getChannel`: the ticket opens, and a line in it tells the pinged "⚠️ @Bo can't write here, because members can't send messages in threads in #verify. Allow Send Messages in Threads there for @everyone." (verification.md's #verify allows `threads` and denies `createThreads`, so this shows only when a server changed it by hand.) |
| No Manage Channels / Manage Roles (channel mode) | "I need Manage Channels and Manage Roles to make ticket channels." on the Tickets page. |
| Category full (50) | An overflow category "{name} 2" (up to 3); then the Tickets page: "Your ticket categories are full. Close or delete old ticket channels, or switch to threads." |
| 200 bot-made channels | createChannel throws; same message as a full category, and the member's plain one. |
| Thread auto-archived after a week of quiet | Any message (staff's, the bot's reminder) unarchives it; Join unarchives it before adding anyone (Discord won't add people to an archived thread). The close flow locks before it archives. |
| The setup person leaves, or nobody is on a type's ping list | The owner is pinged instead (5.4). In no-staff-channel mode the owner is added to the ticket too, so a small server's tickets always reach someone. |
| A staff channel everyone can see | Warned when it's picked, with "Use it anyway" (5.1). Ticket details, notes and transcripts would show there. |
| Opener is timed out | Discord stops them writing anywhere in the server, threads included. The welcome card says so (5.5), and staff answer there; it matters most for appeals. |
| Raid mode on (core's shared state) | Members who joined after it started are told tickets are paused for new members; everyone else opens as usual. |
| Ticket thread or channel deleted by hand | Marked closed on the next action or the daily sweep (5.10). |
| Staff channel deleted | Problem on the Tickets page; new tickets add pinged staff into the ticket instead (5.6). |
| Panel message deleted | Nothing breaks; `/ticket panel` in that channel finds the edit failing, forgets it and posts a new one. |
| Welcome card deleted | Its edits fail and are logged; the ticket goes on. |
| Opener leaves or is banned | Caught when a timer acts or someone clicks (fetchMember null): closed with "@Alex left the server." |
| Opener never writes (no form) | Waiting on the member from the start: asked after a day, closed after two. |
| Two staff claim at once | A conditional update: one wins, the other is told who has it, with Take it over. |
| Another module's event names a type that's gone, or a person not in the server | `result.refused` with the sentence 5.4 would say; with `answer` true, the person is told it. |
| Another module's buttons on a ticket | Its own handler checks who may press them; tickets only shows them (5.9). |
| Double clicks, retried events | Every change is a conditional update; createThread and createChannel return the same place on a retry; jobs write state before posting. |
| A form submitted after the cap filled | Refused with their answers shown back (5.4). |
| A type removed while tickets of it are open | They keep working with `type_name`; old panel buttons say it isn't offered. |
| Thread mode switched to channels with tickets open | Each ticket keeps its `kind`. |
| A staff member loses the role | They can't act (checked per click); pings in a staff channel they can't see notify nobody; in no-staff-channel mode they're checked before being added. |
| Raid: many tickets at once | 60 s per person, 20 per server per 10 minutes, the problem on the Tickets page, and no AI answers or summaries while it shows. |
| Troll tickets | Staff close them from the staff card without joining; Can't open tickets role. |
| Member pastes a phishing link or tries to make the AI promise things | The AI is told not to; URLs not in the FAQ and mentions are stripped from its answers; its card says it can be wrong; staff see everything. |
| The AI answers wrongly | "I need a person" is one click; staff set AI to "Sorts by urgency" in /settings; `AI_ANSWER_AT` raises the bar. |
| The AI rates urgency wrongly | One select on the staff card; staff's choice sticks. |
| Many servers | Every row, setting, ping and counter is per server; one bot's timers and queue cover all. |
| A bot in a busy server | The message handler costs one query outside tickets; AI work is in jobs; transcripts read in pages with `timeLeft()`. |
| More than 25 modals in an all-in-one bot | compose refuses at build; `config.ts` says types with forms count toward 25. |
| Discord's 2 renames per 10 minutes | The bot renames only on Move. A second move within 10 minutes keeps the old name and says so in the answer: "Moved. Discord only lets me rename it twice in 10 minutes, so its name stays for now." |
| Buttons in a locked, not yet archived thread | Expected to work (a click isn't a message); to check live before shipping (11). |
| Mentions typed into forms | Shown, never pinged (zero-width space). |
| A member is added who can't see the panel channel | addMember to a private thread works only for people who can view the parent channel; Discord's refusal is said: "I couldn't add @Bo. They can't see #support, where this ticket's thread is." |

## 11. Platform gaps

| Gap | Workaround |
|---|---|
| Bots can't ping roles or @everyone (3 people asked; triage `feature:bot-mention-everyone`). | The ping list: staff opt in where they already are (5.6, 5.8, 5.13) and are pinged by name; the owner when nobody has; reminders; no-staff-channel mode adds them to the ticket. Role mentions aren't shown at all, since they'd look like pings that never arrive. |
| Adding and removing people in a thread the bot made (`addMember`, `removeMember`) and setting a channel's permissions need `roles: true`, which asks servers for Manage Roles. | Accepted: Join, claim and add-member are tickets' core job, and channel mode needs Manage Roles anyway. `fetchMember` and `core.isStaff` need no flag (platform 38c766a0), so staff checks by role ask for nothing more. |
| No list of a role's members without `members: true` (Server Members intent, which the shared app has only while Discord allows). | Ping list instead of "everyone with the role". |
| No member-leave event without `members: true`. | The opener is checked with `fetchMember` when a timer acts or a button is pressed. |
| DMs to members need `messages: true`, which asks servers for Manage Messages. | No DMs: rating and Get a copy are in the ticket; DM transcripts are opt-in in code (`TRANSCRIPT_DM`), and modmail is later (section 12). |
| File links expire after about a day; `ctx.fetch` takes 1 MB, so most screenshots can't be re-hosted. | Members post screenshots in the ticket, and threads are kept (locked), so files stay in Discord; transcripts link to the message, not the file. Form file fields are off by default (5.3). |
| No HTML files (attachments refuse HTML). | Plain `.txt` transcripts, which Discord previews inline. |
| `fetchMessages` doesn't return embeds or components. | FAQ channels must be plain text (setting help says so); the bot's own cards appear in transcripts by their text only, so the transcript writes "(a card)" for empty ones. |
| `createThread` can't make a forum post (triage `feature:forum-create-thread-start-message`). | Not needed: forum posts are public anyway. Tickets are private threads in text channels. |
| A modal can't start filled in. | Forms show the current value in the card beside the button (FAQ). |
| Ephemeral messages only answer commands and buttons. | Everything the member must see in the ticket is public there; private answers only answer clicks. |
| Buttons have no `requires`. | `isTicketStaff` on every staff click (5.12). |
| Slash commands don't work in archived threads (Discord). | Closed threads stay unarchived (locked) through the window; after it, there's nothing left to do in them. |
| Buttons in a locked thread: not verified live. | Check in real Discord before shipping. If they don't work, close leaves the thread unlocked through the window and locks it as it archives; a member's message in the window reopens the ticket (it counts as a reopen). |
| No command mention ids in code, and the shared app's commands are `/<bot> ticket …`. | Copy says "/ticket queue"; `COMMAND` in `config.ts` holds how this bot's command is typed (camel-builder writes `/mochi ticket` on the shared app). |
| Modules can't call each other's code (each has its own `core`). | Core v2's event bus for actions, and its read-only registry (`core.module(id)`) for reads: the help desk's notes and hand-offs, and tickets' own `api.ts` (5.9). `emit` gives back the listeners' answers, so `tickets:open` answers with its outcome. |
| compose doesn't yet know `messageEvents` (#552, on main). | compose keeps "addressed" only when every module asks for it. |
| camelRun's agent definitions per tenant (200 hit once). | Tickets uses `ctx.ai`, no agent (5.7). |
| `createThread` adds 10 members at most; `createChannel` takes 25 members and roles. | The pinged added at creation are cut to 9; more join with Join. Handler roles and members are cut to 24. |
| A message in the bot's own threads isn't "addressed" under `messageEvents: "addressed"`. | Tickets keeps "all" (applications.md asks camel to count them as addressed). |

## 12. Out of scope

- **A web dashboard, HTML transcripts, hosted transcript pages.** camel-bots has no web pages for bots; Discord's text
  preview and the staff card do the job.
- **Forum-channel tickets and public help forums.** Forum posts can't be private, and the platform can't make them.
- **Support hours** (the panel closing at night). Later: a setting pair and a line on the panel.
- **Tickets from a message's right-click menu.** camel-bots has no message commands.
- **Modmail** (members DM the bot; staff answer in a thread; replies relayed by DM). Out of v1 by decision: it needs
  `messages: true` (Manage Messages for every server) and `dmChat`, the shared app's DMs are one chat shared with
  camelBot and every camel bot, and DMs are capped at 10 a minute. Later as its own module (`needs: ["tickets"]`),
  best on an own app (63% of ticket bots are). Ban appeals wait for it, since a banned person can't see a ticket.
- **Handing a ticket to a named colleague** (a user picker). Take it over covers it in v1 (5.8).
- **A `/ticket note` command.** Notes live on the staff card.
- **Snippets (saved replies).** Later, with modmail; staff can keep replies in the FAQ meanwhile.
- **Anonymous staff replies** in normal tickets (staff write as themselves in Discord).
- **Knowledge-base search, embeddings, learning from past tickets.** The FAQ is plain text read whole; 12,000
  characters is plenty for a typical server.
- **Auto-closing tickets the AI solved without the member saying so.** Only the quiet-close rule closes on its own.
- **Payments, order state, application roles, unbans.** Their templates, through the events in 5.9.
- **Voice tickets, cross-server tickets, translation of staff messages.**

## 13. Acceptance scenarios

For `tests/templates-tickets.test.ts` with `TemplateRig` (`IDS`: server guildA, panel channel `general`, Ada the
owner, Bo a member, Cy staff with roleA). `STAFF` = a staff channel id, `FAQ` a channel id. Settings by `exec` on
`core_settings`. `rig.decide` and `rig.ai` answer as each scenario says. Times: timers fired with `rig.alarm()`;
scenarios that need a ticket's clock moved set `last_at` / `closed_at` with `exec`. Events from other modules are
emitted by a small test module composed after tickets (`on:` handlers record what tickets emits).

**Setup and panel**
1. Given a fresh bot, when Ada runs `panel` in `general`, then a panel with buttons `tickets:open:support` (modal
   `tickets-support`), `tickets:open:report` (modal `tickets-report`) and `tickets:open:appeal` (modal
   `tickets-appeal`) is posted in `general` at once, `tickets_panels` has it, `tickets_pings` has Ada (on) for all
   three types, `tickets_state.setup_by` is Ada, and Ada's private card says "Your ticket panel is up" and "You'll be
   added to each new ticket and pinged there", has a role picker, a channel picker, "Make one for me", "Add your FAQ",
   and the line saying the AI reads new tickets.
2. Given that panel, when Ada runs `panel` in `general` again, then nothing new is posted, the stored panel is edited,
   and the card says "The panel here is up to date".
3. Given `general` refuses sends, when Ada runs `panel`, then the card says "I couldn't post the panel here." and
   `tickets_panels` is empty.
4. Given `general` is a forum (getChannel), when Ada runs `panel`, then nothing is posted and the card says "Private
   threads can only be made in a text channel."
5. Given @everyone's overwrite in `general` denies `threads`, when Ada runs `panel`, then the panel is posted and the
   card warns "Members can't write in threads here."
6. When Ada clicks `tickets:setup:make` with Ticket staff = roleA, then a private channel `ticket-staff` is made with
   roleA and Ada, `logChannel` is set to it, and the staff channel's first message ("New tickets show up here", with
   `tickets:pingme`) is posted there.
7. When Ada picks a staff channel that refuses sends, then the setting stays empty and the card says "I can't post in".
8. When Ada picks a staff channel whose @everyone overwrite doesn't deny `view`, then the setting stays empty and the
   card warns "Everyone can see"; when she clicks `tickets:setup:anyway:<id>`, it is saved and the first message is
   posted there.
9. When Ada submits `tickets-faq` with 300 characters, then `tickets_faq.text` has them and the card says "Your FAQ has
   300 characters."
10. Given a stored panel and a changed `PANELS` text, when Bo clicks one of its buttons, then the ticket opens and the
    panel message is edited to the new text.
11. Given a staff channel the bot made with no roles, when Ticket staff is set to roleA (in /settings), then
    `settingsChanged` lets roleA into that channel with `setPermissions`.

**Opening**
12. Given Ada ran `panel` and set nothing else, when Bo clicks `tickets:open:support` with modal `tickets-support` and
    `need` = "I paid but didn't get my role", then a private thread `support-1` is made in `general` with members
    [Bo, Ada], the welcome card mentions Bo, quotes the answer, has Close and no Claim, the ticket then gets "🔔 <@Ada>,
    a new ticket is waiting.", the row is open with `type` support, and Bo's answer is "Your ticket is open. Go to
    <#…>."
13. Given Ticket staff = roleA, then the same welcome card has Claim too.
14. Given Bo has `support-1` open, when he submits the form again, then nothing is made and the answer says he has a
    Support ticket open and quotes what he wrote.
15. Given Bo opened a Report a minute ago, when he opens a Support ticket within 60 s, then he's told when he can.
16. Given 20 tickets opened in this server in 10 minutes, when Cy opens one, then it's refused with "A lot of tickets
    are opening right now" and the Tickets page shows the burst problem.
17. Given Bo has the Can't open tickets role, when he clicks a panel button, then he's told he can't open tickets.
18. Given core's raid mode on since T and fetchMember(Bo).joinedAt after T, when Bo opens a ticket, then he's told
    tickets are paused for new members; Cy, who joined before T, opens one.
19. Given `where` = channel, a category and no staff channel, when Bo opens a ticket, then `createChannel` gets name
    `support-1`, the category, members [Bo, Ada], roles [roleA].
20. Given createThread throws "Missing Permissions: Create Private Threads", when Bo opens a ticket, then Bo is told "I
    couldn't open your ticket, because I'm missing a permission in <#general>. Please tell a staff member about it.",
    no row is stored, the Tickets page names the permission, and with STAFF set, STAFF gets "⚠️ <@Bo> couldn't open a
    Support ticket."
21. Given a panel with 7 types (config), then the panel is a select `tickets:open`; choosing a type with a form answers
    privately with a "Fill in the form" button opening its modal.
22. Given a type `verify-help` on no panel, when Bo clicks `tickets:open:verify-help` on another module's message in
    channel `verify`, then the thread is made in `verify`, and that message isn't edited.
23. Two servers: a ticket in guildB gets number 1 there, and guildA's numbering is untouched.

**Staff hear about it**
24. Given Staff channel = STAFF and Cy on the ping list, when Bo opens a Report ticket, then a staff card is posted to
    STAFF mentioning Cy, with Join, Claim, Note, Move, Close and a priority select.
25. Given STAFF and nobody on the ping list, when Bo opens a ticket, then the staff card mentions Ada (the owner) and
    says "Nobody asked to be pinged for Support tickets, so the owner was." with `tickets:pingme`.
26. Given no staff channel and an empty ping list, when Bo opens a ticket, then createThread's members are [Bo, Ada]
    and Ada is pinged in it.
27. Given STAFF refuses sends, when Bo opens a ticket, then the pinged are added to the thread instead and pinged there,
    and the Tickets page shows the staff channel problem.
28. When Cy (roleA) clicks `tickets:join:1`, then Cy is added to the thread and, not being on the ping list, his
    answer offers "Want a ping for every new ticket?" with `tickets:pingme`; his next Join on another ticket doesn't
    offer it again. When Bo clicks Join, then "Only the staff can join tickets." and nothing is added.
29. When Cy clicks `tickets:pingme` (on the staff channel's first message) while handling Support and Report, then
    `tickets_pings` has Cy on for both and his private answer says so; clicked again, they're off.
30. Given Ada is the only one on Support's list, when she clicks `tickets:pingme`, then she's told "Nobody else is
    pinged for Support tickets, so the server's owner will be."
31. Given the thread is archived, when Cy clicks Join, then `editThread` unarchives it before `addMember`.

**AI**
32. Given AI "answer", a FAQ, decide answering `answerable` 0.92 and `urgency` 1.1, and ai returning `{"answer":"Press
    Verify in #welcome.","handOff":false}`, when Bo opens a Support ticket with a form, then after the drain alarm the
    ticket gets the AI card with that answer and both buttons, the staff card says the AI is answering and mentions
    nobody, and priority is Normal set by the AI. With no staff channel instead, Ada is in the thread and isn't pinged.
33. Same, with `answerable` 0.3: no AI card; the pinged are pinged ("needs a person"); the welcome status is "Waiting
    for the staff since".
34. When Bo clicks `tickets:solved:1`, then the ticket closes with reason "Solved by the FAQ answer." and `solved_by_ai`
    = 1; when Cy clicks it, then "Only the person who opened this ticket can answer that."
35. When Bo clicks `tickets:human:1`, then "Okay. I've let the staff know…" is posted, `ai_state` is off, and the
    pinged are pinged.
36. Given the AI answered once, when Bo writes again, then a second answer comes; after two, his next message hands off
    with "I'll get a person to help with this."
37. Given the AI is answering, when Cy writes in the ticket, then `ai_state` is off and Bo's next message gets no AI
    answer.
38. Given ai throws "budget", then the ticket hands off silently, the staff card shows the AI-off footer, and
    `tickets_state.ai_off_day` is today; a second ticket that day makes no decide call.
39. Given ai's answer contains `https://evil.example` (not in the FAQ) and `<@300000000000000003>`, then the posted
    answer has neither.
40. Given the Report type (`ai: false`), a ticket another module opened, or the burst problem on, then decide is asked
    only `urgency`, and ai isn't called.
41. Given a Report ticket and decide's `urgency` 2.8, then the staff card is "🔴 Urgent" and the check timer is due at
    a quarter of Remind staff after from its opening.

**Staff actions**
42. When Cy clicks `tickets:claim:1`, then `claimed_by` = Cy, Cy is added, both cards show "@Cy", and the ticket gets
    "🙋 <@Bo>, <@Cy> is helping you now."; a second claim by Ada says Cy has it, with `tickets:take:1`.
43. When Ada clicks `tickets:take:1`, then Ada is the claimer, is added, the ticket says she's helping, and STAFF gets
    "↪️ <@Cy>, <@Ada> took over Support #1."
44. When Cy submits `tickets-note` "checked logs", then `notes` has it, the staff card shows it, and nothing is posted
    in the ticket.
45. When Cy picks report in `tickets:move:1`, then the thread is renamed `report-1`, the ticket says it was moved, and
    the Report pinged are pinged.
46. When Cy picks High in `tickets:prio:1`, then priority is 2 by staff, and a later triage doesn't change it.
47. When Cy runs `add-member member:Bo2` in the ticket, then addMember is called and "➕ <@…> was added" is posted; Bo
    running it is refused; `remove-member` on the opener is refused with "Close it instead."

**Quiet tickets and reminders**
48. Given STAFF, and Bo wrote last 61 minutes before the check timer's due time and nobody answered, when the alarm
    fires, then STAFF gets "⏰ Support #1 has waited 1 hour for an answer." mentioning the pinged, and the timer is set
    for 4 hours after. With no staff channel, the ticket gets "⏰ <@Ada>, this ticket has waited 1 hour for an answer."
49. Given Cy answered last a day before the timer's due time, when it fires, then the close request mentioning Bo is
    posted with "Yes, close it" and "I still need help"; a day later with no message, the ticket closes with "Closed
    because nobody wrote for 2 days."
50. Given a close request, when Bo writes, then `close_asked_at` is 0 and the side is member; the next timer is a
    staff reminder, not a close.
51. Given fetchMember(Bo) is null when the timer acts, then the ticket closes with "<@Bo> left the server."

**Closing and after**
52. When Bo submits `tickets-close` on `support-1`, then the row is closed by Bo, the thread is locked (not archived),
    the closed card has five rating buttons, Reopen and Get a copy, a transcript job is queued, and `tickets:closed`
    is emitted.
53. When Cy runs `close reason:Refund sent`, then the closed card says "Closed by <@Cy>. Reason: Refund sent."
54. When Bo clicks `tickets:rate:1:4`, then `rating` = 4, the card thanks him and offers "Add a comment", the staff
    card says "Rated ★★★★☆", and `tickets:rated` is emitted with 4 stars; Cy clicking a rating is refused.
55. When Bo clicks `tickets:reopen:1` within the window, then the thread is unlocked and unarchived, the row is open,
    and the claimer (or the pinged) is pinged; after `MAX_REOPENS`, refused.
56. Given `history` holds 250 messages, when the transcript job runs, then a file `support-1.txt` with 250 message
    lines, the form answers and the staff notes is posted to the Transcripts channel, and the summary from ai is on
    the log card.
57. Given 1,500 messages, then the file keeps the newest 1,000 and says the oldest were left out.
58. When the `after` timer fires for a thread, then the closed card loses its buttons and the thread is archived; for a
    channel, `deleteChannel` is called.
59. When Bo clicks `tickets:copy:1`, then he privately gets a file without the staff notes; again within 60 s, he's
    told to wait.

**Other modules (5.9)**
60. When the test module emits `tickets:open` in Bo's click with type support, `from: "store"`, heading "From the
    store" and two answers, then a ticket opens without a form, the welcome card shows "From the store" and both
    answers, Bo's click is answered "Your ticket is open…", the answer `emit` gives back is `{ opened: { number: 1,
    … } }`, the ticket waits on staff, and `tickets:opened` is emitted with `from` store. With no answers, it waits on
    Bo.
61. Given a test module registered as `helpdesk` whose `handoffFor` returns a question, an answer and a link, when Bo
    clicks `tickets:open:support` with no form fields, then a ticket opens with "From the help desk", the question,
    the answer and the link on its welcome card, and decide is asked only `urgency`. Given his Support ticket is
    already open, the hand-off is posted in it and he's told "so I added your question to it". Given `handoffFor`
    returns null, the click answers with the "Fill in the form" card and nothing opens.
62. When it emits `tickets:open` with `answer: false` and a type that's gone, then nothing is replied and the
    answer's `refused` is "That kind of ticket isn't offered any more. Pick another one from the panel."
63. When it opens a ticket with `rows` holding `moderation:acc:7`, then the staff card has that row, still after a
    claim re-renders it; with no staff channel, the welcome card has it. A click on it goes to the test module, not
    tickets.
64. When it emits `tickets:update` with new lines, then the staff card shows them; when it emits `tickets:close` with
    outcome "Accepted", then the ticket closes, the closed staff card says "Outcome: Accepted.", and `tickets:closed`
    carries its `ref`. When it emits `tickets:ping` with "Bo says they've paid.", then the claimer (else the pinged)
    is mentioned under the staff card with that text, or in the ticket with no staff channel. When it emits
    `tickets:update` with `side: "member"`, the ticket waits on staff and the check timer is set for a staff reminder;
    with `side: "staff"`, it waits on Bo. Given a type with `rating: false`, the closed card has no star row. Through
    the registry, `core.module("tickets")?.isTicketStaff(guild, cy, "support")` is true and for Bo false.
65. Given fetchMember(Bo).timedOutUntil in the future, when the test module opens an appeal for Bo, then the welcome
    card says he can't write while timed out.

**Stats and queue**
66. Given 3 open tickets (urgent, normal waiting 2 h, normal answered), when Cy runs `queue`, then they're listed in
    that order with their states; Bo running it is refused.
67. Given 4 closed tickets with first answers after 10, 20, 30 and 40 minutes and ratings 5, 4, 5, then Stats (7 days)
    says "Half got a first answer within 20 minutes", "Rating 4.7", and lists Cy with their counts.

**Data and composition**
68. Given a ticket closed 91 days ago, when the sweep runs, then its answers, notes, reason, rating note, summary and
    `extra` lines are empty and the row stays; at 401 days it's gone.
69. A message in `general` that isn't a ticket runs exactly one tickets query and no Discord call.
70. Composed with moderation, welcome and leveling: the bot checks clean (no problems, no warnings), command
    characters stay under 8,000, and a ticket still opens and a message still earns XP.
71. Composed with ai-helpdesk: the bot checks clean; the setup card says "Your FAQ is the help desk's notes" with no
    Add your FAQ button; a Support ticket's triage gets `notesFor`'s text as its FAQ; and `faqText` returns the
    config FAQ and the typed one.

**Builder-eval tasks** (camel-builder, with `use_template`):
- "A simple ticket bot for my small server." → uses tickets with its defaults: no role, channel or user ids in code,
  and the reply tells the owner to run `/ticket panel` in the channel where members should find it.
- "A ticket bot for my Roblox shop with Support and Order tickets; Order asks for the item and the payment method."
  → uses tickets; `TICKET_TYPES` has `order` with those two questions; an order ticket opens with them on the welcome
  card.
- "Tickets as channels in my Tickets category, and close them after 12 hours of no reply." → `where` default channel
  (or set), `quietClose` default 12h.
- "When a ticket opens, ping @Support." → the bot explains role pings once and points to Ping me for new tickets; no
  role mention is added to code.
- "Answer common questions with AI from our FAQ: refunds take 3 days, verify in #welcome." → `FAQ` in `config.ts`
  holds both; a Support ticket asking about refunds gets an AI card (with decide and ai answering as in 32). With the
  help desk in the bot too, the facts go in its `STARTER_NOTES` instead, and tickets reads them (71).

## 14. Scope

**v1 must have**
- `/ticket panel` that posts the panel at once (and updates it in place when run again), then the private card:
  staff roles, a staff channel (Make one for me, the everyone-can-see warning, its first message with Ping me), the
  FAQ form, permission checks, and the plain line about the AI.
- Panels from `PANELS` (buttons or select, `color`, `image`), self-updating; types with forms; `/ticket open`;
  `tickets:open:<type>` buttons on other modules' messages.
- Threads and channels (overflow categories), caps, cooldown, burst guard, Can't open tickets role, new members paused
  in raid mode, honest messages when a ticket can't open.
- Welcome card (Claim only with a team), staff card (live, priority colors), the staff channel's first message.
- The ping list: Ping me in four places, the setup person from the start, the owner when nobody is on it, and the
  no-staff-channel mode that adds the pinged to the ticket.
- Triage with `ctx.decide` (urgency, answerable); the AI first answer with its buttons and hand-off; the FAQ from code,
  setup and a channel, or the help desk's notes.
- Join, claim, Take it over, unclaim, Note, Move, priority, add and remove members.
- The check timer: staff reminders by priority, close request, quiet close, opener left.
- Close with reason (both cards, command), rating with comment, reopen window, Get a copy, archive or delete.
- Transcript job with summary; log card or staff card.
- `/ticket queue` with Stats; retention sweep.
- The bus (`tickets:open`, `tickets:update` with `side`, `tickets:close`, `tickets:ping` in; `tickets:opened`,
  `tickets:closed`, `tickets:rated` out), a type's `rating`, and `api.ts` (`isTicketStaff`, `ticketIn`, `getTicket`,
  `faqText`); the help desk's notes and hand-off read through core v2's registry ([seams.md](seams.md)).
- README.md (what to change where), catalog entry, tests for the scenarios above.

**If v1 must be smaller, cut in this order** (each is self-contained):
1. Per-type teams (`team_<type>` settings): everything uses Ticket staff.
2. Move: staff close it and ask the member to open the right type.
3. Stats view (keep the queue).
4. Ratings' comment form and Get a copy.
5. The AI summary (transcripts stay).
6. The FAQ channel (the typed FAQ and `FAQ` in code stay).
7. Self-updating panels (running `/ticket panel` again updates one).
Never cut: the panel posted by one command, the ping list with its owner fallback and the no-staff-channel mode,
honest messages when a ticket can't open, reminders, the triage gate before any AI answer, quiet close, transcripts,
and the events seam (store orders and moderation's appeals build on it).

**Later**
- The `modmail` module (section 12), and ban appeals with it.
- Support hours; per-type categories and staff channels; snippets; per-type ping choices; handing a ticket to a
  named colleague.
- DM transcripts (`TRANSCRIPT_DM`) once the Manage Messages ask is acceptable for that bot.
- The help desk writing the first answer in new tickets from its notes (its spec's later item), in place of tickets'
  own when both are in the bot.
- Moving the AI answer to an agent for very busy bots, if one-at-a-time event time becomes the limit.

## Review

Second author's pass, 2026-10-28. What changed, and why.

**Small servers first.** The median ticket server has 19 members and week-2 use is 5%, so the first ticket often comes
weeks after setup, to an owner who did nothing more than run one command.
- `/ticket panel` posts the panel at once and answers with "it's up, here's what happens", then three optional extras.
  The original's card-first flow (four numbered steps, then **Post the panel here**) asked a small server to read a
  setup form before anything worked. Running it again updates the panel in place, so there's no second panel and no
  separate **Update the panels** button.
- A new section, "A small server, start to finish", lists every line such a server sees. Claim is hidden when there's
  no team (one person has nothing to claim). While the AI may answer, the people pinged are already in the thread but
  not pinged; they're pinged if it hands off.
- When a ticket can't open, the member was told "I've told the staff". In a server with no staff channel that wasn't
  true: only the /settings page knew. Now the member is told what's wrong and asked to tell a staff member, and a
  staff channel gets an alert.

**The ping list, made to work.** As written, the only way to opt in was `/ticket queue` → Ping me, and an empty list
meant "Nobody was pinged". Now **Ping me** is offered where staff already are: the staff channel's first message,
with an All Messages tip; a staff card that pinged the owner; and their first Join or Claim, asked once. A type with
nobody on its list pings the server's owner, so every ticket reaches a person. Opting out sticks when `/ticket panel`
is run again.

**Seams on core v2.** The `TicketKind` interface with its hooks, the write helpers in `api.ts` (`openTicket`,
`sayInTicket`, `refreshCards`) and the `kinds.ts` writer in `assemble.ts` are gone. In their place, four bus events come
in (`tickets:open`, `tickets:update`, `tickets:close`, `tickets:ping`) and three go out (`opened`, `closed`,
`rated`), plus four read-only exports through the registry (`isTicketStaff`, `ticketIn`, `getTicket`, `faqText`). A
module's own row and lines ride on the cards. That covers store orders, absorbing store.md's seven asks (types, open
data, staff lines and row, outcomes, ratings, a staff ping, the Order team check), and moderation's appeals, where it
replaces `openTicketFor`. Applications is its own module, not a kind, as
the lead and applications.md settled. The help desk follows ai-helpdesk.md's section 11: its notes are the one FAQ
(`notesFor`), and Ask the staff is a plain `tickets:open:<type>` button that tickets resolves with `handoffFor`, both
through the read-only registry. Tickets exports `faqText` for the help desk's one-time import.

**Cut for v1.** The modmail section (out of v1 by decision, now two lines under section 12). Giving a ticket to a
named colleague (**Take it over** on a claim conflict covers it). The `/ticket note` command (with no staff channel its
notes reached nobody). **Update the panels**.

**Safety and correctness.**
- A staff channel that everyone can see gets a warning and a "Use it anyway" button.
- Timed-out openers can't write in threads, which matters for appeals, so the welcome card tells them.
- In core's raid mode, new members are paused from opening tickets.
- The burst guard also turns off AI answers and summaries. A day-long ticket raid now costs about $0.60, down from
  about $4.
- The prototype's `logChannel` key keeps its meaning (the staff channel); the separate archive is `transcriptChannel`.
- The column `kind` no longer means two things.
- The `where` help no longer claims threads avoid Manage Roles: adding staff to a thread needs `roles: true`, so every
  ticket bot asks for it. (`fetchMember` itself needs no flag since platform 38c766a0.)

**Numbers.** A triage decide with the FAQ in its state is about $0.0002, not $0.00002. The `ctx.ai` figures are marked
as estimates (DeepSeek V4.1 Flash at list price, up to twice that at peak rates).

**For the founder.**
1. Should the owner be pinged when no staff member has opted in, even in a big server with a staff channel? I chose
   yes, because a ticket nobody hears about is the worst outcome. The other choice is to fall back only when there's
   no staff channel.
2. Is posting the panel at once right? The original author put a setup card first, so the owner could pick roles and
   a staff channel before anything went public.
3. Every ticket bot asks servers for Manage Roles. The platform now lets `fetchMember` work without it (38c766a0), so
   staff checks don't need it; adding people to a private thread still does. Is Manage Roles for Join and add-member
   acceptable, or should thread-mode bots ask Discord for less some other way?
4. Three default types (Support, Report a member, Appeal) were kept. Appeal may feel formal in a 19-member friend
   server, and dropping it is one line.

**For the lead (other specs).** Settled in [seams.md](seams.md) (2026-10-28): verification's #verify allows Send
Messages in Threads and denies Create Threads; moderation's appeals, giveaways' prize claims, economy's request items
and the store's orders all emit `tickets:open`; the store's two asks (`rating: false` on a type, `side` on
`tickets:update`) are in 5.3 and 5.9, and it listens to `tickets:closed` only; `emit` gives back the listeners'
answers, so there is no `data.result`; registry reads pass no `ctx`.
- Still to check live before shipping: buttons in a locked thread (section 11).

**Still weak.** If a server has a staff role but no staff channel, its other staff only hear about tickets once
they're pinged, and the card only suggests making a staff channel. Opting in still depends on staff pressing a
button, and the owner fallback covers the gap. The FAQ channel setting still shows in /settings when the help desk
makes it unused. Its help text says so, but core can't hide a setting.
