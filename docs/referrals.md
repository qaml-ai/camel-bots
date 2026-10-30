# Referral credits

A referred friend and their referrer can each get 500 credits ($5 of charged usage). Credits use the same
camelRun balance as purchases. One credit is one charged cent. They have no expiry and no cash value.
The referral backend is `src/app/referrals.ts`; the records are `referral_codes` and `referrals`.

## Claims and qualification

A referrer needs a published bot still in `app_bots` before getting or using a link. Codes are eight random
characters, case insensitive, and unique per referrer. Disabled codes cannot be used.

One friend can claim once. A claim must come from the sign-in that created the account, or an account created
through `/camel create` or a Discord DM less than 24 hours ago with at most one session. Other existing accounts,
self-referrals, matching normalized emails and matching journey visitor ids are refused. Email normalization
lowercases, removes plus tags on every domain, and removes Gmail dots and the googlemail alias. Only a verified
friend email is compared. Visitor matching checks the referrer's original and active journey visitor ids and
past journey events. Raw emails and visitor ids are not copied into referral records or refusal events.

The friend gets 500 credits at claim if the referrer's rollout group is enabled and budget is available.
A Discord account under 30 days old, or a friend without a verified email, waits for qualification instead.
Discord account age comes from its snowflake. Operator accounts without a snowflake also wait.

Within 14 days of claim, either of these qualifies the friend:

- At least three distinct other Discord users in the friend's bots' `ops_event_people` rows, excluding the friend
  and referrer. These rows use usage `used`, including commands that made no visible reply. This is not strictly
  a count of visible replies. The round reads `last_at` from claim up to the end of the window, exclusive.
- A real, undeleted purchase in `credit_purchases`, excluding test purchases and team owners (`TEAM_SQL`).
  Its `starts_at`, or its Discord entitlement creation time when absent, must be after claim and before the
  window ends. Merely receiving or reconciling an old purchase during the window does not qualify it.

The round runs every 15 minutes under lease `credits:referrals`. It checks the whole window before expiring a
pending claim, even after an outage. A purchase refunded before qualification stops counting. A refund after
qualification does not undo a referral reward. Qualification prefers `purchase` when both tests pass.

| State | Meaning and next transition |
|---|---|
| `pending` | Claimed; can become `qualified`, `expired` or `void` |
| `qualified` | Passed reach or purchase; waits for reservations and grants, then `granted` or `capped`; can be voided |
| `granted` | The referrer's credit grant finished; can be voided |
| `capped` | No referrer reward: ten sides already reserved for this referrer that month; no rollover; can be voided |
| `expired` | No qualification within 14 days; no referrer reward; can be voided |
| `void` | No more normal grants; reversal may still need retries |

An immediate friend's promised grant can finish after expiry or the referrer's cap, if budget was unavailable
before. A deferred friend's grant becomes due on qualification, including when the referrer is capped.
The `friend_granted_at` and `referrer_granted_at` dates record the two sides separately from state.

## Reservations, budget and retries

Each side reserves 500 credits in its `friend_month` or `referrer_month` before calling camelRun. A transaction
holds a global advisory lock and the referral row lock while checking the monthly budget and referrer cap.
The cap counts referrer reservations, including grants still being retried: ten per referrer per UTC month.
The program budget counts both sides of every referral, including team accounts and voids. Refunds do not
restore this month's budget or the referrer's cap.

`REFERRALS_MONTHLY_USD` is the charged-credit budget, not an estimate of the AI bill. It defaults to $500
(50,000 credits). No new reservation is made if its 500 credits would exceed it. Due unreserved work waits
for room in a later month; qualified work does not expire. Reservations already committed keep their original
month and can finish after a month change. Older due work is given priority over a new claim, in qualification,
claim and friend order, with the friend side first. Lowering the budget does not cancel existing reservations.

camelRun grants are idempotent:

- Friend: `referral:<friend>:friend`.
- Referrer: `referral:<friend>:referrer`.

The grant happens before its completion date is saved. Retries use the same key. The database records attribution,
qualification and promises; camelRun holds the balance and ledger.

## Voiding and review signals

An operator can run `scripts/ops.ts referral void <friend> [reason...]`. This is a write: use it only on the
operator's instruction. It marks the claim `void` before reversing either reserved side. It re-posts each reserved
grant idempotently first, so a grant interrupted between camelRun and Postgres is also reversed. Reversal uses
`referral-void:<friend>:friend` and `referral-void:<friend>:referrer`. Each refund takes at most that side's
500 credits and the available balance, never creates debt, and records its amount before posting. A finished
zero refund stays finished: a later purchase is never taken. Retry a failed void to finish its pending refunds.
The balance is fungible; this cannot identify which particular grant's credits were spent.

