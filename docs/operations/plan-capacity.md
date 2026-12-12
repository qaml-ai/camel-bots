# Plan capacity caps (bot databases)

Each bot's database has daily and per-action limits set by its owner's plan
([`TIER_LIMITS`](../../src/shared/tiers.ts)). The labels people see are Standard, High and Scale capacity.

| Cap | Free (Standard) | camelBot Plus (High) | camelBot Pro (Scale) | Resets |
|---|---|---|---|---|
| Changes saved a day (`daily_write`) | 10,000 | 50,000 | 250,000 | Midnight UTC |
| Records read a day (`daily_read`) | 5,000,000 | 25,000,000 | 100,000,000 | Midnight UTC |
| Records read in one action (`event_read`) | 100,000 | 500,000 | 1,000,000 | Every action |
| Storage (`storage_bytes`, observed only: see below) | 25 MiB | 100 MiB | 400 MiB | When data is deleted |

The `WORKERD_DAILY_MAX_*` and `WORKERD_EVENT_MAX_ROWS_READ` vars in [`workerd/wrangler.jsonc`](../../workerd/wrangler.jsonc)
only apply to calls that carry no plan caps, such as the team's own `/sql` calls, and they never block. Every bot event
carries its owner's plan caps. The rollout and exemptions below determine whether those caps block.

## The switch: `TIER_CAPACITY`

[`cloudflare-worker/wrangler.jsonc`](../../cloudflare-worker/wrangler.jsonc) sets one of three values:

- `off`: caps are only observed. Hits are recorded, but nothing is refused and owners are not told.
- `team`: caps are enforced for `pw_` test accounts and the ops team.
- `on`: caps are enforced for bots with a resolved owner. Production is `off` (observe only) until the founder approves turning it on.

In every mode, the founders' bots ([src/app/founders.ts](../../src/app/founders.ts)) are never enforced.
Bots without an owner and bots whose plan lookup fails stay in observe mode, even with `on`.

When a cap is enforced, the bot behaves as follows:

- **Daily caps.**
  - Once the daily read allowance is exhausted, the next event cannot read rows or write, even with an insert
    that reads zero rows. Exhausting only the write allowance still allows reads.
  - Crossing the daily total during an event does not by itself stop that event. A single event cannot commit
    more changes than the entire daily allowance, even in one bulk statement.
  - A refusal rolls back the current SQLite transaction. A batch or explicit transaction rolls back together.
    With direct writes, earlier statements outside that transaction stay committed. Quota counters still count
    work performed, including rolled-back writes.
- **Per-action read cap.** The action that crosses the cap is stopped. Ask camel-builder to make that command check
  less.
- **Storage: observed only for now.** `ENFORCE_STORAGE_CAP` in [src/app/dispatcher.ts](../../src/app/dispatcher.ts) is
  `false`, so the dispatcher sends `enforceStorage=0` with `enforceCaps=1`. Storage hits are recorded and owners get the
  observe-only notice, but saves are not refused.
  - The reason: a bot already over its storage cap would be refused every write, deletes included. SQLite also keeps a
    database's size after a delete, so deleting may not free room.
  - Turn it on only after deletes are let through and are shown to free room.
  - The hard 400 MiB ceiling still applies to every bot.
- **Schedules and healing.** Capacity refusals do not trigger retries, automatic schedule pauses or code repairs.
  The runtime treats them as bot failures and [healing](../../src/ops/heal.ts) classifies them as `not_fixable`.
- **Owner notices.** The owner gets one DM or email per bot, cap and UTC day at 80% and another at 100%
  ([owner-notices.md](owner-notices.md), `deliverCapacityNotices`). Each notice says:
  - which limit was reached;
  - the usage the bot reached and the plan's allowance;
  - when the limit resets;
  - what is paused;
  - how to upgrade, with links to the bot and the plans page.

## Rollback

Two switches turn enforcement off. Both keep observing the caps.

1. **Without a deploy (within 60 seconds):** in the ops MCP, run
   `bot_capacity` `{ "action": "set", "bot": "*", "capacity": "observe", "reason": "…" }`.
   - Every bot's caps go back to observe-only.
   - Owners who hit a cap after this get the observe-only notice, without "paused".
   - To turn enforcement back on, run `{ "action": "clear", "bot": "*", "reason": "…" }`.
2. **With a deploy:** set `"TIER_CAPACITY": "off"` in `cloudflare-worker/wrangler.jsonc` and deploy, or change the
   var on `camel-bots-worker` in the Cloudflare dashboard. With `off`, no capacity notices are sent.

## Raising or lifting one bot's caps

Use the ops MCP's `bot_capacity` tool. It is limited to the ops operators, the reason is required, and every call is
audited as `ops_events` kind `ops_bot_capacity`. Changes take effect within 60 seconds.

| Call | Effect |
|---|---|
| `{ "action": "set", "bot": "<id or name>", "capacity": "plus" \| "pro", "days": 30, "reason": "…" }` | The bot gets that plan's caps, if they are higher than its owner's |
| `{ "action": "set", "bot": "<id or name>", "capacity": "observe", "reason": "…" }` | The bot's caps are observed and its owner is told, but nothing is refused |
| `{ "action": "clear", "bot": "<id or name>", "reason": "…" }` | Removes the exception |
| `{ "action": "list" }` | Lists the exceptions in force, with who set them, why and until when |

The overrides live in the `bot_capacity_overrides` table (`migrations/202612071800_bot_capacity_overrides.sql`).
`days` makes an override expire. One left out lasts until it is cleared.

## Metrics

- **Limit hits.** `limitHit` counters are named `bot_capacity_writes`, `bot_capacity_reads`,
  `bot_capacity_event_reads` and `bot_capacity_storage` ([src/ops/limit-hits.ts](../../src/ops/limit-hits.ts)). There is
  one per bot, cap and UTC day.
- **Cap events.** Each cap hit also writes one `ops_events` row of kind `sqlite_cap_observed`, with `detail`
  holding `cap`, `limit`, `value`, `day`, `level` (`warning` or `limit`) and `enforced`. This query counts the enforced
  hits per cap and day:

  ```sql
  select detail->>'day' as day, detail->>'cap' as cap, count(*) as bots
  from ops_events where kind = 'sqlite_cap_observed' and at > now() - interval '7 days'
    and coalesce(detail->>'level', 'limit') = 'limit' and (detail->>'enforced')::boolean
  group by 1, 2 order by 1 desc, 2;
  ```

- **Cost.** Cloudflare's GraphQL `durableObjectsPeriodicGroups` reports BotShardDO `rowsWritten`, `rowsRead` and
  `duration` for each object and day (namespace `camel-bots-workerd_BotShardDO`). These are the numbers the caps are
  meant to reduce.
