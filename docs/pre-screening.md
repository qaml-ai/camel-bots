# Pre-screening: deciding before a bot's turn

**Status: a design, not built (2026-10-28).** It needs two things first: the founder's budget decision (below) and a
camelRun change (a per-account concurrency override). Everything here is a proposal to agree on.

## Why

A bot's events run one at a time (`BotDatabase.beginEvent`): one SQLite database, one log in Postgres, each event's
writes one transaction. That keeps bots simple and correct, and it is fine while a turn takes milliseconds: an empty
handler's turn is 2.3 ms locally (about 375 events a second), the leveling template's 5.3 ms (about 165 a second).

A moderation bot that calls `ctx.decide` on every message holds its turn for the whole decision. Measured locally
(2026-10-28), a handler awaiting a 300 ms `ctx.decide` makes a 322 ms turn: **3.1 messages a second**, whatever the
node's CPU, for every server the bot is in together. A burst faster than that grows the bot's queue; past 200 waiting
(`BACKLOG_CAP`) its background events are shed. Our largest servers have 76k, 35k and 22k members.

The decision needs nothing from the bot's database: only the message and the bot's questions. So it can be asked
before the turn, many at once and in batches, while the turn only applies the bot's thresholds (milliseconds).

## Shape

### The manifest declares the questions

```ts
import type { Bot, Manifest, Questions } from "camel-bots";
const RULES = {
  toxic: { type: "noul", instructions: "Insults, slurs or threats against someone." },
  spam: { type: "noul", instructions: "Spam, a scam, or a phishing or scam link." },
} satisfies Questions;
export const manifest = { messages: true, screen: { questions: RULES } } satisfies Manifest;
export default {
  async message(event, ctx) {
    const screened = event.screened;
    // Not screened (an error, or a message without text): ask now, or let it pass.
    const answers = screened && "answers" in screened ? screened.answers : null;
    if (!answers) return;
    if (answers.toxic.noul > 0.9 || answers.spam.noul > 0.9) await ctx.discord.deleteMessage(event.message.id, event.channel);
  },
} satisfies Bot;
```

- `screen: { questions }`: the questions decided for each message event the bot gets that has text, in a server.
  The state is the message's content (as the guide's moderation bot passes it today). Messages from bots it hears
  (`hearBots`) are screened too.
