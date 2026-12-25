# Agents in bots

A bot can hold conversations with real camelRun agents: one persistent agent per (bot, key), usually a channel or a
thread, with its history in camelRun, the bot's own tools, camelRun's built-ins (web, code, files), and limits the
bot's owner pays for. A turn runs in camelRun, not in the bot's handler: `send` returns at once, the answer streams
into a Discord message if the bot asks for that, and the bot hears how the turn ended as a new event.

Sections marked **later** are designed but not built yet.

## The bot's side

### Declaring agents: `manifest.agents`

Agents are declared in the manifest, not configured at the call:

```ts
import type { Bot, Manifest, Tools } from "camel-bots";

export const manifest = {
  agents: {
    support: {
      instructions: "You are Acme's support agent. Look orders up with lookup_order before answering about one.",
      thinking: "low",                          // optional: off | minimal | low | medium | high
      builtins: ["web"],                        // optional: web (search + fetch), code (codemode), files (file tools), images
      tools: ["lookup_order"],                  // optional: which of the bot's tools; all of them by default
      limits: { maxSeconds: 300, maxUsd: 0.25, contextTokens: 30_000 }, // optional: per turn
    },
  },
} satisfies Manifest;
```

Why the manifest and not `ctx.agent(key, options)` options (the target's sketch):
- A release is when configuration changes. Each declared agent becomes one camelRun **definition** per bot, upserted
  and applied to the bot's live agents on release (and on rollback). Options given at each call would mean an upsert per
  call (camelRun counts a changed upsert as an agent create), configurations that differ between handlers for the
  same key, and nothing a release could re-apply.
- Release checks it: names, instruction length (32,000), known built-ins, tools that exist, and limits in range.
- Every bot's agents and `ctx.ai` use `BOT_MODEL`, defaulting to `azure/gpt-6.1-terra` when unset.
  A manifest's `model` is accepted for compatibility and ignored. We don't tell camel-builder which
  model it is. Each definition records the model it was made with (`bot_agent_definitions.model`): after `BOT_MODEL`
  changes, a bot's definitions are made again at its next send and applied to its live agents (`followModel`), so
  changing the model is a deploy, with no release of each bot. camelRun refusing the model fails a release, its
  message naming it only as "the model" (as are ctx.ai's and previews' errors). Refused at a send, the turn runs on the
  model it had, the definition records the refusal (`model_failed`, `model_failed_at`), and the bot's sends try again
  at most once a minute. Agents have no fallback model (`BOT_MODEL_FALLBACK` is `ctx.ai`'s only).
- The builder agent and the web app can read it, as they read commands and schedules.

Names are 1-32 lowercase letters, digits, `-` or `_`; at most 8 agents per bot.

### Using one: `ctx.agent(key, name?)`

```ts
export default {
  async message(event, ctx) {
    await ctx.agent(event.channel).send(event.message.content, { stream: true });
  },
  async command(event, ctx) {
    // a command's deferred "thinking…" is replaced by the streamed answer
    await ctx.agent(`user-${event.user.id}`, "support").send(String(event.options.question), { stream: true });
  },
  async agent(event, ctx) {
    // how a turn ended (optional): add a button, store something, or answer an error your own way
    if (event.phase === "error") ctx.log("turn failed", event.error);
  },
} satisfies Bot;
```

- `ctx.agent(key, name?)` is a handle; making it calls nothing. `key` is the bot's own id for the conversation (1-64
  characters); `name` picks a manifest agent, and may be left out when the manifest declares one. The camelRun agent
  is made on its first `send`.
- `agent.send(text, options?) → Promise<{ turn: string }>` starts a turn and returns once camelRun has accepted it
  (one request, well under a second; longer with images by link, which camelRun fetches before it accepts the turn).
  It never waits for the answer, so handlers stay inside their 2 s CPU and 30 s wall limits whatever the agent does.
  Options:
  - `stream`: `true` streams the answer into Discord as the event's reply (below); `{ channel }` streams it as a new
    message in one of the bot's channels; left out, nothing is posted and the bot answers from its `agent` handler.
  - `user`: who is speaking, `{ id, name }`; the event's user by default. The model sees it (several people share a
    channel's agent), and the bot's tools get it. In a DM it's always the person there: the option is ignored, so bot
    code can't claim someone else (its owner, whose DMs may carry what others' may not: docs/operations/camel-app-rules.md).
  - `maxUsd`, `maxSeconds`: lower this turn's limits below the manifest's (**later** for `maxSeconds`: camelRun takes
    run limits per agent only; see the gaps).
  - `data`: up to 8 string values of the bot's own, given back on the turn's `agent` event.
  - `audio`: up to 5 audio attachments of the event's message (a voice message's: `event.message.attachments`),
    transcribed by camelRun (`POST /v1/transcriptions`) before the turn starts, their transcripts ahead of `text`
    (which may then be ""). Each costs its seconds of audio against the bot's day, like `ctx.transcribe`; audio camelRun
    won't take (over 25 MB or 30 minutes, a format it can't read) fails the send in its words, with no turn started.
    `send` waits for the transcripts (a second or two for a voice note). The audio is transcribed on its own rather
    than attached to the camelRun message, so its cost is checked against and added to the bot's day like ctx.ai's.
  - `images`: up to 4 pictures the agent sees, as `ctx.ai` takes them: attachments (the event's, or a Discord
    message's; in a preview, the test channel's) or images made or bytes; PNG, JPEG, GIF or WebP, 5 MiB each, images
    made or bytes 4 MiB in all. They may come alone (`text` ""): camelRun takes files without text only when it
    transcribes audio among them, so the turn's text is then "(sent a picture)" or "(sent 2 pictures)" (a stopgap
    until it takes image-only prompts). They go with the camelRun message as its files (attachments by link, which
    camelRun fetches before it accepts the turn; bytes inline), which it keeps in the agent's workspace. They stay in
    the agent's history and are shown to the model again on later turns (camelRun shows a history's files up to 24 MiB
    and 100 files), so they cost tokens on those turns too, not only the first. camelRun refuses a link it can't fetch
    (400) and files over its size limits (413): the send fails in its words, with no turn started. An image it can't
    read is not refused: the model sees it named, with why.
  - Messages sent while the agent's turn runs queue behind it (camelRun's default), and count against the bot's turns.
