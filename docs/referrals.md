# Referral credits

When someone makes a new camelBot account through a person's referral link and sends their first message to
camel-builder, both get 25 credits ($0.25 of charged usage). Credits use the same camelRun balance as purchases (one credit is one charged cent) and have no cash value.
From the founder’s decision on 2026-11-10, new grants last 30 days from when they are granted (`FREE_CREDIT_DAYS` in
`src/shared/rewards.ts`), including those that waited for budget. Each is a camelRun lot with `expiresAt`; camelRun
spends the soonest-expiring lots first and posts an `expiry` for what remains. The updated Free Credits Terms also
allow existing free balances to get one end date, 30 days after [the one-off](credits-handoff.md#one-offs) runs.
Bought packs never expire; Plus months are unchanged. The code is `src/app/referrals.ts`; the records are `referral_codes` and `referrals`. Anti-farming beyond
the limits below is deliberately left out until abuse shows up: the report below is how we'd notice.

On **2026-11-10**, the founder approved 25 credits per side (`REFERRAL_CREDITS` in `src/shared/referral-copy.ts`)
when the friend first messages camel-builder, with another 25 each when the friend publishes their first bot
([earned credits](rewards.md), even on a capped referral; voiding a referral does not take that back).
Each claim saves its amount in `referrals.credits`: existing qualified or granted promises keep their old amounts
(500 or 100). Grants, refunds, notices, summaries and budget sums use that saved amount.

## Where people see it

The invite is the first section of `/free-credits` ([earned credits](rewards.md), "Where people see it"), which has the
ready message and copy button (a share sheet on phones that support it), the bare link and the friends list. `/referrals`
redirects there. The paywall also offers the invite beside buying credits, with one line and a link to the page.

The chat's invite announcement comes before the voice announcement, for people with a live bot and referrals open,
until 2027-01-01 UTC. Its “Get my link” closes the announcement and opens the paywall with the invite first. LiveBar and
usage bars take priority. With `REFERRALS=on`, the free-AI builder DM and owner notice DM also name `/camel invite`.

`POST /api/me/paywall` records shown, buy and invite actions with their trigger, optional product and the kind of
browser (`device`, `inApp`). The money report counts people shown the paywall, buy clicks, invites, and purchases
within 7 days after their first shown event in the last 14 days. It also counts events by trigger, and people by
device and by product clicked. The team is left out.

## Links and claims

Only someone with a published bot gets a link (`/r/<code>`, from `/referrals` on the web or `/camel invite`). Codes
are eight random characters, case insensitive, one per person; a disabled code (`referral_codes.disabled_at`) stops
working.

A pasted `/r/<code>` link unfurls with the inviter's name and the 25 credits only while the code would pay (the same
rule as the page, `src/app/invite-preview.ts`); otherwise it gets the generic preview, as it does past 30 lookups a
minute from one client.

A friend signs in through `/auth/discord?referral=<code>` (the `/r/<code>` page's button); the code rides the sign-in
(`oauth_states.referral_code`) and the account it makes gets `signup_ref = 'referral'`. The claim is made as the
sign-in is saved (`Auth.save`) and is refused (an ops event `referral_refused` with the reason) when:

- the account isn't new: only the sign-in that made it, or an account camelBot made in Discord (a DM or
  `/camel create`) under 24 hours ago with no earlier web session (`existing_account`);
- the friend already has a referral: one per account, ever (`existing_account`);
- the code is unknown or disabled (`unknown_code`), or its owner has no published bot now (`referrer_not_live`);
- it's their own (`self`), or the friend's verified email is the referrer's (`same_email`: lowercased, `+tags`
  dropped, Gmail's dots ignored).

A claim never fails the sign-in.

## Paying, the cap and the budget

A claim starts `pending`. The friend's first accepted builder message (web, Discord DM or ChatGPT app) calls
`Referrals.qualify(friend)` from `Builder.counted`, setting `qualified_by='message'` and `qualified_at`. Both sides
are then paid, the friend's first. Automated heal turns never qualify. A creator code used after the person already
messaged qualifies at once. The cheap check uses `builder_daily` or recent `builder_sends`; no camelRun read is needed:

