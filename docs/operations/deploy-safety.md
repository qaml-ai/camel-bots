# Deploy safety: where a deploy can drop or repeat work

This is the October 2026 ECS audit. For production Worker releases and rollback, see the [operations runbook](README.md#deploys).

For operators and contributors. This lists every path where a deploy, a node replacement or a gateway restart can lose
a Discord event or a bot's work, or apply it twice, and what guards each one. The audit was written on 2026-10-09 from
the code at 86eaeba, `infra/terraform` (since removed) and CloudWatch (`/ecs/camel-bots`) for that day's 20 deploys.

## How a deploy runs

Two ECS services, `camel-bots` (1 task at the audit, 2 or more since 2026-10-17; `DISCORD_SHARDS=none`) and
`camel-bots-gateway` (1 task at the audit, every shard of the shared app, plus every bring-your-own app's gateway;
since 2026-10-17, 2 tasks splitting them by lease: [gateway-leases.md](gateway-leases.md)), are both rolled start-before-stop (`minimum_healthy_percent`
100, `maximum_percent` 200). The new task starts and passes two health checks. Then ECS deregisters the old one from the
target group, waits `deregistration_delay` (15 s at the audit; 45 s since 2026-10-18, for the long polls under way) while the ALB stops sending it requests, and sends SIGTERM. The node
drains (`BotsNode.drain`, src/app/node.ts) and exits. SIGKILL follows `stopTimeout` (120 s, Fargate's maximum) after
SIGTERM. In the logs, an old and a new gateway task overlap for about 90 s on every deploy (for example `listening` at
21:25:57Z, then old `draining` at 21:27:36Z).

The drain, in order: stop taking work (`/healthz` and `/internal/events` answer 503, schedulers stop, and the apps'
gateways close), hand the gateway sessions off and release their leases, wait for gateway dispatches, release
agent-turn and builder-DM leases, wait for running events, close the server, snapshot and release every bot, and leave
the cluster.

The post-deploy gate waits for every predecessor task's essential container to exit before checking gateway messages
since the rollout began. It requires zero dropped, pending and late messages; pending work is polled until it finishes
or the gate times out. ECS deployment metadata alone does not prove the old containers have exited.

## Findings

Severity is about what a person on Discord sees: **high** means it can happen on an ordinary deploy, **medium** means a
crash, a SIGKILL or an unlucky moment, and **low** means a narrow window or nothing they would notice.

| # | Path | Before (86eaeba) | Severity |
|---|---|---|---|
| 1 | Event forwarded to a draining owner | The owner answers `/internal/events` with 503 until it releases its bots at the end of its drain. The sending node logs `event_not_run`, tells an interaction "Something went wrong running this command." and **drops** the event. On every deploy, events that the new tasks receive for bots the old tasks still hold are lost for the length of the drain: seconds, or up to 120 s behind a long handler. | high |
| 2 | Gateway messages are claimed, then run | `discord_gateway_events` takes the claim *before* the bot runs, so delivery is at most once. If the run doesn't finish (a crash, SIGKILL after 120 s, OOM, a forwarding failure, or an owner that died but whose 30 s heartbeat hasn't expired), nothing retries it, and Discord's replay of it after a RESUME is skipped as already claimed. | high (crash), medium (deploy: a drain over 120 s) |
| 3 | Repeating schedules | `claimDue` moves `next_at` forward in its transaction, then dispatches. At most once per time: a forwarding failure (finding 1) or a crash loses that run. | medium |
| 4 | One-time alarms | Retried on a 30 s lease, up to 10 claims, when the event never reaches its owner. Safe across finding 1. But `take` deletes the row *before* the handler runs, so an owner that dies mid-handler loses the alarm. | low |
| 5 | Interactions | The deferral ("thinking…") is the 3 s ack and goes out before the bot runs. Nothing records the event durably: a node that dies after the ack leaves "thinking…" until Discord gives up after 15 min. A forwarding failure (finding 1) answers "Something went wrong" right away, not on a retry, although the interaction token stays valid for 15 min. | medium |
| 6 | Bring-your-own apps' gateways | The drain `stop()`s them, a 1000 close that ends the session, and saves no session. In a rolling deploy, the new gateway task connects them before the old one stops, so nothing is missed. But a replacement without an overlap (a crash, a stop-first restart, a scale to 0 and back) IDENTIFIES fresh, and **everything sent in the gap is lost**. Their dispatches aren't in the drain's `handling` set either. | medium |
| 7 | Shared app's gateway | Sound. While old and new tasks overlap, both sessions receive every event, and the claim runs it once. The drain closes with 4000 and saves `session_id`/`seq`/`resume_url`, and a gateway task that starts with no live predecessor RESUMEs a session saved in the last 2 min (seen in the logs: `gateway_resuming`, then `gateway_resumed`, on quick redeploys). The one gap is finding 2: a replayed event that was claimed but never run is skipped. | ok (with 2) |
| 8 | Duplicate side effects | No events are retried today, so nothing is applied twice, except agent turns, whose deliveries are deduplicated by an id in the bot's own database (`_camel_deliveries`). **Adding retries (fixes for 1-5) needs the same dedup for every event**, and Discord sends need idempotency, or a retried handler posts twice. | (constraint) |
| 9 | SQLite-per-bot commits | Sound. A commit appends one record to `bot_log` under the owner's epoch (`FOR SHARE` on the ownership row) before committing locally. A fenced or released owner can't append (`LostClaim`), and a new owner rebuilds from snapshot plus log. A cut-off handler's writes roll back, and committed ones are never lost or applied twice. The drain releases bots only after their events finish, with a snapshot first. | ok |
| 10 | Agent turns and builder-DM turns | Sound. Rows are leased and renewed. The drain releases the leases (`lease_until = now()`), so another node takes the turn over at once, and a lapsed lease is taken over within 30 s. Ended turns are delivered at least once and recorded once in the bot. | ok |
| 11 | Bot ownership (`bot_owners`) | Sound. The drain snapshots and releases each bot (owner set to null), then deletes its `nodes` row. A crashed node's bots are free 30 s later. | ok |
| 12 | `stopTimeout` | 120 s is Fargate's maximum, and a handler may run for 120 s (`EVENT_LIMITS.max.wallMs`). A drain that starts behind one can be killed mid-handler. A drain can't be made long enough, so a killed handler has to be retried somewhere else (fixes 1-2). | (constraint) |
| 13 | Observability | A drain doesn't log when it ends or how long it took, and ECS doesn't keep stopped tasks' exit codes for long. Whether recent drains were SIGKILLed can't be told. | low |

No `event_not_run`, `event_dropped`, `schedule_dispatch_failed` or `alarm_dropped` lines appeared in the week before
2026-10-09. Traffic is light, so findings 1-6 haven't been seen happening yet, not ruled out.

## The design

**At least once from a durable inbox, once into the bot.** Every event that comes from outside goes through an inbox:
gateway messages (the shared app and bring-your-own apps), interactions and repeating schedules. Its row is written
before the bot runs:

- `event_inbox` (Postgres) holds the event's key (`MESSAGE_CREATE:<message id>`, `interaction:<id>`,
  `schedule:<bot>:<name>:<due>`), its events, and the node and session that are running it. Inserting the key is also
  the dedup claim that `discord_gateway_events` used to be (overlapping sessions, RESUME replays).
