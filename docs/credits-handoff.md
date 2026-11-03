# Credit system handoff (for Miguel and coding agents)

As of 2026-11-03 Miguel owns restructuring camelBots' credits, with camelRun in the loop. This is the agent-facing brief:
the target model, what runs today and where, the rules a change must keep, and how to check it. The founder's
human-readable version is a shared doc; this file is the source for agents working in this repo.

## Target model (founder, 2026-11-03)

A person has two kinds of credit.

1. **Daily free amounts.** $1 of AI a UTC day for camel-builder and $1 a day for each bot (175 credits each). Each is
   spent only where it was given: never combined, so more bots don't add usable free AI and a busy camel-builder day
   can't starve a bot. They reset every day and never stack. **Creators** (docs/creators.md) get 5×: $5 for
   camel-builder and $5 for each bot.
2. **Bought and rewarded credits.** Packs, the plan, credit drops, referrals and earned rewards go to one pool, spent on
   camel-builder or any bot. They never expire and they stack.

Spend order on every AI call: that bucket's free amount, then the pool, then refuse.

**Sub-goal, not Miguel's to build:** a credit log for people: today's free amount, spend and what's left for
camel-builder and each bot; the pool's balance; history of credits in and spend by day and by bot. The UI is the
founder's to plan. The restructure decides what the log can read, so keep it in mind (below).

## Today (matches the target, with the gaps listed further down)

camelRun's end-user credits meter every call and hold balances; camelBots sets amounts and grants credits. The top of
`src/app/credits.ts` describes it in full.

| Piece | Today | Code |
|---|---|---|
| Buckets | `builder` (camel-builder's turns, workers, drawings, previews), `bot:<id>` (a bot's ctx.ai, agents, transcription, images). Internal: `decide:*` ($0.25 a day, then the bot's own), triage, heal. `*` is $0, so an untagged call is refused | `src/app/credits.ts`; buckets set where agents are made (`src/app/agents.ts`, `src/api/builder.ts`) |
| Tenant free amounts | `builder` = `BUILDER_DAILY_USD`, `bot:*` = `AI_DAILY_USD`, both $1 in production | `EndUserCredits.allowances()`; `infra/terraform/variables.tf` |
| Per-person amounts | camelRun per-person allowance overrides, written only by `EndUserCredits.applyAllowances` from `dailyAllowanceSql` | `src/app/credits.ts`, `src/app/creator-sql.ts` |
| Pool | The person's camelRun balance, spent after the bucket's free amount at cost +75% (`CREDIT_MARKUP_BPS` 7,500); only `builder` and `bot:*` may spend it (`paidSettings()`) | `src/app/credits.ts`, `src/shared/paywall.ts` |
| Bought | Discord packs (never expire) and the Plus plan (1,250 a month, spent first, taken back at month end), granted as camelRun ledger entries | `src/app/purchases.ts`, `docs/paid-credits.md` |
| Rewarded | Referrals, earned rewards, codes; granted to the same balance within monthly program budgets (1,000,000 credits each); past those, they wait in camelBots for next month | `src/app/referrals.ts`, `src/app/rewards.ts`, `docs/referrals.md`, `docs/rewards.md` |
| Out of credit | camelRun answers 402 `END_USER_CREDIT` or stops a run; camelBots shows the paywall, the low line (`builderFreeLow`) and the "used today's free AI" DM | `src/api/builder.ts`, `src/ops/owner-notices.ts` |

Units: a credit is $0.01 of balance. Free amounts read at the same rate: `creditsOfCostUsd(1)` = 175.

### The per-person rule

`dailyAllowanceSql(user, fallback, bucket)` is the single rule, used for camelRun overrides, turn budgets
(`src/app/ai.ts`, `src/app/agents.ts`), owner notices and reports:

- Not an active creator: `coalesce(users.ai_daily_usd, everyone's)` for bots (a team-set budget replaces everyone's,
  higher or lower); everyone's for camel-builder.
- Active creator (`creators.status = 'approved' and active_until > now()`): the greatest of everyone's, the team-set
  budget and `CREATORS.builderDailyUsd` / `CREATORS.botDailyUsd` ($5), per bucket.

`applyAllowances(owner)` sends both buckets, each as an override only when it differs from the tenant's amount (null
clears). It commits `creators.limits_dirty = true` before the camelRun call, so a lost answer is retried by the creator
round (every 15 minutes, lease `credits:creators`). Node start (`configure`) reapplies everyone with a team budget or
creator limits.