- `event.screened`: `{ answers }` as `ctx.decide` returns them, or `{ error: { kind, message } }` with `kind`
  `"budget"`, `"unavailable"`, `"timeout"` or `"refused"` (camelRun refused the questions: the bot's to fix). Absent
  when the message has no text or the bot has no `screen`.
- Validated when the version is saved (src/runtime/bundle.ts) as `ctx.decide`'s questions are, so a bad question fails
  the check, not every message.
- The template system's moderation module (templates/lib/, branch claude/discord-bot-templates-14bf59) is already
  written so that its AI step reads one place for the answers; it would move to `event.screened`.

### Where it runs: on the owner, before the turn, overlapping the queue

On the node that owns the bot, in `Dispatcher.runHere`, after the shed check and the version's load, and **before** the
event takes its place in the bot's queue:

1. If the version has `screen` and the event is a message with text, the node **starts** the decision (it doesn't
   wait for it) and attaches the pending answer to the event.
2. The event queues in its place as now (src/app/bot-order.ts keeps arrival order; addressed messages in the
   interactive lane).
3. When its turn comes, it waits for its own answer, which has usually come back while it waited behind others, then
   runs the handler with `event.screened` set.

So decisions overlap the queue: the turn waits only for the answer at the head, not for the sum of them. The bot's
rate becomes the lower of its turn rate (milliseconds of threshold logic: 100+ a second) and the decisions it can get.
Order is unchanged: answers can come back in any order, turns still run in arrival order.

### Batching

Per bot (its questions are its own), the node collects states and sends them as one `ctx.decide` `{ items }` call
(camelRun's `POST /v1/decisions`, up to 100 states):

- A batch goes when it has **100 states**, or **100 ms** after its first state, whichever comes first.
- When the bot has nothing in flight, a state goes at once: a quiet server's message gets no added wait. Batches form
  only under load, where they pay.
- **Per bot, at most 4 calls in flight** (400 states). A bot past it waits for room; its states wait in the batch and
  count against the event's deadline (below). Node-wide, at most what camelRun allows the account (below), shared
  round-robin so one big server can't starve the others.
- A call's cost goes on the bot's day as `ctx.decide`'s does today (`wallet.record`); a batch's cost is one record.

### Deadlines, failures and retries

- **Deadline**: an event waits for its answer at most **3 s from when it was asked**. Past that it runs with
  `screened.error.kind = "timeout"`: the turn never holds for camelRun beyond that.
- **camelRun down or failing** (5xx, network, `DECISIONS_UNAVAILABLE`): the batch's events get `kind "unavailable"`.
  After 5 failed calls in a row for the node, it stops asking for 30 s (a breaker): events then get `"unavailable"` at
  once instead of each waiting out the deadline, then one call tries again. Said in the logs (`screen_breaker_open`) and
  counted with `ctx.decide`'s failures (`AiCallStats`), so the watcher's `ai_calls_failing` sees it.
- **Busy** (camelRun's 429): the bot's in-flight cap halves for a minute, and the batch is tried once more within the
  deadline; then `"timeout"`.
- **Budget used up** (camelRun's end-user credit refuses the bot's day): `kind "budget"` for that bot without asking
  again until the next UTC day or a top-up (one refusal cached per bot), so a used-up bot costs no calls. The owner is
  told as today (the budget notice), once.
- **Refused** (camelRun's 400 on the questions, 413): `kind "refused"` with camelRun's words, in the bot's logs once a
  minute: the bot's code is wrong, as it is today for `ctx.decide`.
- **What the bot does with an error is its own choice.** The guidance (bot-authoring.md, the moderation template):
  fail open, let the message stand. Calling `ctx.decide` inline as a fallback brings back the turn hold exactly when
  camelRun is slow, so the guide says to skip it in big servers.
- **Retries**: the inbox retries an event whose owner it couldn't reach, or whose owner died. The retry is screened
  again (paid again): rare, and cheaper than keeping answers in Postgres. A retry of an event still waiting here joins
  it (`Dispatcher.runOnce`) and its pending answer, so no second call. A retry of one already run is skipped by its
  delivery as now; the screen is asked before that check (it needs the turn), so it is paid, and the answer unused.
- **Shed events are never screened**: the shed check comes first, so a flood costs no decisions.
- **A node draining or dying** with answers in flight: they are lost with it; the inbox's retry asks again elsewhere.

### Previews

A preview runs the handler at once (no queue), so it screens synchronously: one `ctx.decide` call for the message,
billed to camel-builder's preview budget as `ctx.decide` is in previews today. Its run's logs show the answers as
`ctx.decide`'s do (`camel: screened toxic 0.97, spam 0.02`; src/app/ai.ts `decisionLines`), so camel-builder tunes
thresholds from previews as now. `kind "budget"` and the rest show in the outcome the same way.

## Limits outside camel-bots

### camelRun's concurrency (a camelRun change)

camelRun runs **16 provider calls at once per account per node**: about **50 decisions a second**, shared by every
camel bot (they are all one account). Pre-screening lets the bots ask far faster than that, so it needs a **camelRun
change: a per-account concurrency override** (camel-bots' account at 64 or more, or as camelRun's provider limits
allow), and to know whether a batch of items counts as one provider call or one per item there. Until it lands,
pre-screening still overlaps decisions with the queue (better than now), but the shared ceiling is about 50 a second
for all bots together: one busy server could use most of it. This is camelRun's to build; camel-bots only sizes its
node-wide cap to match.

### Budget (the founder's decision)

At about **$0.00002 a message**, a bot's **$5 daily AI allowance** covers about **250,000 decisions a day: 2.9
messages a second sustained**. Pre-screening removes the turn limit (3.1 a second); it does not remove this one. A
moderation bot in a large, busy server will hit its day:

- 76k members chatting at, say, 5 messages a second through the day is 430,000 messages: about $8.60 a day.
- The bot then gets `kind "budget"` for the rest of the day: unmoderated until midnight UTC.

The options:

1. **Keep $5 a day.** Big-server moderation runs until the day is used, then fails open. Simple; owners are told.
2. **Raise the allowance for moderation in large servers**, as the launch budget policy raised heavy users' (a
   per-bot budget, `scripts/ops.ts budget`): our cost, about $3-10 a day per such server.
3. **Charge for it**: the owner buys credit (Discord Premium Apps, the credit system decided 2026-10-19) and the
   allowance grows with it.

The node can't choose this; it only reports `kind "budget"`. Until there is a decision, option 1 holds by default.

## What it would take to build

- The manifest's `screen` and `event.screened` (src/types.ts, src/runtime/bot-sdk.d.ts, bundle.ts validation).
- A `Screener` in src/app/ (per-bot batches, in-flight caps, the breaker, the budget cache), called by
  `Dispatcher.runHere` before the event queues, awaited after `beginEvent`.
- Previews (src/api/bots.ts) screening synchronously; preview logs.
- Docs (bot-authoring.md, guides.md "Deciding with ctx.decide"), builder guidance within the prompt caps, the
  moderation template's switch.
- Tests: answers overlap the queue (20 messages at 300 ms each finish in about 0.3-0.6 s, not 6 s); order kept; each
  failure kind; the deadline; the breaker; previews.
- Rollout behind a staged flag (`SCREEN_OWNERS`, docs/operations/staged-rollouts.md): team first. Unlike this PR's
  queue changes, a new manifest key runs only for bots that set it, so the flag gates who may set it.

## Not chosen

- **Running a bot's events in parallel.** Its database is one SQLite file with one log: parallel turns would need
  per-event isolation the platform doesn't have, and every bot's code assumes one event at a time.
- **Deciding in the gateway, before the inbox row.** It would cost decisions for events later shed, and the gateway
  node isn't the bot's owner (its budget and in-flight state live there).
