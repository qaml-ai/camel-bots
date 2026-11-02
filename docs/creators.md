# Creator program

People who post videos about camelBot can apply for a creator account: higher free AI limits, for as long as their
videos bring in new makers. Most people here can't pay. This trades AI for growth, and only keeps paying while the
growth shows up. The code is `src/app/creators.ts`, the numbers and DMs `src/shared/creators.ts`.

## How it works

1. **The offer.** Someone with a published bot and at least 3 active days (`user_days`: their first day and two returns)
   sees it. On 2026-11-02, 444 people qualified and about 25% of a sign-up week got there, so about 200 more a week.
2. **Applying.** `/creators` asks for a social profile link, a link to one video already posted, a code they pick and an
   agreement to say the video is sponsored. There is no follower minimum.
3. **Review.** The team approves or declines on `/ops` (Creators tab) or with `scripts/ops.ts creator`. Each application
   emails the team. Nothing is approved by itself: approvals are what bound the program's cost.
4. **Limits.** While a creator's limits run, they get $5 of free AI a UTC day (875 credits) for camel-builder and $5 for
   each bot, 5× everyone's $1.
5. **The clock.** Limits run 30 days from approval. Each new maker adds 30 days, at most 90 days ahead. With no makers
   the limits end by themselves, and a DM warns 7 days before. Nobody is cut off by hand.
6. **Coming back.** The code keeps working after limits end. The next maker turns them on again, with no new application.
   Only `creator remove` stops a code.

