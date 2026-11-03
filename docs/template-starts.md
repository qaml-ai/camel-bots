# Template starts

A camelai.com page links to `/new?for=<slug>&add=<id>,<id>`. A matching entry in
`src/shared/template-starts.ts` can skip the create flow: after sign-in and agreement to the Terms, the server
copies its templates into a new bot on Camel's shared app and saves them. No model runs and nothing is published.
A demo, where the entry has one, runs in the test channel as camel-builder. Demos use no AI and need no setup.
Ticket, dnd, trivia, giveaway and economy have demos. Trivia shows its announcement first, then its first question
with answer buttons after 10 seconds, on the preview's next alarm tick. Its `core:timer` alarm fires automatically
in the test channel with the saved code and the builder actor.
Welcome has no demo: its default name check calls AI on a member join.

In web mock mode, `/new?start=template_link&mockTemplate=dnd&add=crits&mock=empty&fast` opens the card for review.

The chat shows camel-builder's opening card and one question. An answer sends `@name <message>` through the normal
chat. Known add-on picks appear first as "Add what I picked"; unknown ids are ignored. The web passes their resolved
sentences when starting, so the server can recognize that answer later. "Add it as it is" opens the usual install
screen. The confirmation on return publishes the saved bot before binding it.

## Setting and rollout

`TEMPLATE_STARTS` is `off` by default. An invalid value stops the node.

- `off`: today's flow, no assignments.
- `team`: template starts for `OPS_MCP_USERS` only. Everyone else gets today's flow and no assignment.
- `ab`: everyone gets an assignment. The first byte of sha256(`template-starts-v1:<user id>`) below 128 is
  `template`; the rest is `control`. A person's arm stays the same across pages.
- `on`: everyone gets the template arm.

Roll out off → team → ab → on. In team, try each page, its test-channel demo, an answer, a typed message and the
install path on a phone-width chat. Check the ops tool with `team: true`. In ab, leave the experiment running long
enough for seven days of activity after each start. A nonempty `prompt` or an unknown slug keeps the existing flow.

Both direct `/new` links and Discord sign-in callbacks enroll. A control redirect keeps `for` and `add` and is
consumed by the create page once (`landed_at`), so it does not redirect to itself or count twice.

## Storage and failures

`template_starts` keeps the random URL-safe id, owner, slug, cleaned picks (up to 20), arm, bot, created_at,
claimed_at, made_at, delivered_at and answer. `templated` records whether copying and saving worked;
`picked_message` holds the web's resolved add-on sentences. `landed_at` records the control redirect's handoff.
The owner index serves the pending card. Rows stay for experiment reports; links expire after 24 hours.
Deleting a bot sets the start's bot to null.

GET `/api/template-starts/:id` reads only the owner's unexpired start. POST to its `/start` claims a template arm
once, as idea links do: a second call returns the same bot, a concurrent one gets `409 start_starting`, and a deleted
bot gets `410 start_used`. Names are numbered when taken. Copying uses `planTemplate`, version-checked draft writes
and `recordCopies`, including a partial write. Saving uses the same snapshot validation and store as the builder's
save tool. It makes no `bot_versions` row.

If copying or saving fails, the bot remains, with the saved starter. The response has `templated: false`; the web
leaves the entry's seed as the idea path's kickoff for camel-builder. Partial draft files and their copy records may
remain for it to finish. A failed demo is logged and does not fail the start.

## The opening card and lead block

`Builder.state` returns the newest made, templated start whose bot still exists and whose card has not been delivered.
Only a start made in the last 24 hours counts, for the card and for the lead block, so an ignored card stops after a day.
It carries `madeAt`, when its bot was made. The web shows the card only for the bot in view, and while it waits the chat
is about that bot, whatever older messages name, however late the history loads, and after a reload, until the person
turns to another bot: picks one, or names one in a message sent after `madeAt`. The next message about that bot takes it once: an explicit `@name` takes
precedence over the open bot. `answer` is an answer id when its message matches, otherwise `picked` when the picked
message matches, otherwise `typed`. An add-on with the same words as a regular answer records that answer id.

A `<template-start>` block leads that message, before the other blocks. Its plain lines name the page, templates,
bot and the card's exact words and answer labels. It tells camel-builder to build on the saved bot, never remake it.
The web removes the block from the person's words and shows its card above that message without buttons. The block
keeps the words as shown, even if the shared entry changes later. `ownWords` escapes the tag in text the person types.

## Measurement

The read-only ops tool `template_starts` takes `days` (30 by default, at most 30) and `team` (false by default).
It returns a row for each arm with starts, distinct people, new accounts (made within the preceding day), bots made,
published, currently in a server, and used by others within seven days of the start. A control start is attributed
to the first bot its owner creates within a day. Repeated starts count separately; bot and people counts are distinct.

It also returns median builder messages per start, including zeros, people active on at least two UTC days, and
counts by answer for the template arm. Message and activity counts use the start's UTC day and the next six because
those tables keep daily totals. Recent starts have incomplete windows. Deleted bots lose their events and stop
counting in bot metrics. No starts gives a null message median.

## Adding a page

Add an entry in `src/shared/template-starts.ts` whose slug is also in `START_SCREENS` in
`web/src/lib/start-screens.ts`. Use offered template catalog ids. Keep the written limits and at most four answers,
with distinct slug-shaped ids. The entry's `name` and `emoji` are the bot's name (numbered when the person has one by
that name) and picture (the seed's when another of their bots shows it), and must pass the web's name rules and be one
of its `PICTURES`. The seed gives the description; the card says what the copied bot does.
If a page's URL differs from `<slug>-bot`, update `templateStartBlock`'s page mapping too.

Only add a demo when the fresh bot gives a useful visible reply without setup or AI, and prove it in the demo tests.
Single-module commands have no group; previews take the manifest name alone (for example `roll`), without Camel's
bot-name prefix. Run the entry, demo, route, start, lead-block and web tests before changing the rollout setting.