- **Per-referrer cap**: 10 referrer rewards a UTC month. The 11th and later that month are `capped` and never paid,
  then or later. The friend is still paid.
- **Program budget**: `REFERRALS_MONTHLY_USD` (default 10000, i.e. 1,000,000 credits) a UTC month, both sides counted.
  A side that doesn't fit waits and is paid in a later month, oldest claim first (a new claim never jumps the queue).

Each side is reserved (`friend_month` / `referrer_month`) under one global advisory lock and the row's lock before
camelRun is asked, so retries and two nodes never spend the cap or the budget twice. The grant's key is
`referral:<friend>:friend` or `referral:<friend>:referrer`: posting it again gives nothing more. The round (every
15 minutes, lease `credits:referrals`) first qualifies pending claims whose friends have messaged, then retries reserved sides whose grant failed and pays what waited for budget.

| State | Meaning |
|---|---|
| `pending` | Waiting for the friend's first builder message; neither side reserved or paid |
| `qualified` | Messaged, or qualified under the previous rules; the referrer's grant has not finished |
| `granted` | The referrer was paid |
| `capped` | Past the referrer's 10 this month; never paid |
| `void` | Voided by the team |

`expired`, `friend_deferred` and `signals` remain from the first design. Existing `qualified_by` values stay; the check
constraint also accepts `message`. The friend's welcome explains the first-message step while pending, and the
referrer's list shows that friend as waiting.

## Reward notices

After a round pays a referrer, they get a DM from camelBot unless they turned "Referral updates" off
(`users.notify_referrals`). Never an email: the address we have is Discord's (OAuth) unless they added their own, and
Discord's Developer Policy bars contacting people off Discord with it for a notice like this. Each referral's notice is claimed first
(`referrer_notified_at`), so it's sent at most once. Capped referrals send nothing; the 10th says the month is full.

## Voiding

`scripts/ops.ts referral void <friend> [reason...]` (a write: only on the operator's word) marks the referral `void`,
then for each side reserved re-posts its grant (idempotent: covers a grant interrupted before it was recorded) and
takes it back with `referral-void:<friend>:<side>`, naming `referral:<friend>:<side>` as the lot to take first, at most
what the balance holds: never a debt. A missing or exhausted lot is accepted; any remainder follows camelRun’s normal
refund order (credit that never expires, then the other lots). A zero refund is
final, so a later purchase is never taken. Run it again to finish a void that failed partway.

## Operations

`scripts/ops.ts referrals [--days 30] [--user <id|name>]`, `/ops/referrals` (operator token) and the ops MCP's
`referrals` tool (not on read tokens, like `money`):

- per UTC day: codes, claims, refusals by reason, friend and referrer grants, capped, void, credits granted and
  refunded; team pairs (either side on `TEAM_SQL`) apart;
- the referred accounts of those days that never messaged camel-builder and never published a bot, and their share:
  real friends mostly do one, farmed accounts mostly neither;
- this month's reserved credits against the budget, and how many sides wait for it;
- the top 20 referrers this month, with their friends' never-messaged and never-published counts, flagged
  `idle_friends` at 5 or more friends most of whom never messaged camel-builder;
- with `--user`, one person's referrals both ways.

The watcher's `referral_spike` (a product signal, never blocking) opens when a referrer has more than 10 claims in
24 hours or the month's reservations pass 80% of the budget. It runs no queries while `REFERRALS` is off.

## Settings and rollout

`REFERRALS`: `off` (default), `team` (referrers on `OPS_MCP_USERS` and `pw_` accounts) or `on`. Coverage is decided
on the referrer. Off, the pages, menu item and `/camel invite` are hidden and nothing is paid; a claim through a link
someone already has is still recorded and paid once covered. `/camel invite` is registered only at `on`.

Production already uses `REFERRALS=on`. The 2026-11-10 amount and first-message qualification are code changes,
for everyone on deploy; no test rollout or infra apply is needed. A newly claimed link shows pending until the
friend messages camel-builder, then each side gets 25 credits, subject to the existing cap and budget.