- `agent.stop()`: end its running turn (and those queued behind it).
- `agent.reset()`: delete the camelRun agent: its history and files are gone, and the next `send` starts fresh.
- `agent.history(limit?)` **later**.

Errors `send` throws, as `Error` with a message the bot can show: today's AI budget is used; the bot has too many turns
running; the AI service's spending limit is reached; an unknown agent name; a blank text without audio or images, or
one too long (16,000 characters); images over their limits; a stream target the bot cannot post in.

### The `agent` event

How a turn ended reaches the bot's `agent` handler, on its owner node, once (below):

```ts
interface AgentEvent extends EventBase {   // guild, channel and user: where the turn was sent from, and who sent it
  kind: "agent";
  agent: { name: string; key: string };
  turn: string;                    // what send returned
  phase: "done" | "error";
  text: string;                    // the final answer ("" when none)
  stopped?: "time" | "budget";     // done early: the turn's time or spend limit (text is what it had)
  error?: { code: string; message: string };   // phase "error": what failed, in words for people
  messages: Snowflake[];           // the Discord messages a stream wrote
  data: Record<string, string>;    // send's data
}
```

`phase: "error"` codes: `budget` (today's budget, before the turn could do anything), `service` (the tenant's monthly
cap), `failed` (the model or the runtime failed), `stopped` (`agent.stop()`). A bot with no `agent` handler is fine:
streamed turns need none.

When the provider filters an answer, the event still has phase `"error"` and code `"failed"`.
Both `text` and `error.message` carry the same member-facing reply. A stream shows it once.
If the input or context suggests self-harm or immediate danger in English, Portuguese or Spanish,
the stream waits for the final answer before showing text. On filtered turns, those cues or a
provider self-harm flag trigger crisis resources in the member’s language (English by default).
A flag received only at completion cannot hold back earlier text.

Only how turns end comes to handlers, not their deltas or tool calls: each event is a fresh v8-exec process, and a
process per delta would cost more than the turn. Showing progress is the stream's job. **Later**, opt-in
`events: ["tool"]` on `send` for best-effort tool-call phases (one per call, not durable).

### Bot tools: `export const tools`

