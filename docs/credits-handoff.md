# Credit system handoff (for Miguel and coding agents)

As of 2026-11-03 Miguel owns restructuring camelBots' credits, with camelRun in the loop. This is the agent-facing brief:
the target model, what runs today and where, the rules a change must keep, and how to check it. The founder's
human-readable version is a shared doc; this file is the source for agents working in this repo.

## Target model (founder, updated 2026-11-10)

A person has two kinds of credit.

1. **Daily free amounts.** camel-builder gets 60 credits a UTC day, or 100 on the account's creation UTC day and
   the next UTC day (`firstDays: 2`). Each bot gets 45. All numbers live in `src/shared/free-tier.ts`, with raw USD
   derived at 175 credits per dollar of cost. Each amount stays in its bucket, resets at midnight UTC and never
   stacks. **Creators** get 5 times the free AI, including the first days, never less than a team-set bot budget.
   Sharing one bot amount across a person's bots is future work (qaml-ai/run#781).
2. **Bought and rewarded credits.** Packs, the plan, credit drops, referrals and earned rewards go to one pool, spent on
   camel-builder or any bot, and stack. Packs never expire. Plus months end with their period. From the founder’s
   decision on 2026-11-10, new earned and invite grants last 30 days from the grant (`FREE_CREDIT_DAYS`). The updated
   Free Credits Terms also allow existing free balances to get one end date, 30 days after the one-off below runs.
   Spend takes the soonest-expiring lots first, then credit that never expires.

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
| Tenant free amounts | `builder` = 60 credits ($0.342857 raw), `bot:*` = 45 ($0.257143 raw); production ignores the old env amounts | `src/shared/free-tier.ts`; `src/app/main.ts`; `EndUserCredits.allowances()` |
| Per-person amounts | camelRun per-person allowance overrides, written only by `EndUserCredits.applyAllowances` from `dailyAllowanceSql` | `src/app/credits.ts`, `src/app/creator-sql.ts` |
| Pool | The person's camelRun balance, spent after the bucket's free amount at cost +75% (`CREDIT_MARKUP_BPS` 7,500); only `builder` and `bot:*` may spend it (`paidSettings()`) | `src/app/credits.ts`, `src/shared/paywall.ts` |
| Bought | Discord packs never expire. Plus stays at 1,250 a month in a camelRun lot ending with the period. Balance spend takes the soonest-expiring lot first, then credit that never expires | `src/app/purchases.ts`, `docs/paid-credits.md` |
| Rewarded | Referrals, earned rewards and codes granted from 2026-11-10 last 30 days from the grant, as camelRun lots (`FREE_CREDIT_DAYS`). The one-off below gives existing free balances one end date, keeping bought pack credits. Monthly program budgets stay at 1,000,000 credits each; past those, rewards wait in camelBots for next month | `src/app/referrals.ts`, `src/app/rewards.ts`, `docs/referrals.md`, `docs/rewards.md` |
| Out of credit | camelRun answers 402 `END_USER_CREDIT` or stops a run; camelBots shows the paywall, the low line (`builderFreeLow`) and the "used today's free AI" DM | `src/api/builder.ts`, `src/ops/owner-notices.ts` |

Units: a credit is $0.01 of balance. Free amounts read at the same rate: `creditsOfCostUsd(1)` = 175.

### The per-person rule

`dailyAllowanceSql(user, fallback, bucket)` is the single rule, used for camelRun overrides, turn budgets
(`src/app/ai.ts`, `src/app/agents.ts`), owner notices and reports:

- Builder base: 100 credits on the creation UTC day and next day, otherwise 60. Dates use the supplied `now`, in UTC.
- Bot base: 45 credits. For someone without creator limits, `users.ai_daily_usd` replaces it, higher or lower.
- Active creators get 5 times each free base, never less than a team-set bot budget. A pending video submitted before
  their limit date keeps the creator multiplier on until review, as before.

`applyAllowances(owner)` sends both buckets, using null to clear an override when it equals the tenant default.
It commits a dirty row in `credit_allowances` before calling camelRun. On success it records the builder and bot
amounts in raw micro-USD and `applied_at`, clears dirty, and updates the creator's `limits_on` and `limits_dirty`.
This preserves retries when camelRun applied a write but its answer was lost, even if the account ages out meanwhile.