- The node that receives the event inserts the row and dispatches it at once. When the run ends, the row is marked
  done. When the owner couldn't be reached (draining, gone, a forwarding error), the row is let go with a backoff.
- Every node sweeps the inbox every second. It takes rows that were let go and are due, and rows whose node's heartbeat
  (`nodes`) has expired, the node having crashed or been killed mid-run. It runs them again, and gives up after 20
  attempts or 14 min, inside the interaction token's 15 min. Giving up on an interaction tells the person it failed.
- Each event carries `delivery` (its inbox key). The owner records it in the bot's own SQLite (`_camel_deliveries`), in
  the commit with the handler's writes, as agent deliveries already were, and skips an event it has seen. Events of
  one bot run one at a time, so the check and the commit can't interleave with a retry. A retried event that had
  committed is a no-op, and one that hadn't runs once, from the start. A retry that reaches the owner while the first
  run is still waiting its bot's turn (its forward timed out behind a burst of the bot's events) joins that run instead
  of queueing again, and an interaction that waited past the 14 min is skipped there, since the person was told it
  failed. A long wait for a bot's turn logs `event_turn_wait` (bot, waitMs, events ahead), once a minute per bot.
  While 10 or more of its events wait, a turn logs `event_turn_backlogged`, once a minute per bot, saying where the
  turn's time went: `turnMs`, `handlerMs`, `cpuMs`, `discordCalls`, `discordMs` (`discordSentMs` of it was Discord
  answering, the rest waits), `slowestRoute`, `slowestMs`, `limiterMs` (the bot's own create and moderation rates) and
  `aiFetchMs`. No message content or user ids.
  An event's 30 s (a tool's `timeoutMs`) count from its turn, and stop while it waits on `ctx.ai`, `transcribe`,
  `decide`, `images.generate` or a Discord call, up to 120 s in all (`EventClock`, src/runtime/event-clock.ts). A background event of a
  bot with 10 or more waiting keeps to its 30 s. A draining node's events keep to it too:
  Fargate stops the node 120 s into its drain.