```ts
export const tools = {
  lookup_order: {
    description: "Find an order by its number: status, items, and when it ships",
    input: { type: "object", properties: { order: { type: "string", description: "The order number, like A-1234" } }, required: ["order"] },
    timeoutMs: 20_000,   // optional: 30 s by default, 120 s at most
    working: "📦 looking up the order",   // optional: the stream's line while it runs
    async run(args: { order: string }, ctx, call) {
      const [row] = await ctx.sql.query("select status, items, ships_at from orders where id = ?", args.order);
      return row ?? { error: `No order ${args.order}` };
    },
  },
} satisfies Tools;
```

- `input` is a JSON Schema for an object (8 KB at most, and 48 KB for all of a bot's tools); camelRun checks the model's arguments against it. Names are
  1-64 lowercase letters, digits and `_`; at most 32 tools; descriptions 1-1,000 characters.
- `run(args, ctx, call)` runs as a **tool event** in a fresh v8-exec process on the bot's owner node, as every event
  does: the same `ctx` (sql, kv, fetch, ai, discord.send to the bot's channels), CPU 5 s by default (`cpuMs`, 10 s at
  most), wall time its `timeoutMs`. `call` is `{ id, agent: { name, key }, turn, user, channel, guild }`: `id` is the
  same for every attempt of one call (key side effects by it), and the rest is the turn's (`turn` null when none runs). `ctx.reply` throws (a tool call
  answers the model, not Discord).
- `working` (one line, 80 characters at most) is what a streamed answer shows while the tool runs, written in the
  bot's language; without it, `🛠 lookup_order`. The turn keeps its tools' lines from when it started.
- What it returns (JSON, 64 KB at most) is the result the model reads; what it throws, the model reads as the call's
  error. Its logs go to the bot's logs.
- A tool event holds the bot's database like any event, so a slow tool delays the bot's other events: keep tools
  quick, and the default 30 s.
- Bundling reads the `tools` export as it reads the manifest (in the sandbox; descriptions and schemas, never the
  functions) and keeps the list with the version.

### Built-ins

| `builtins` | camelRun | |
| --- | --- | --- |
| `web` | `web_search`, `web_fetch` | camelRun fetches the pages: the bot's outbound policy (`ctx.fetch`) does not apply to them |
| `code` | `codemode` (code mode) | the model's code can call the agent's other tools |
| `files` | file tools over the agent's own `/workspace` | per agent, deleted with it; nothing shared between channels |
| `images` | `generate_image` | an image the model presents (`present_file`) is attached to the turn's streamed answer when it ends (10 at most, 10 MiB each; PNG, JPEG, WebP, GIF), or is the answer alone; its cost (`usage.imageCostUsd`) counts with the turn's. A turn that does not stream shows no images |