Web/ChatGPT sign-up (`Auth.save`) and Discord account creation (`Builder.discordUser`) start a best-effort write,
without waiting for camelRun. A round every five minutes, on its own `credits:free-tier` lease, compares SQL's computed
amounts with the table: missed new accounts, day-three resets, team budget changes, creator starts/ends, and failures.
It runs once at node start, writes at most 200 people per round, stops on 429/503 and honors Retry-After (at least one
round's delay), and logs one summary per round. Day-three removal happens on the first round after midnight UTC;
large backlogs take further rounds. It never reads every person's camelRun credit to compare.

Creators keep their 15-minute `credits:creators` round, minute expiry check and dirty flag. Node start's `configure()`
sets tenant defaults and re-applies creators and team budgets, so the new amounts reach everyone on deploy. There is
no new rollout flag and no infra apply is needed. The next infra apply removes the retired env entries.

Repository audit: `main.ts` is the production entrypoint; `bots-next.camelai.com` is an alias of the same ECS service,
not a separate staging configurer. `builder-eval.ts` restricts itself to its eval tenant and rejects `camel-bots`;
`agents-live.ts` and `workers-live.ts` also reject that production tenant. Their explicit eval budgets remain local to
those tenants. `dev-web.ts` uses its local fake camelRun. Tests use fake or isolated camelRun connections. No other
production configurer was found in this repository; this audit does not inspect external services or secrets.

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

- **Plan credits expire** at month end: confirmed by Miguel on 2026-11-03 (packs never expire). Each month is a camelRun
  lot (`docs/paid-credits.md`).
- **Realtime voice** is fully metered by camelRun, and since 2026-10-28 (fb03ae12) camelBots records each call's whole
  total when it ends (voice_session_spend), not only the answers that played. Checked 2026-11-03: the top voice bots'
  `bot_ai_spend` matched camelRun's bucket spend, a little above it by write-offs. The Credits page reads camelRun.
- **Where per-person amounts live:** a camelRun-native multiplier would remove the second copy of the rule here.
- **Team-set budgets** (`users.ai_daily_usd`, `scripts/ops.ts budget`): keep or fold into the new model.
- **Internal buckets** in a log: show or hide `decide:*`.
- **Rewards waiting** for budget exist only in camelBots; a log must show them.
- **Display rate:** changing `CREDIT_MARKUP_BPS` changes how every free amount reads.

## Credit log: the Credits page (built 2026-11-03)

Settings, Credits in the web app (`/settings/credits`, and `/credits` goes there; account menu, "Credits and usage"; `GET /api/credits`, `src/app/credit-ledger.ts`,
`web/src/pages/credits.tsx`). Everything is read from camelRun each time; camel-bots keeps no second ledger:

- **Balance and lots**: camelRun's `balance`, and its `lots` once camelRun has them (soonest-expiring first: "940 plan
  credits expire on Dec 1"). Without lots, the balance alone.
- **Today**: `credits.get(owner, buckets)` for `builder`, each bot's `bot:<id>` and `decide:<id>` (50 buckets at most):
  free amount, used (spent and held), left, paid today; back at 00:00 UTC.
- **Spend**: camelRun's usage entries for the last 24 hours (per hour) or 7 days (per day), summed per pool and resource,
  at most `MAX_USAGE_PAGES` (15) pages of 200, else marked partial. Resource: `decide:*` bucket or call `decision`
  → decisions; call `image` → images; `voice`, `voice_say`, `voice_realtime`, `speech` → voice; `builder` bucket →
  camel-builder; a model call (`response`, `compaction`, `web_search`, `transcription`) whose `metadata.agent` is one of
  the bot's `bot_agents` → agent turns, else ctx.ai. `tests/camelrun-real.test.ts` checks this against camelRun's real
  entries.
- **History**: the ledger's grant, refund, adjustment, spend and expiry entries, 50 a page, each named by its key
  (`discord:` bought, `discord-plan:` Plus, `discord-plan-expire:`/`expiry` expired, `discord-refund*` refunded,
  `reward:`, `referral*`, `made-with:`/`spend`) and labelled with its description or reference; each day's write-offs
  (from `days`) as one line.
- **Discord**: the "free AI used" DMs (camel-builder's, and the owner notice of a bot's) end with a link to the page.

## Credit log: what exists to read

| Need | Source | Gap |
|---|---|---|
| Today's free amount, spend, left per bucket | camelRun `endUsers.get(owner, { buckets })` via `credits.today` / `credits.get`; `GET /api/builder/budget` (camel-builder only) | No endpoint returns all of a person's bot buckets |
| Balance and plan | `balance` and `plan` on the account response (`src/api/schemas.ts`) | |
| Credits in | camelRun ledger (`credits.ledger`), camelBots `purchases`, `referrals`, `credit_rewards` | A reason a person can read on each entry |
| Spend by day and bucket | camelRun days (`credits.days`), free and paid per bucket | Bucket ids map to bot names here, deleted bots included |
| What a spend was for | camelRun usage entries' `metadata.call` and `agent` (the Credits page) | `bot_ai_spend` (dashboard records) has voice in full since 2026-10-28 (fb03ae12), plus write-offs camelRun doesn't charge |

Stable bucket names and a labelled reason on every ledger entry make the log a read, not a rebuild.

## Checking a person

- `scripts/ops.ts budget <user>`: their bot amount ("everyone's", "their own" or "a creator's"), camelRun balance, own
  override, latest ledger entries. Read everyone's amount from an ordinary account, never a creator's.
- `GET /api/builder/budget` signed in as them: camel-builder's `dailyUsd` and spend.
- `scripts/ops.ts creators`: creators and `limits_on`.
- `/ops` Money tab, ops MCP `spend` and `money`: totals.

## One-offs

`scripts/expire-free-credits.ts` marks existing free balances as camelRun lots with one end date. Run it inside a
production task through ECS Exec; the task supplies `DATABASE_URL`, `CAMELRUN_API_KEY`, `CAMELRUN_URL` and
`OPS_MCP_USERS` when set (otherwise the default team list in `src/ops/mcp.ts`, as the app does). It skips team ids and `pw_` accounts. It subtracts live lots and every granted, non-test,
non-deleted pack purchase from the balance, assuming bought credits are unspent. Less than one free credit is left
alone. Plus lots keep their own dates. Marking moves no balance now; camelRun expires the remainder on the chosen date.

First run a dry run. It prints anonymous counts, protected pack credits and the total, median, 90th percentile and
maximum free credits to mark. Without `--expires`, it previews 30 days from now (`FREE_CREDIT_DAYS`). Then choose
one ISO date-time 30 days after the run and apply it (the accepted range is 1–60 days ahead):

```sh
node --experimental-strip-types scripts/expire-free-credits.ts
node --experimental-strip-types scripts/expire-free-credits.ts --apply --expires 2026-12-10T18:00:00Z
```

Replace the example date with the chosen end date. `--concurrency` defaults to 4. Reruns keep the same
`--expires`: the key `free-credits-2026-11:<owner>` makes marks idempotent. The summary counts marks, earlier marks,
people gone since listing and failures by HTTP status; any failure exits non-zero. Retry after fixing failures;
already marked lots are never extended. If a balance moves before marking, the script rechecks bought credits
and reduces the amount to what is still free.

## Tests

Node 22, `TEST_DATABASE_URL` (see AGENTS.md), then:
`tests/end-user-credits.test.ts`, `tests/creators.test.ts`, `tests/owner-notices.test.ts`, `tests/builder.test.ts`,
`tests/ops-spend.test.ts`, `tests/referrals.test.ts`, `tests/rewards.test.ts`, and the purchases tests
(`git grep -l purchases tests`).

## History

| Date | Change |
|---|---|
| 2026-11-10 | Founder approved the free tier for everyone on deploy: builder 60, first two UTC days 100, bots 45, creators 5 times the free AI; code constants and five-minute override reconciliation. Rewards 1/5/10/25, codes 25 by default and one per UTC month; invites 25 each on the first builder message. Monthly program budgets unchanged |
| 2026-11-10 | Founder: new earned and invite credits expire 30 days after their grant. Existing free balances get one end date, 30 days after `scripts/expire-free-credits.ts` runs (updated Free Credits Terms); bought pack credits are kept and Plus months are unchanged |
| 2026-11-03 | Handed to Miguel. Creators stay at 5× per bucket; a shared 875-credit creator extra was considered and dropped (no camelRun change needed for creators) |
| 2026-11-02 | Creator program live, 5× for camel-builder and each bot (#619); `scripts/ops.ts budget` labels a creator's amount (#638) |
| 2026-10-29 | Free amounts back to $1 each as paid credits launch (`e76e5209`) |
| 2026-10-18 | Bots raised to $5 (#379) |
| 2026-10-16 | camelRun end-user credits on for everyone (#290) |
