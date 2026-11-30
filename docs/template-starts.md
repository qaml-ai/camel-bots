# Template starts

A camelai.com page links to `/new?for=<slug>&add=<id>,<id>`. After sign-in and agreement to the Terms,
the template arm opens a one-screen Quick-Start at `/new?start=<id>`. A supported `?lang=` on the page link
survives Discord sign-in, the Terms handoff and the redirect to Quick-Start or the control create flow.
The page, opening card, seeds, questions and answers have catalogs in English, Spanish, Brazilian Portuguese,
French, German, Japanese and Hindi.

Quick-Start shows what the bot does. The person can edit its name and picture and choose Camel's shared app
or connect their own Discord app. On the shared app, “Use this name and picture in Discord” is on by default.
With that option selected, creating the bot saves its Look in Discord to `bot_profiles`. On an owned app,
edits apply to its Discord profile.
The optional customization box starts with any known add-on picks in the page language. Returning to the same
template page within 24 hours reopens the owner's unpublished bot in chat.

Both paths first copy the template files and save the bot without a model call. The bot is still unpublished.

- **Case 1.** With blank customization in English, or in any language for the multilingual `voice` template,
  chat opens on the primary “Add to Discord” action. The card prefetches the signed install URL and checks for
  test settings. With nothing to review, the button links directly to Discord in the same tab on mobile or a new
  tab on desktop. If the URL is still loading or settings need review, the click opens the resulting URL in the
  same tab on mobile. Desktop falls back to the same tab if the popup is blocked. Apps that need a channel pick
  open the bot's channel picker. The confirmation on return publishes the saved bot before binding it.
- **Case 2.** With customization in any language, or a non-English language on a template other than `voice`,
  chat automatically sends the customization or a localized translation request to camel-builder. The
  `<template-start>` block identifies the saved copy. For non-English, non-`voice` starts it also names the locale
  and asks the builder to translate Discord command descriptions, messages, buttons and setup prompts while
  preserving internal identifiers and database schemas.

Ticket, dnd, trivia, giveaway and economy run a demo as camel-builder in the test channel. Demos use no AI and
need no setup. Trivia shows its announcement first, then its first question with answer buttons after 10 seconds
on the preview's next alarm tick. Its `core:timer` alarm runs with the saved code and the builder actor.
Welcome skips the demo because its default name check calls AI on a member join.

In web mock mode, `/new?start=template_link&mockTemplate=voice&mock=empty&fast` (or `&lang=pt-BR`) opens Quick-Start for review, and `/?mockTemplateCard=voice&mock=empty&fast` (or `&lang=pt-BR`) opens the chat directly on the ready `TemplateStartCard`.

## Setting and rollout

`TEMPLATE_STARTS` is `off` by default. An invalid value stops the node.

- `off`: today's flow, no assignments.
- `team`: template starts for `OPS_MCP_USERS` only. Everyone else gets today's flow and no assignment.
- `ab`: everyone gets an assignment. The first byte of sha256(`template-starts-v1:<user id>`) below 128 is
  `template`; the rest is `control`. A person's arm stays the same across pages.
- `on`: everyone gets the template arm.

Roll out off → team → ab → on. In team, try each page, its test-channel demo, a blank start, a customization and the
install path on a phone. Check the ops tool with `team: true`. In ab, leave the experiment running long
enough for seven days of activity after each start. A nonempty `prompt` or an unknown slug keeps the existing flow.

Both direct `/new` links and Discord sign-in callbacks enroll. A control redirect keeps `for`, `add` and `lang`.
On landing, `land()` marks the pending control row with `landed_at`. A direct visit creates a landed row only
if that owner and slug have no control row from the last 24 hours. Refreshing the page reuses that count.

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
queues the localized seed and any customization as the kickoff for camel-builder. Partial draft files and their copy records may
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
bot and the card's source text and answer labels. It tells camel-builder to build on the saved bot.
The web displays the localized card above the message. In history the card is read-only, and its text comes
from the saved block even if the shared entry changes later. `ownWords` escapes the tag in text the person types.

## Measurement

The read-only ops tool `template_starts` takes `days` (30 by default, at most 30) and `team` (false by default).
It returns a row for each arm with starts, distinct people, new accounts (made within the preceding day), bots made,
published, currently in a server, and used by others within seven days of the start. A control start is attributed
to the first bot its owner creates within a day. Repeated starts count separately; bot and people counts are distinct.

Five measures count distinct owners in each arm across the attributed bot and any bots they create after the start.

| Measure | Owners counted |
| --- | --- |
| `any_published` | At least one of those bots has a published version. |
| `any_in_server` | At least one currently has a server binding. |
| `any_other_user_7d` | Someone other than the owner used one in the first seven days. |
| `discord_active_7d` | At least one UTC day with qualifying Discord activity in the first seven days. |
| `discord_active_2_days` | At least two distinct UTC days with that activity in the same window. |

Discord activity includes non-scheduled usage events and completed voice sessions with speech or a
non-error, non-credentials end reason.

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
Add the entry’s text and answers to all seven catalogs in `web/src/i18n/`.
If a page's URL differs from `<slug>-bot`, update `templateStartBlock`'s page mapping too.

Only add a demo when the fresh bot gives a useful visible reply without setup or AI, and prove it in the demo tests.
Single-module commands have no group; previews take the manifest name alone (for example `roll`), without Camel's
bot-name prefix. Run the entry, demo, route, start, lead-block and web tests before changing the rollout setting.