None by default: an agent with no built-ins and no tools is a plain conversation (codeMode off), the cheapest kind.
A per-bot shared volume (and `ctx.files` for the bot's own code) is **later**: per-agent files keep one channel's files
out of another's agent.

## Turns: the sequence

A turn with a bot tool call, a web search and the answer streamed into a slash command's response:

```
Discord        edge/owner node                 Postgres              camelRun                    bot sandbox
  │ /acme ask ─►│ defer ("thinking…") ◄─ ack                                                       
  │             │ command event ───────────────────────────────────────────────────────────────►  command handler
  │             │                                                                                  agent.send(q, {stream:true})
  │             │ ◄── ctx bridge: agent_send ─────────────────────────────────────────────────────
  │             │ checks: budget left, turns running < cap, agent declared
  │             │ agent row? no → upsert agent (definition cb-<bot>-support, subject owner,
  │             │                    context {bot, agent, key}) ──────────────────────► made
  │             │ insert turn (running, lease: this node, the interaction token) ──► 
  │             │ POST /v1/agents/:id/prompt {text, requestId: turn, from, spendLimit} ► 202
  │             │ ───────────────────────────────────────────────────────────────────────────────► { turn }
  │             │ handler ends; finalize leaves "thinking…" alone (the stream owns it)
  │             │ watch: GET /v1/agents/:id/events?poll=1&wait=25 (cursor) ◄─── deltas
  │◄─ edit @original (≤ 1 edit / 1.2 s)                                    model calls web_search
  │◄─ edit "…🔎 searching the web"                                          model calls bot__lookup_order
  │             │ ◄──────────────── POST /agents/mcp/<bot> tools/call (identity token) ─────────
  │             │ verify token (tenant, audience, ctx.bot = <bot>, owner still owns it)
  │             │ tool event on the owner (forwarded if elsewhere) ─────────────────────────────► tools.lookup_order.run
  │             │ ──────────────────────────────── result ──────────────────────────────────────►
  │◄─ edits as text streams; past 2,000 characters, a follow-up message
  │             │ response frame → GET …/requests/:turn (the truth: reply, usage, stopped)
  │◄─ final edit (whole text, split at line breaks, code fences closed and reopened)
  │             │ turn: ended, outcome, spend added to bot_ai_spend (one transaction) ──►
  │             │ agent event (delivery id = turn) to the owner ─────────────────────────────────► agent handler
  │             │ turn: delivered ──►
```

### Starting

`send` runs on the owner node inside the handler (the host's `agent_send` tool). It:
1. checks the text and options, that the agent name is in the released manifest, the bot's daily budget has money
   left, and fewer than `TURN_LIMITS.perBot` (16) of its turns are running or queued;
2. finds or makes the camelRun agent (`bot_agents`: bot, name, key → agent id, last used): the key in camelRun is
   `cb-<bot>-<name>-<sha256(key) in 20 hex>` (camelRun keys are 80 characters of `[A-Za-z0-9_-]`; the bot's key is
   any text). Made from the bot's definition for that name, with `subject` the bot's owner and `context`
   `{ bot, agent: name, key }`, out of the model's reach;
3. records the turn (`bot_agent_turns`: running, leased to this node), then prompts with `requestId` = the turn id
   (so a retry never starts a second run), `from` = the user, `spendLimit` = the least of the turn's `maxUsd`
   and what is left of the bot's day, and `files` = the send's images;
4. returns `{ turn }`. A refusal (402: the tenant's cap; 429: camelRun's busy-agent limit; 400, 413 or 415 with
   images: camelRun's words for them) deletes the turn row and throws the bot an error that says which.

### Watching and streaming

Every node runs a **turn watcher**. A node watches the turns leased to it: it long-polls the agent's events
(`GET /v1/agents/:id/events?poll=1&wait=25`, with its cursor; no stream held open, a draining node simply stops),
folds the turn's `text_delta`s, and renews the lease (60 s) every 20 s. Each tick it also claims (`for update skip
locked`) turns whose lease ran out: their node died or drained. A watcher that took over mid-turn starts from
camelRun's snapshot of the running turn, so the stream continues from where camelRun is, not from the dead node's
last edit.

The **outcome** comes from the request record (`GET …/requests/:turn?wait=25`), never from the deltas: the event stream
is for display. The watcher asks for it when it sees the turn's `response` frame, and every 2 minutes regardless.

**Streaming into Discord** (`stream` set), done by the host, not the bot:
- The first text posts the message: the interaction's `@original` (replacing "thinking…"), a reply to the message
  event, or a new message in the `{ channel }`. Before any text, a message event shows Discord's typing indicator.
- Edits at most every 1.2 s per message (Discord's per-channel edit limit is about 5 per 5 s), through the REST
  client's buckets; a 429 waits, and the next edit carries all text since.
- Past 1,900 characters the message is finished at the last line break (else space) and the rest goes on in a
  follow-up message (`message_reference` to the first; a follow-up through the interaction webhook for commands). A
  split inside a code block closes the fence and reopens it in the next message. At most 10 messages a turn (about
  19,000 characters); the rest is cut, with a note to say so.
- While a built-in or bot tool runs, a last line says so (`-# 🔎 searching the web`, `-# 🛠 lookup_order`, or a bot
  tool's own `working` line), dropped when text resumes.
- The final edit writes the outcome's whole text (so dropped deltas never show). A turn that stopped early adds a
  subtext line (`-# stopped: this answer reached its time limit`); a failed turn with no text shows one short line
  (`The bot's AI budget for today is used; it resets at midnight UTC.`). Allowed mentions are none: the model can
  never ping anyone.
- **Interactions:** Discord's token for a command lasts 15 minutes. The turn row keeps it (never logged, cleared when
  the turn ends); past 14 minutes the stream stops using it and goes on as channel messages in the command's channel.
  The handler's finalize leaves `@original` alone when a stream owns it, so "thinking…" is not deleted under it.
- Messages a stream posts are the bot's (the sent-message ledger), so a reply to one routes to the bot and `edit`
  works on them.

### Ending and delivery, exactly once

When the outcome is in, one transaction (fenced by the lease) marks the turn `ended`, stores the outcome, and adds its
cost (`usage.costUsd + subagentCostUsd`) to `bot_ai_spend`. Then the `agent` event is dispatched to the bot's owner
node as any event is, with a **delivery id** (the turn's id). On the owner the dispatcher checks the id against a
table in the bot's own SQLite (`_camel_deliveries`), runs the handler, and writes the id in the same commit as the
handler's writes, after rolling back any transaction the handler left open (or alone, when the handler failed or its
writes could not be saved). Then the turn is marked `delivered`.

Postgres makes delivery at least once (a turn `ended` but not `delivered` whose lease ran out is claimed and sent
again, through deploys and dead nodes); the bot's database makes the handler's commit happen once. As everywhere,
Discord actions are not transactional: a handler that replied and then lost its node before committing may reply again.

A bot without an `agent` handler still gets the event (a sandbox that finds no handler: it shows in the bot's
activity as the turn's end). Turns are kept 7 days after delivery.

## Tools over MCP

camel-bots serves each bot's tools at **`<PUBLIC_URL>/agents/mcp/<bot>`**, named in each of the bot's definitions
(`auth: { type: "runtime" }`, `allowTools` = the agent's `tools`, `exposure: "direct"` unless `code` is on,
`timeoutMs` = its longest tool's plus 10 s). One URL per bot, rather than one keyed only by the token's context,
because camelRun lists a server's tools when a definition is saved, with a token that has no agent context: the path
says whose tools to list.

Each request: the identity token is verified (`verifyRuntimeToken`: the runtime's keys, issuer, **tenant** camel-bots,
audience = the bot's stable name in this environment, `urn:camelrun:<tenant>:cb-<bot>[-<env>]` (`toolsAudience`), which
definitions name so tokens survive a move of the app, or this URL, which agents on older revisions still name); then for `tools/call`, the token's `context.bot` must equal the path's bot, the token's
`subject` must still own the bot, the bot must not be paused, and the tool must be in its released version and in
the calling agent's `tools`. Nothing in the arguments says which bot. The call becomes a tool event dispatched to the
owner (forwarded like any event), with `call.id` = the MCP call's idempotency key. `tools/list` answers from the
released version. JSON-RPC is answered statelessly with the SDK's `answerMcp`.

## Limits and billing

| Limit | Value | When it hits |
| --- | --- | --- |
| A turn's time | the agent's `limits.maxSeconds`: 600 s by default, 1,800 s at most (a camelRun run limit) | the turn ends after its current step: `phase: "done"`, `stopped: "time"`, the text so far |
| A turn's spend | `limits.maxUsd` (or `send`'s `maxUsd`, lower only): by default a quarter of the daily budget, at least $1 (the owner's credits pay past the free day) | `stopped: "budget"` |
| A model request's context | `limits.contextTokens`: an integer from 20,000 to 1,000,000; camel's default when left out | older context is summarized to keep each model request within the limit |
| A bot's AI | Its owner's free AI (`src/shared/free-tier.ts`: 100 credits a month shared with camel-builder under the monthly free tier, else 45 a day shared by their bots), or its owner's own (`users.ai_daily_usd`, `scripts/ops.ts budget`), then their credits, shared by `ctx.ai` and agents: camelRun's end-user credits keep it (the owner's bucket `bot:<id>`, src/app/credits.ts), and `bot_ai_spend` is only the dashboard's record | before a turn: `send` throws; mid-turn: `stopped: "budget"`; camelRun holds credit before each model call, so turns at once stop at the line |
| A bot's decisions | `DECIDE_DAILY_USD` ($0.25) in `decide:<id>`; no owner override or paid spend | `ctx.decide` uses this first, then the bot's normal AI wallet; previews and heal replays keep their payer |
| Turns per bot | 4 running or queued, across its agents | `send` throws `This bot has 4 agent turns running; try again when one ends` |
| The tenant's month | camelRun's monthly cap ($10,000 for `camel-bots`) | `send` throws, or the turn ends with `phase: "error"`, code `service`: `AI is unavailable right now: the AI service's spending limit has been reached` |
| Agents per bot | 1,000 keys; idle ones are deleted (Lifecycle) | `send` with a new key throws |
| Tool events | `timeoutMs` up to 120 s, `cpuMs` up to 10 s | the model reads the call's error (time or CPU limit) |
| Text | 16,000 characters a send | `send` throws |

camelRun's own: its busy-agent limit (Tier 4: 1,000 at once) and runs a minute (600) answer 429; `send` throws
`The AI service is busy; try again in a moment`.

Budget events retain `error.code: "budget"`. `error.limit` is `"day"` for the bot's daily credit (the builder's in a
preview), or `"turn"` for the turn's own `maxUsd`. A partial answer with `stopped: "budget"` uses `stoppedBy` for the
same distinction. A credit refusal thrown by `send` has `error.limit: "day"`. Older platforms may omit these fields.

## In the test channel

A preview's `agent.send` (the web app's test channel, or camel-builder's `preview`) starts a real turn, apart from the
live bot's in everything:

- **Its own agents**: one per (bot, test data generation, code, name, key) in `preview_agents`, with the previewed
  code's configuration as their own (no definition: a tenant's definitions are few, issue #311), set again on every
  send (`upsertAgent`) so they follow the code. Their context says `preview` (the generation) and `code`; the live
  bot's agents never get a preview's messages, nor the other way round.
- **Its tools** run on the test data with the code that started the turn (the saved code, or the draft as it is now),
  each as a run of the test channel ("The support agent used the tool lookup_order"). A call is refused unless its
  agent's subject owns the bot, the tool is one its code gave it, and the test data wasn't reset since.
- **Its answer** streams into a run of its own in the test channel (`request.kind: "agent"`), shown as it grows: the
  stream (src/app/stream.ts) writes through `PreviewRest`, which turns each Discord call into the run's messages. A
  command's turn takes over its response, as live. Nothing reaches Discord.
- **Its end** is delivered to the previewed code's `agent` handler on the test data (`Bots.previewAgentEvent`): what it
  does finishes the run, after what streamed. A turn whose test data was reset since is not delivered.
- **Its cost** comes out of the owner's camel-builder budget (`builder_preview_spend`), never the bot's: a quarter of
  that day's budget by default, capped by what is left; the run says what it cost.
- **Limits**: 2 preview turns per bot at once, 50 preview agents per bot. A reset of the test data deletes its
  generation's agents; unused ones go after a week.

## Lifecycle

- **Release** (and rollback): for each of the version's agents, `upsertDefinition("cb-<bot>-<name>", …)`; a new revision
  is applied to the bot's live agents of that name (`apply: "all"`: between their turns, history kept). An agent name
  the version no longer declares loses its definition and agents (with their histories) once the release is applied:
  camelRun limits a tenant's definitions (200 until qaml-ai/run#187, 5,000 for ours since; issue #311). At that limit a release with a new agent is refused
  with `agent_limit` (503), said to the owner and camel-builder as ours, and the watcher's `agent_definitions` opens;
  `scripts/ops.ts definitions --apply` deletes what nothing uses. Definition
  keys carry the environment for non-production public URLs, as the builder's do, so environments sharing a tenant
  never touch each other's.
- **Idle agents:** an agent unused for 30 days (`AGENT_IDLE_DAYS`) is deleted with its history and files, by a sweep on
  the node holding a lease; the next `send` to its key starts a new conversation. Documented for bot authors.
  (camelRun's `ttlSeconds` counts from creation, so it cannot do this: see the gaps.)
- **Deleting a bot** deletes its agents, definitions and turns (before its row; retried by deleting again).
- **Pausing a bot** refuses its tool calls (the model reads that the bot is paused) and its sends; running turns end
  on their own.

## Security

- Owner-scoped: every agent's `subject` is the bot's owner and its `context` names the bot; agents are found only
  through the bot's own rows; a bot names keys, never camelRun ids or tokens.
- Tool calls are authorized from the verified identity, never from arguments, and only within the camel-bots tenant.
  A bot's tools are reachable only from its own agents (context and path must agree).
- Interaction tokens stay host-side (in the turn row while it runs); bots never see them. No tokens, keys or prompts
  in logs: turn logs carry ids, codes and costs.
- Streamed text goes out with `allowed_mentions: { parse: [] }` and the host's message validation.
- The outbound policy for `ctx.fetch` is unchanged; the `web` built-in fetches through camelRun's own policy (no private
  ranges), which the docs say.

## Third-party MCP servers (design only, **later**)

The owner, not the code, connects them: on the bot's page, a connection (name, URL, headers or OAuth) is stored sealed
in camelRun (a definition's MCP server headers), never in camel-bots or the bot's code. A manifest agent names
connections by name (`mcp: ["github"]`) and release adds each, with the `allowTools` the owner picked, to that agent's
definition. Tools that change things default to camelRun's approval (`needsApproval`), which needs a "human input"
flow in Discord (buttons on the streamed message): until that exists, connections are read-only (`allowTools` limited
to tools marked read-only). Anyone who can talk to the bot uses the owner's credentials: the connection page says so.

## Builder and docs

- `docs/builder.md` and `bot-sdk.d.ts`: `manifest.agents`, `ctx.agent`, `AgentEvent`, `tools`.
- The builder's `preview` takes `kind: "tool"` (run a draft tool with `tool` and `args`). A preview never starts a
  turn: `send` returns `{ turn: "preview" }` and logs a warning. **Later**, a preview agent per bot running the draft's
  definition and tools.
- `examples/support-agent`: a support bot with an orders table, a `lookup_order` tool, web search, and streaming in
  its channel and in `/support ask`.

## Data

Migration `014_agents.sql` (in full there; in short):

```sql
create table bot_agents (
  bot text not null, name text not null, key text not null,
  agent_id text not null, created_at timestamptz not null default now(), last_used_at timestamptz not null default now(),
  primary key (bot, name, key)
);
create table bot_agent_definitions (
  bot text not null, name text not null, definition_id text not null, revision integer not null,
  primary key (bot, name)
);
create table bot_agent_turns (
  id text primary key, bot text not null, name text not null, key text not null, agent_id text not null,
  state text not null check (state in ('running', 'ended', 'delivered')),
  guild text, channel text, user_id text, user_name text, data jsonb not null default '{}',
  stream jsonb,                 -- target, messages written, characters each
  interaction_token text,       -- while it runs, for 15 minutes at most
  outcome jsonb, cost_usd numeric,
  lease_node text, lease_until timestamptz,
  created_at timestamptz not null default now(), ended_at timestamptz, delivered_at timestamptz
);
create index bot_agent_turns_live on bot_agent_turns (state, lease_until) where state <> 'delivered';
create index bot_agent_turns_bot on bot_agent_turns (bot, state);
```

## camelRun gaps

What would make this simpler or tighter; none blocks the first round. All nine shipped in camelRun 0.6.0 and
`@camelai/run` 0.17.0 (2026-10-09); camel-bots uses the typed `runLimits` (9) so far, and the rest are for later.

1. **Idle expiry**: `ttlSeconds` counts from creation. An `idleTtlSeconds` (expire after N seconds without a run)
   would replace camel-bots' idle sweep.
2. **Per-prompt run limits**: `runLimits` (`maxSeconds`, `maxResponses`) on `POST /v1/agents/:id/prompt`, as
   `spendLimit` already is, so a send can lower a turn's time without reconfiguring the agent.
3. **Tool lists after a release**: MCP tool lists are cached 5 minutes per agent connection
   (`src/mcp.ts` `TOOLS_TTL_MS`) and an applied definition does not drop them, so a release's new or changed bot
   tools reach running agents up to 5 minutes late. Drop an agent's cached lists when its definition is applied or it
   is reconfigured (or honour `notifications/tools/list_changed`).
4. **Which limit stopped a run**: `code: "spend_limit"` does not say whether the run's own `spendLimit`, the agent's,
   or the tenant's monthly cap stopped it (camel-bots guesses from the cost, as `ctx.ai` does). A `limit: "run" |
   "agent" | "tenant"` on the outcome.
5. **The request in identity tokens**: tokens carry no request id, so a served tool ties a call to its turn through
   "the agent's one running turn". A `req` claim (the run's request id) and the tool call id would make it exact.
6. **A fire-and-forget prompt in the SDK**: `client.prompt` waits for the outcome; camel-bots posts
   `/v1/agents/:id/prompt` itself to get the 202. An `agent.submit(text, options) → RequestRecord`.
7. **Per-request event filter**: `GET /v1/agents/:id/events?request=<id>` (only that request's frames), to cut what a
   watcher of a busy agent reads.
8. **`ToolServer.listTools(context)`**: `serveTools` lists one static set; passing the verified identity (or request)
   to `listTools` would let one endpoint serve per-agent lists (camel-bots works around it with a URL per bot).
9. **`runLimits` in the SDK's `DefinitionInput`**: the API takes a definition's `runLimits`, the TypeScript type does
   not (camel-bots casts).