A **maker** is a new account whose referral (`referrals`, not void, claimed at or after the creator's `applied_at`) names
this creator and who owns a bot with a published version. Their Discord account must be at least 7 days old when they
claimed: snowflake time, as `oldEnough` in rewards.ts. Too new is recorded once with `counted = false` and never counts.
Both a creator's code and their old invite link count: everything reads `referrals.referrer`.

## Codes

A creator picks a code: 3 to 20 letters and digits, upper-cased, not reserved (`RESERVED_CREATOR_CODES`), not in use by
anyone in `creators.code`, `referral_codes.code` or `reward_codes.code`. It works only while `status = 'approved'`. It
reaches a viewer two ways, because small creators often have no clickable link: TikTok gives bio links at about 1,000
followers or to business accounts.

- **A link**, `/r/<code>`, the same page and sign-in as an invite. It sets `signup_ref = 'creator'`.
- **Typed**, in the free credits page's code box (`POST /api/rewards/redeem`). It works for 14 days after the account was
  made, once, on an account with no referral. It is a normal referral claim from there.

The viewer gets the invite's 100 credits. The creator keeps the normal invite rewards: 100 per sign-up (10 a month) and
50 per published bot (no cap). Otherwise their old invite link would pay better than their code. Their `/api/referrals`
link becomes the code's. The old link still works.

## What it costs and what limits it

| Limit | Value | Why this number |
|---|---|---|
| Who sees the offer | 3 active days and a published bot | Founder's "come back more than once". 444 people on 2026-11-02 |
| Creator free AI | $5 a day for camel-builder, $5 for each bot | 5× is felt at once and rarely reached. With $50 and $5 limits, the heaviest person in 14 days used $39 in all ($2.80 a day) |
| Start, per maker, furthest ahead | 30, 30, 90 days | One maker a month keeps it. A 5,000-view video is roughly 1 to 4 makers, 1,000 views under 1. A viral video can't bank years |
| Typing a code | 14 days after sign-up | Typed codes are for new accounts |
| Makers count | Discord account 7+ days old | As rewards.ts: a small barrier to alts, silent |
| Number of creators | None | Approvals are the control. The Creators tab shows AI spent and cost per maker |

Credits use the existing budgets: viewers and invite rewards the 1,000,000-credit referral budget, published-bot rewards
the 1,000,000-credit rewards budget. Past those they wait for the next month.

Expected cost is about $10 to $60 a creator a month, what they'd use with the limit out of the way. The most one can cost
is $150 a month for camel-builder plus $150 per bot used to its limit every day. Read the tab's `usd_per_maker` after a
month: it is the number to compare.

## Where people see it

Only people who qualify see any of it, and nothing here adds a step for anyone else.

- A card on `/free-credits`, after the invite. It also shows a creator their code and date.
- One line in the paywall, in place of "your bots can earn credits". The paywall opens when someone runs out, which is
  when higher limits matter.
- One announcement above the chat (`creator-2026-11`, ending 2027-03-01), until they apply or close it. It goes before
  the invite announcement: anyone who qualifies has seen that one for days. One bar shows at a time, as always.
- camel-builder knows of it and mentions it only if they ask about making videos or promoting camelBot. It is told not
  to bring it up.

There is no mass DM. DMs go to applicants and creators only: approved, declined, a new maker, ending, ended and removed.
Ending, ended and maker respect "Free credit updates" (`users.notify_referrals`); decisions always send.

## Disclosure

Credits are payment: the [FTC's endorsement rules](https://www.ftc.gov/business-guidance/resources/ftcs-endorsement-guides-what-people-are-asking)
count anything of value. So the form asks them to agree to say the video is sponsored, the page says how, and
`creators.disclosure_agreed_at` records it. The Free Credits Terms on the sales site cover the program.

## States

| `status` | `active_until` | What `/api/creators/me` says |
|---|---|---|
| no row, not qualified | | `locked` |
| no row, qualified | | `offer` |
| `pending` | null | `pending` |
| `declined` | null | `declined`: can apply again, with `declineReason` |
| `approved` | future | `approved` |
| `approved` | past | `ended` |
| `removed` | | `removed`: the code stops; can't apply again |

`limits_on` says whether the last confirmed allowance post was for an active creator. `limits_dirty` is committed
before each post; after success, the transaction updates `limits_on` and clears `limits_dirty`, so a lost answer
leaves a retry mark. A round (every 15 minutes, lease `credits:creators`) posts anyone marked dirty or whose
`limits_on` differs from `status = 'approved' and active_until > now()`.
`EndUserCredits.applyAllowances(owner)` is the one place a person's allowances are written. It reads `users.ai_daily_usd`
and the creator row and sends both buckets, so a team-set budget above $5 stays and one below it waits underneath.

## Operations

`scripts/ops.ts creators`, `/ops/creators`, the ops MCP's `creators` tool and the `/ops` Creators tab (not on read
tokens) show pending applications and every creator: code, date, link views, sign-ups, sign-ups who messaged, makers, AI
spent in 30 days, and `idle_friends` at 5 or more sign-ups most of whom never messaged. The summary has the totals and
`usd_per_maker`.

Writes, on the operator's word only, each an ops event with the author:

- `scripts/ops.ts creator approve <user> [--code CODE]`
- `scripts/ops.ts creator decline <user> [--reason not_about_camelbot|not_found|other]`
- `scripts/ops.ts creator extend <user> <days>`: past the 90 days if they say so, for a video that clearly worked with
  nobody using the code
- `scripts/ops.ts creator remove <user> [reason...]`

The operator API writes at `POST /ops/creators` with `{ user, action, author, code?, reason?, days? }` and the operator token.
`user` is an id or unambiguous name. The web uses `POST /api/ops/creators/:user` with `{ action, code?, reason?, days? }`;
it requires a team session and takes the author from it. Actions are `approve`, `decline`, `remove` and `extend`.
Both return the creator's current account shape. Reads are `GET /ops/creators` and `GET /api/ops/creators` (team only).

Codes share a transaction lock with referral and reward code creation, so simultaneous claims across tables cannot
reuse one. The code's unique index settles concurrent creator applications. A typed code works before the exact
14-day anniversary; from that instant it answers `code_new_accounts`.

## Settings

`CREATORS`: `off`, `team` (`OPS_MCP_USERS` and `pw_` owners), or **`on` by default**. Production sets nothing: merging
turns it on. Nobody gets higher limits until the team approves them. Off, the page and offer are hidden, and existing
limits stay until a round runs with it on.