- Discord sends from a retried handler: `ctx.reply` to a message and `ctx.discord.send` carry a `nonce` derived from
  the delivery and the action's index, with `enforce_nonce`, so Discord returns the first message rather than posting
  it again. Edits and reactions are idempotent already. An interaction's reply edits `@original` (idempotent);
  follow-ups past the first are not deduplicated. `ctx.fetch`, `ctx.ai` and agent sends made before a crash can
  happen again: the price of at-least-once for side effects outside our control.

**The drain stays as it is**, since its order was already right, with three changes:

- `/internal/events` keeps answering 503 while draining. The sender now lets the row go, and the retry lands once the
  draining node has released the bot, which the new owner then takes.
- Since 2026-10-18 the forward itself waits (Dispatcher `onOwner`, FORWARD_WAIT_MS = 30 s): an owner that answers 503
  or doesn't answer at all (refused, reset) is asked about again after 100 ms, doubling to 2 s, until the bot has a new
  owner (or none: this node takes it). The 18:09 deploy that day had 18 message events fail `forwarding to … failed:
  fetch failed` and wait out the inbox's backoff; now they run when the bot is let go, in one attempt (logged once as
  `forward_waiting`). A draining node doesn't wait (it would take the bot as it closes), and a timeout isn't retried
  here (the event may have run). Past 30 s, the inbox's retry is the fallback as before. A preview's read
  (`/internal/preview-query`) has no inbox behind it: where it was asked, a failed forward (the owner away past the
  wait, or a 500 from a node on the way as ownership moved) is tried once more after 500 ms (`forward_retry`).
- The bring-your-own apps' gateways are handed off like the shared app's: closed with 4000, their sessions saved under
  `app:<id>:<token generation>`, and resumed by the next node that connects the app with that token within 2 min.
- The drain logs `drained` with its duration.

## Status

| Fix | For | Commit |
|---|---|---|
| Durable inbox (`src/app/inbox.ts`), delivery dedup in the bot, retry to the next owner, interactions finalized only on giving up; tests in `tests/app-deploy-safety.test.ts` | 1, 2, 3, 5, 8 | b45e322 |
| Discord `nonce` for message sends | 8 | 5473fcf |
| Bring-your-own gateway handoff on drain | 6 | dd21573 |
| `drained` log line (with `ms`) | 13 | b45e322 |
| Alarms through the inbox, taken under their claim and deleted after the run | 4 | bcfbc59 |

For the deploy that brought the inbox in, gateway messages were also claimed in `discord_gateway_events`, so nodes from
before it, which only claim, couldn't run a message a second time. Since then only camel-builder's DMs are claimed
there.

**Alarms (finding 4).** They run through the inbox too, keyed `alarm:<claim>`. The owner marks the row taken under
its claim (`take`) rather than deleting it, and deletes it only after the handler has run (`done`). A taken alarm is
claimed no more, so an owner that dies mid-handler leaves it for the inbox to run again under the same claim, once into
the bot. The caveat: cancelling or replacing an alarm after its handler has started doesn't stop that run (a
replacement is kept, as its claim differs). An alarm taken and never done, because its retries were given up on, is
dropped an hour after it was taken.

An alarm whose handler failed on the platform's side is kept (`Schedules.retry`, logged `alarm_retry`): the sandbox or
host failed (reason `host`), or Postgres refused a host call's statement for a reason of ours
(`EventOutcome.platform`; not SQLSTATE classes 22 and 23, which a bot's value can cause). It fires again after 2, 4, 8
and 16 minutes, 5 runs in all, then is dropped (`alarm_dropped`, `failed: true`). The 5 are counted in `attempts`,
which counts claims: a claim whose 30 s lease lapsed untaken uses one and doubles the next wait. A failure in the bot's
own code deletes it, as before. On 2026-11-09 a deploy changed `bot_schedules`' key while old nodes still ran
`on conflict (bot, name)`: every `ctx.schedule.at` failed for three minutes, the failed alarms were deleted, and the
chains that set their next alarm in their handler ended (56 events on 21 bots). A key or constraint an upsert names
changes in two deploys: the new one beside the old, then the old one gone once no node names it.

`stopTimeout` stays at 120 s (the maximum).

**More than one gateway task** (`DISCORD_SHARDS=leased`, [gateway-leases.md](gateway-leases.md)). Each gateway task runs
a share of the connections under leases. A drain leaves the members, hands each connection off resumably, then releases
its leases, and the other tasks resume them within about 2 s: late, never lost. It doesn't wait for the messages it is
still handling before releasing (they finish on the draining task), so a slow bot can't hold its connections closed.
A crashed task's connections are taken over once its heartbeat expires (30 s) and identify afresh, so only that gap is
lost (finding 6, for its share only).