## Rules a restructure must keep

- Free amounts stay per bucket and never pool or carry over.
- An untagged or unknown bucket gets nothing (`*` = 0): work sent to the wrong bucket is refused, never free.
- The pool is spent only by `builder` and `bot:*`; internal buckets never touch a person's balance.
- A team-set bot budget can lower a person's amount; a creator's 5× never lowers a higher team budget.
- The creator program only needs "5× on or off for this person". If multipliers move into camelRun, replace
  `applyAllowances` and keep that switch (`Creators.reconcile` calls it).
- Grants are idempotent by key (purchases, referrals and rewards each reserve before granting and retry safely).
- Rollback is camelRun's metering switch (`PUT /v1/end-user-settings {"enabled": false}`); camelBots keeps no budgets of
  its own to fall back on.

## Gaps and open questions

- **Plan credits expire** at month end (`docs/paid-credits.md`); the target says bought credits never expire. Confirm
  with the founder.
- **Realtime voice** is fully metered by camelRun, but camelBots only records the cost of answers that play (about 40%
  of voice spend). The bill is right; camelBots' own records, and a log built on them, are not.
- **Where per-person amounts live:** a camelRun-native multiplier would remove the second copy of the rule here.
- **Team-set budgets** (`users.ai_daily_usd`, `scripts/ops.ts budget`): keep or fold into the new model.
- **Internal buckets** in a log: show or hide `decide:*`.
- **Rewards waiting** for budget exist only in camelBots; a log must show them.
- **Display rate:** changing `CREDIT_MARKUP_BPS` changes how every free amount reads.

## Credit log: what exists to read

| Need | Source | Gap |
|---|---|---|
| Today's free amount, spend, left per bucket | camelRun `endUsers.get(owner, { buckets })` via `credits.today` / `credits.get`; `GET /api/builder/budget` (camel-builder only) | No endpoint returns all of a person's bot buckets |
| Balance and plan | `balance` and `plan` on the account response (`src/api/schemas.ts`) | |
| Credits in | camelRun ledger (`credits.ledger`), camelBots `purchases`, `referrals`, `credit_rewards` | A reason a person can read on each entry |
| Spend by day and bucket | camelRun days (`credits.days`), free and paid per bucket | Bucket ids map to bot names here, deleted bots included |
| What a spend was for | `bot_ai_spend`, `builder_preview_spend` (dashboard records) | Voice under-recorded; camelRun must be the source of truth |

Stable bucket names and a labelled reason on every ledger entry make the log a read, not a rebuild.

## Checking a person

- `scripts/ops.ts budget <user>`: their bot amount ("everyone's", "their own" or "a creator's"), camelRun balance, own
  override, latest ledger entries. Read everyone's amount from an ordinary account, never a creator's.
- `GET /api/builder/budget` signed in as them: camel-builder's `dailyUsd` and spend.
- `scripts/ops.ts creators`: creators and `limits_on`.
- `/ops` Money tab, ops MCP `spend` and `money`: totals.

## Tests

Node 22, `TEST_DATABASE_URL` (see AGENTS.md), then:
`tests/end-user-credits.test.ts`, `tests/creators.test.ts`, `tests/owner-notices.test.ts`, `tests/builder.test.ts`,
`tests/ops-spend.test.ts`, `tests/referrals.test.ts`, `tests/rewards.test.ts`, and the purchases tests
(`git grep -l purchases tests`).

## History

| Date | Change |
|---|---|
| 2026-11-03 | Handed to Miguel. Creators stay at 5× per bucket; a shared 875-credit creator extra was considered and dropped (no camelRun change needed for creators) |
| 2026-11-02 | Creator program live, 5× for camel-builder and each bot (#619); `scripts/ops.ts budget` labels a creator's amount (#638) |
| 2026-10-29 | Free amounts back to $1 each as paid credits launch (`e76e5209`) |
| 2026-10-18 | Bots raised to $5 (#379) |
| 2026-10-16 | camelRun end-user credits on for everyone (#290) |
