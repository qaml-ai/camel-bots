# Earned credits

A bot's owner earns credits when other people visibly use their bots. Credits use the same camelRun balance as
purchases and referrals: one credit is one charged cent, with no expiry or cash value. The code is
`src/app/rewards.ts`; the ledger is `credit_rewards`. Its `kind` is text, so another kind needs no new table.

## What earns

| Kind | Credits | Rule | Why this number |
|---|---|---|---|
| `person` | 10 | One person once per owner, ever, across all their bots | A small reward for each new person reached |
| `server` | 50 | One server once per owner, ever; at least 10 members when another person uses the bot | More for reaching a community; 10 members keeps tiny test servers out |

A use is `USAGE_SQL(e) = 'used'` (src/ops/queries.ts), as in `people_reached_others_7d`: successful commands and
interactions, or another event in which the bot did something people see. Quiet, failed, heard and agent/tool events
earn nothing. The author must be known to be a person and not the owner. Both kinds require an account at least
7 days old when the event was recorded: its Discord snowflake says when it was created, with no API call. This is
a small barrier to accounts made just to earn credits. It is silent; nobody is told their account is too new.

`bot_events` did not keep whether its author was a bot. It now keeps nullable `user_is_person`. The dispatcher reads
`user.bot`, preserved from the raw Discord user, and rejects a message's `fromBot` (including webhooks). Old rows,
and events whose author is only an id, remain unknown and earn nothing. No member id is stored in the reward:
a person's `subject` is the first 32 hex characters of `sha256("reward-person-v1:" + owner + ":" + person)`.
The owner's id scopes it: two owners can earn for the same person without sharing a subject.

A server's member count is the greatest known count in `discord_guilds` and any `app_guilds` row for it. Unknown or
under 10 means wait for another use, not an unpaid reward. Its name is saved when earned. An already-installed bot
can earn for its server on the first qualifying use after launch; the install date does not matter.

## Caps, budget and states

All numbers and notice words live in `src/shared/rewards.ts`, imported by the web app as `@shared/rewards`.

- Per owner, per UTC month of use: **500 people** and **10 servers**. These bound the program's exposure to one owner
  at 5,500 credits a month. Earned but unpaid rows count too. Past a cap, nothing is recorded; a later month's use
  can qualify. `limitHit` names are `reward_people` and `reward_servers`. There is no per-owner override.
- Across all owners and kinds: **1,000,000 credits a UTC month** ($10,000 face value), to bound the program's spend.
  Reservations count, including failed grants and team accounts. A reward that does not fit keeps `month` null;
  it waits for a later month, oldest first by `(earned_at, key)`. Smaller rewards do not jump past it.
  `limitHit` is `rewards_budget`. An operator can raise `REWARDS_MONTHLY_CREDITS`.
- An owner with `users.rewards_blocked_at` earns nothing new, and their unpaid rewards wait until unblocked.
  Blocking does not remove credits already paid. A grant already in flight can finish.

| Row | Meaning |
|---|---|
| `month` null, `granted_at` null | Earned, waiting for a budget reservation (or coverage/unblocking) |
| `month` set, `granted_at` null | Budget reserved; grant needs to finish or retry |
| `granted_at` set | Paid once through camelRun |
| `notified_at` set | Claimed for a notice, or silently marked because notices were off |

The first round sets `credit_rewards_cursor` to the newest event and earns nothing. Later rounds read batches of
500 through the event primary key, in id order, joining `app_bots` for ownership. A transaction locks the cursor,
inserts earnings and moves it together. It stops at the first event less than a minute old, even if a higher id has
an older timestamp: ids can commit out of order. The minute is a settling delay, not a claim that arbitrarily long
open transactions can never be missed. Normal event inserts are short statements.

The round runs every 15 minutes under lease `credits:rewards`. Each payment reserves under advisory lock
`731947216`, separate from referrals, commits, grants with `reward:<row key>`, then marks granted. Retrying that key
never pays twice. A failed grant logs `reward_grant_failed` and retries next round. A deleted owner loses their
ledger by FK cascade; deleting a bot leaves the rewards intact.

## Notices and API

The first paid reward sends a DM from camelBot. Later notices sum paid, unnotified credits, at most once in 7 days:
regular progress without a DM per use. `users.rewards_notified_at` keeps that interval. Claiming rows and updating
the owner's clock happen together before sending, so a failed DM is logged and never sent twice. With
`users.notify_referrals = false`, rows are marked notified without sending. There is never an email, for the same
reason as referral notices: Discord's OAuth address cannot be used for this. Notice words link to `/free-credits`.

`GET /api/rewards` requires sign-in. `enabled` is coverage, and `live` uses `FIRST_LIVE_SQL` (a published bot).
`totalCredits` and each kind's `earnedCredits` are credits already paid; `waitingCredits` is all earned but unpaid,
reserved or not. `thisMonth` counts earnings in this UTC month, paid or not; `resetsOn` is the next UTC month's first
day. Servers include the latest 20 names and earning times. `/api/me` says `rewards: true` when covered. This change
adds the web contract, client, mock and query hook; the page is separate.

## Operations

`scripts/ops.ts rewards [--days 30] [--user <id|name>]`, `/ops/rewards` (operator token), and the ops MCP's `rewards`
tool (not on read tokens) show:

- per UTC day and kind, earned and paid counts and credits, with team accounts apart by `TEAM_SQL`;
- this month's reservations against the budget, including team accounts;
- waiting rewards and credits, unreserved credits, blocked credits and the oldest earning, team apart;
- top 20 earners this month in each group, with people and server counts;
- with `--user`, that owner's ledger across all time. Person subjects are hashes, not member ids.

`scripts/ops.ts reward block <user> [reason...]` and `reward unblock <user>` write only on the operator's word.
They record `reward_blocked` / `reward_unblocked` ops events with the owner and reason. Unblocking resumes unpaid
grants; uses skipped while blocked are not replayed.

The watcher's `reward_spike` is a product signal, never an automatic block: reservations above 80% of the monthly
budget, or an owner earning over 1,000 credits in 24 hours. Those are early review points before the budget or one
owner's monthly cap is used up. It does no queries while off. The Money report's `paid.earned_credits` is paid
rewards in the window, outside the team, beside `invite_credits`; neither is a sale.

## Settings

`CREDIT_REWARDS`: `off`, `team` (`OPS_MCP_USERS` and `pw_` owners), or **`on` by default**.
`REWARDS_MONTHLY_CREDITS`: a positive integer, default **1,000,000**. Production sets neither: merging turns it on.
This is deliberate. Off, or outside coverage, the cursor still advances but no new rewards are earned or paid;
existing unpaid rows stay. There is no retrospective earning for uses while off.