Signals kept on a referral are Discord account age at claim, whether the email was verified, deferral reasons,
and up to ten distinct sorted `others` ids observed at qualification. Refund amounts are kept too. The backend
does not currently store shared signup-server counts, hashes of IP addresses, user agents, or whether those
others are camelBots accounts. These were design ideas, not implemented claim checks.

## Operations

`scripts/ops.ts referrals [--days 30] [--user <id|name>]` reads the operator report. `--json` keeps the full response.
The `/ops/referrals` API and ops MCP `referrals` tool answer the same report; MCP takes an id for `user`.
The team dashboard's ops tool also has it. Read tokens cannot read it, just as they cannot read `money`.

Days are UTC, oldest first, including today; 1–90 days, default 30. The report counts codes, claims, refused claims
by reason, initially deferred friends, friend grants (and those deferred), qualification by reach or purchase,
referrer grants, capped, expired and void, with credits granted and refunded. Team pairs (either person is a team
account under `TEAM_SQL`, including `pw_` accounts) are separate from outside totals. Refunds count when finished,
using the recorded amounts, rounded down to whole credits after summing. Amounts on an unfinished refund are
only attempts, not reported as refunded credits.

Capped and expired have no stored transition date: their buckets use qualification day and claim + 14 days.
These are current-state counts and can disappear if the referral is later voided. Refusals come from `ops_events`,
kept 14 days and subject to its recording limit; a longer report cannot recover older refusals.
Grant totals count completed grant dates; a void that only recovers an interrupted reservation may have a refund
without a matching completed grant date. There is no attributable referral-spend total in a shared balance.

The month shows all reserved credits against budget, and a count of referrals with eligible unreserved work
waiting for budget. It excludes paused rollout groups, pending deferred grants and referrers already capped.
An already reserved grant awaiting a retry is not budget-waiting. When off, the waiting count is zero.

The top 20 referrers by this month's claims include ids, names, claimed friends, grants and capped claims. Each
count uses its own date, so an earlier claim granted this month still appears. No-bot and shared-others flags
check all the referrer's recorded friends; refusal flags use this month. Flags
are review signals only: `no_bot_friends` for five or more friends without a current bot, `shared_others` for an
other id shared across at least two friends, `refused_same` for an attributed same-email or same-visitor refusal
this month, and `team`. A repeated id within just one friend's list is not `shared_others`.
The optional user view includes all their referrals in both roles, regardless of the report's day window, with
state, dates, qualification reason, others count and refund amounts. It does not expose emails or visitor ids.

`referral_spike` is a warning when any referrer has more than ten claims in 24 hours, or this UTC month's reserved
credits exceed 80% of budget. Team reservations count too. It is a `product_signal`: emailed in the daily digest,
not an immediate platform-fault page. It never blocks a claim or grant. The finding resolves after neither
condition holds for the watcher's usual 15-minute resolution interval. With referrals off, this check runs no queries.

## Settings and rollout

`REFERRALS` accepts `off` (default), `team` or `on`:

- `off`: no normal grants; attribution and qualification still run. Pending claims can expire after 14 days.
- `team`: grants only when the referrer is in `OPS_MCP_USERS` or is a `pw_` operator account.
- `on`: every eligible referrer is covered.

The backend has no `REFERRALS_OWNERS` setting. Use the existing team list for the team stage. The rollout is
keyed by referrer, and existing attribution is retained while off. Turning back on resumes due work, not expired
qualification windows.

1. Ship with `REFERRALS=off`. Run the targeted tests and complete the promo copy, Terms and Privacy review before
   public rollout. This change does not supply legal approval or verify Discord's promotion rules.
2. Change `REFERRALS` to `team` and set the monthly budget in `app_env`'s default. Follow
   [Changing a setting](operations/staged-rollouts.md#changing-a-setting): a settings PR, then the operator's
   `infra/apply.sh` and redeploy of the running image. Do not replace the `app_env` map in `prod.tfvars`.
3. Use a team's published bot to get a link, claim with a new account, and verify the friend grant. Exercise both
   qualification paths (reach and a real outside-team purchase), the deferred path, retry and an operator-approved
   void. Check the ledger keys, report dates, reservation totals and no debt on reversal.
4. Watch findings and errors for at least 30 minutes. Check `scripts/ops.ts referrals --user <id>` and the monthly
   reservations. The normal post-deploy smoke must pass; it does not exercise referrals end to end.
5. Change to `on` with the same settings procedure. Watch another 30 minutes. Roll back to `off` the same way if
   needed. That stops normal payouts without deleting attribution, reservations or completed grants.
