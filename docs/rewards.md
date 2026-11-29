# Earned credits

People earn credits when their bots reach others, bring new makers, or activate a referred friend, and by redeeming team-posted codes. Credits use the same camelRun balance as
purchases and referrals: one credit is one charged cent, with no cash value. From the founder’s decision on 2026-11-10,
new grants last 30 days (`FREE_CREDIT_DAYS` in `src/shared/rewards.ts`), from when they are granted, including rewards
that waited for budget. Each is a camelRun lot with `expiresAt`; camelRun spends the soonest-expiring lots first and
posts an `expiry` for what remains. The updated Free Credits Terms also allow existing free balances to get one end
date, 30 days after [the one-off](credits-handoff.md#one-offs) runs. Bought packs never expire; Plus months are unchanged. The code is
`src/app/rewards.ts`; the ledger is `credit_rewards`. Its `kind` is text, so another kind needs no new table.

## Where people see it

`/free-credits` lists every way to earn, the invite first as the only one someone can do that minute, each with what it
pays and how far along they are this month. A `?code=` in the link fills the code box; adding it is still their press.
The rail's gift and the account menu's Get free credits open it. The paywall's invite box has one line about bots
earning credits and a link to it. camel-builder's `creditsNote` names it too, and tells it never to push people to add a
bot to servers just for credits.

Discord's [platform manipulation policy](https://discord.com/safety/platform-manipulation-policy-explainer) bans inducing
server joins and names invite rewards, so nothing here pays for joining a server. Codes are posted in the camelAI
server and anyone can redeem one, and a server's reward pays for someone using a bot there, not for adding it.

## What earns

| Kind | Credits | Rule | Why this number |
|---|---|---|---|
| `person` | 1 | One person once per owner, ever, across all their bots | A small reward for each new person reached |
| `server` | 5 | One server once per owner, ever; at least 10 members when another person uses the bot | More for reaching a community; 10 members keeps tiny test servers out |
| `maker` | 10 | A person used your bot before signup, then published their own; one owner per new maker, ever | Ten times a person reward for turning use into making |
| `friend_bot` | 25 each side | A referred friend publishes their first bot, once per side | A small extra for real activation, on top of the 25-credit first-message reward. Referred accounts published a bot at 29%, against 61% for everyone who joined the same days (24 accounts, 2026-10-30 to 11-01) |
| `code` | 25 by default | One code per person per UTC month, within its uses and expiry; each code only once ever | A small trial amount; an operator chooses the amount for each code |

In each UTC calendar month, a bot can earn up to 50 person rewards and 5 server rewards across all its owners. The same monthly caps apply to each owner across their bots. Both counts use the earning date in `credit_rewards`, including rewards waiting for budget.

Person and server rewards go to the owner at the time of use, even when the scan runs after a transfer. After a transfer, only people and servers first reached during the new ownership can earn. Earlier use counts even if it earned nothing. For people whose event IDs age out after 30 days, the reward check keeps a bot-scoped hash and the earliest use until bot deletion. Only use before the bot’s first transfer can lead to a maker reward. A received bot does not count as a publication for referral, friend-bot, maker or creator qualification.

A use is someone choosing to use the bot: a command, a button, menu or form, or a message addressed to it (its mention, name or prefix first, a reply to it, a DM), which also did something people see (`USAGE_SQL(e) = 'used'`, src/ops/queries.ts). A greeting on joining, a reaction or a bot reading the channel doesn't count, however visible: nobody asked for those. Voice doesn't count yet. Quiet, failed, heard and agent/tool events earn nothing. The author must be known to be a person and not the owner. Person and server rewards require a Discord account at least
7 days old when the event was recorded: its Discord snowflake says when it was created, with no API call. This is
a small barrier to accounts made just to earn credits. It is silent; nobody is told their account is too new.

`bot_events.user_chose` keeps this at the insert, `eventChosen` in src/app/dispatcher.ts: it reads `user.bot`, preserved
from the raw Discord user, and rejects a message's `fromBot` (including webhooks). Old rows, and events whose author is
only an id, stay null and earn nothing. No member id is stored in the reward:
a person's `subject` is the first 32 hex characters of `sha256("reward-person-v1:" + owner + ":" + person)`.
The owner's id scopes it: two owners can earn for the same person without sharing a subject.

A server's member count is the greatest known count in `discord_guilds` and any `app_guilds` row for it. Unknown or
under 10 means wait for another use, not an unpaid reward. Its name is saved when earned. An already-installed bot
can earn for its server on the first qualifying use after launch; the install date does not matter.

## New makers and friends

For each qualifying person use, the scan checks the member ids against `users.id` in one `any($1)` query per batch.
Only people without an account get a `reward_touches` row. Its primary key is the full hex
`sha256("reward-touch-v1:" + discordId)`; it stores the owner, bot and newest use time, never the member id or name.
Touches stop changing after signup and are deleted after 30 days each round. The scan also refuses stale touches.

Each round joins signups from the last 30 days to that hash in SQL, stopping at what the event scan has already
passed (before any unscanned events past the cursor minus the 1-minute settling window) so a backlog or settling delay
never awards a maker reward to an earlier owner before a newer pre-signup touch is scanned. The touch must be at or before signup, from
another owner, and the new maker must own a bot with a `bot_versions` row. `maker:<hash>` pays the touched bot's owner,
with the hash as subject, no name, and that bot. The last qualifying use before signup chooses the owner; no link is
needed. Publishing several bots cannot earn twice. The maker cap counts the month this reward is made.

A referral whose state is not `void` qualifies when its friend owns a bot with a published version. The earliest
version time, then bot id and version, chooses the first bot. The two keys are `friend_bot:<friend>:friend` and
`friend_bot:<friend>:referrer`, with the other person's display name. Coverage and blocking apply to each recipient.
Capped referrals qualify, and referrals from before launch count. There is no per-person cap on this bonus.
A later `referral void` does not take it back, including an earned bonus still waiting for budget.

## Free-credit codes

Codes are posted in the camelAI Discord server, but anyone signed in can redeem them. There is no server-membership
check and no reward for joining: Discord's platform manipulation policy bars inducing server joins.
`reward_codes` keeps the upper-case code, credits, maximum uses, expiry, note, creation and optional disabling time.
The ledger's bot is nullable because codes have no bot.

`POST /api/rewards/redeem` takes `{ code }`, trims and upper-cases it, and requires sign-in. Every attempt counts toward
10 per user per minute on the node (`ClientLimit`); the 11th answers 429 `rate_limited` with the usual `Retry-After`.
One transaction locks the code, checks availability and the account, counts code rewards including waiting ones,
and inserts `code:<CODE>:<user>`. This serializes the last use even for two simultaneous redemptions.
The service calls the normal `pay(key)` before answering `{ credits, waiting }`. A full budget or failed grant is a
successful redemption with `waiting: true`; its row keeps the use and the round retries the same grant key.
Codes have a one-code-per-person UTC month limit, counting earned but unpaid redemptions. A user row lock serializes different codes redeemed together; the code lock serializes its last use. Existing codes keep their saved credit amounts.

Errors: 404 `unknown_code`; 410 `expired_code` for expired or disabled; 409 `already_redeemed`; 409 `code_used_up`; 409 `code_monthly` (another code next UTC month);
403 `rewards_blocked`; 404 `not_found` when off or outside coverage. The web supplies display words by code.
The web contract, real client and mock expose `redeemCode`; `useRedeemCode` invalidates Me and rewards.
`CAMEL50` and `CAMEL25` work in the mock, sharing the monthly slot; `USED` is already redeemed. The page handles `?code=` separately.

## Caps, budget and states

All numbers and notice words live in `src/shared/rewards.ts`, imported by the web app as `@shared/rewards`.

- Per owner, per UTC month of use: **50 people** and **5 servers**, 75 credits a month from these two kinds. The founder
  set 50 people on 2026-11-01 for fear of spam; at last week's numbers about 40 to 75 of about 510 earning owners reach it. Earned but unpaid rows count too. Past a cap, nothing is recorded; a later month's use
  can qualify. `limitHit` names are `reward_people` and `reward_servers`. There is no per-owner override.
- Per owner, per UTC month of earning: **10 new makers**, 10 credits each (100 credits). Unpaid rows count.
  `limitHit` is `reward_makers`; no per-owner override. Another round after reset can earn while the touch is valid.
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

The first round sets `credit_rewards_cursor` to the newest event and earns nothing for old events. Publication checks still run. Later rounds read batches of
500 through the event primary key, in id order, joining `app_bots` for ownership. A transaction locks the cursor,
inserts earnings and moves it together. It stops at the first event less than a minute old, even if a higher id has
an older timestamp: ids can commit out of order. The minute is a settling delay, not a claim that arbitrarily long
open transactions can never be missed. Normal event inserts are short statements.

The round runs every 15 minutes under lease `credits:rewards`. Each payment reserves under advisory lock
`731947216`, separate from referrals, commits, grants with `reward:<row key>`, then marks granted. Retrying that key
never pays twice. A failed grant logs `reward_grant_failed` and retries next round. A deleted owner loses their
ledger by FK cascade; deleting a bot leaves the rewards intact.

## Notices and API

The first paid person or server reward sends a DM from camelBot. Later notices sum only paid, unnotified person and
server credits, at most once in 7 days:
regular progress without a DM per use. `users.rewards_notified_at` keeps that interval. Claiming rows and updating
the owner's clock happen together before sending, so a failed DM is logged and never sent twice. With
`users.notify_referrals = false`, rows are marked notified without sending. There is never an email, for the same
reason as referral notices: Discord's OAuth address cannot be used for this. Notice words link to `/free-credits`.

Maker and friend-bot rewards each DM as soon as paid in a round, claim before sending, and respect the same opt-out.
They do not read or move the 7-day clock. Codes never DM: payment marks them notified and weekly sums exclude them.

`GET /api/rewards` requires sign-in. `enabled` is coverage, and `live` uses `FIRST_LIVE_SQL` (a published bot).
`totalCredits` and each kind's `earnedCredits` are credits already paid; `waitingCredits` is all earned but unpaid,
reserved or not. `thisMonth` counts earnings in this UTC month, paid or not; `resetsOn` is the next UTC month's first
day. Servers include the latest 20 names and earning times. `makers` adds credits, cap, thisMonth and earnedCredits;
`friendBots` adds credits, earnedCredits and the latest 20 names and times where this user is the referrer;
`codes` adds earnedCredits. `/api/me` says `rewards: true` when covered. This change
adds the web contract, client, mock and query hook; the page is separate.

## Operations

`scripts/ops.ts rewards [--days 30] [--user <id|name>]`, `/ops/rewards` (operator token), and the ops MCP's `rewards`
tool (not on read tokens) show:

- per UTC day and kind, earned and paid counts and credits, with team accounts apart by `TEAM_SQL`;
- `touches`: rows held now; per signup day, accounts that have published (`new_makers`) and those with a valid touch
  or maker earning (`touched_makers`), with team counts apart. This is a cohort snapshot: publication can add to an
  earlier signup day. Touches expire at 30 days; maker ledger rows preserve rewarded attribution beyond that window,
  but an expired touch that never earned cannot be counted in older reports;
- this month's reservations against the budget, including team accounts;
- waiting rewards and credits, unreserved credits, blocked credits and the oldest earning, team apart;
- top 20 earners this month in each group, with people and server counts;
- with `--user`, that owner's ledger across all time. Person subjects are hashes, not member ids.

`scripts/ops.ts reward block <user> [reason...]` and `reward unblock <user>` write only on the operator's word.
They record `reward_blocked` / `reward_unblocked` ops events with the owner and reason. Unblocking resumes unpaid
grants; uses skipped while blocked are not replayed.

Code operations also require the operator's own words:

- `scripts/ops.ts reward code new <CODE> [--credits 25] [--uses 1000] [--days 14] [--note ...]`
- `scripts/ops.ts reward code list` shows uses against the maximum, expiry, note and disabled time.
- `scripts/ops.ts reward code disable <CODE>` stops new redemptions; already earned credits stay.

Defaults live in `REWARDS.code`. Creation and disabling are recorded atomically as `reward_code_created` and
`reward_code_disabled` ops events. A code cannot be replaced by creating it again.

The watcher's `reward_spike` is a product signal, never an automatic block: reservations above 80% of the monthly
budget, or an owner earning over 1,000 credits in 24 hours. Those are early review points before the budget or one
owner's monthly cap is used up. It does no queries while off. The Money report's `paid.earned_credits` is paid
rewards in the window, outside the team, beside `invite_credits`; neither is a sale.

## Settings

`CREDIT_REWARDS`: `off`, `team` (`OPS_MCP_USERS` and `pw_` owners), or **`on` by default**.
`REWARDS_MONTHLY_CREDITS`: a positive integer, default **1,000,000**. Production sets neither: merging turns it on.
This is deliberate. Off, or outside coverage, the cursor still advances but no new rewards are earned or paid;
existing unpaid rows stay. There is no retrospective earning for uses while off.
