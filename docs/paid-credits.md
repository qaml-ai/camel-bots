# Paid credits (Discord Premium Apps)

People buy AI credit for camel-builder and their bots inside Discord. This page is the design. Decided by the
founder on 2026-10-28; the numbers behind it are in the "Why" section.

## What people get

- **Free, every UTC day**: $1 of camel-builder AI (about 20 messages) and $1 of AI for each bot (`ctx.ai`, agents,
  voice calls; about 5 minutes of a voice call). Free spend comes first.
- **Credits**: 1 credit = 1 US cent of what we charge. Spent once a free amount is used up, by camel-builder and by
  every bot of the person who holds them. A camel-builder message is about 8 credits.
- **Packs** (Discord consumables, never expire): 500 credits for $4.99, 1,000 for $9.99, 2,500 for $24.99.
- **Plan** (Discord user subscription, monthly): 1,250 credits each month for $9.99, 25% more than the $9.99 pack.
  Plan credits are spent before pack credits and end with the month: what is left of them when the next month's
  credits come (or the plan ends) is taken away.
- **A day's cap**: at most 500 credits of paid spend a person a UTC day, so a runaway bot can't empty a balance.
- **No "Made with camelAI" line** (added 2026-10-28 by the founder): Camel ends every bot's About me with "Made with
  camelAI · bots.camelai.com" (src/shared/made-with.ts). With the plan, none of the person's bots has it while the
  plan lasts. Without it, a switch in a bot's Settings takes the line off that bot for 100 credits per 30 days,
  renewed by itself while the credits are there; when they aren't, or the plan ends, the line comes back. It costs us
  nothing to run, so it is all margin.

Payments are Discord's only (docs: the founder's Discord-only decision of 2026-10-19). Discord's Developer Policy
requires the same final price anywhere else we sell, so a web checkout added later must not be cheaper.

## Pricing, in camelRun

camelRun's end-user credits do the accounting (camelRun docs/guides/end-user-credits.md; src/app/credits.ts):

| Setting | Value | What it does |
|---|---|---|
| `allowances` | `builder`: $1, `bot:*`: $1 (raw cost) | the free amounts (`BUILDER_DAILY_USD`, `AI_DAILY_USD`) |
| `markupBps` | 7500 | paid spend is charged at cost +75% |
| `dailyLimit` | $5 charged | the day's cap (500 credits) |
| `bucketLimits` | `*`: 0, `builder` and `bot:*`: the day's cap | only camel-builder and bots spend paid credit; triage, self-healing and anything unnamed never do |

A person's balance is in charged micro-USD, so a credit is 10,000 of them. A pack grants its credits at the pack's
rate; the plan grants 1,250 credits, which at the +75% markup cost us $7.14 (cost +40% against its $9.99).

What we keep, after Discord's 6% processing fee and 15% of the rest (about 79% of the price, a point less for tax):

| | Price | Our AI cost if all used | Ours |
|---|---|---|---|
| 500-credit pack | $4.99 | $2.86 | about $1.09 (22%) |
| 1,000-credit pack | $9.99 | $5.71 | about $2.18 (22%) |
| 2,500-credit pack | $24.99 | $14.29 | about $5.46 (22%) |
| Plan, a month | $9.99 | $7.14 | about $0.75 (8%), more for credits left unused |

Past $1M of Discord sales the cut rises to about 34% (Standard tier): packs then keep about 8%, and a fully used plan
loses about 6%. Revisit then.

## How a purchase becomes credit

Discord sends entitlement and subscription events on the shared camel app's gateway, **shard 0 only** (they have no
guild). Grants are idempotent by key in camelRun, so every path below may run any number of times.

- **Pack bought** (`ENTITLEMENT_CREATE`, a consumable SKU): grant its credits (key `discord:<entitlement id>`),
  then consume the entitlement (`POST /applications/{app}/entitlements/{id}/consume`). Discord lets nobody buy the
  same pack again until it is consumed, so consume promptly.
- **Plan started** (`ENTITLEMENT_CREATE`, the subscription SKU) and **each month after** (`SUBSCRIPTION_UPDATE` with a
  later `current_period_start`): if the entitlement is live (not deleted, `ends_at` unset or later), take away what is
  left of the previous month's plan credits, then grant 1,250 (key `discord-plan:<subscription id>:<period start>`).
  Discord sends no entitlement event on renewal.
- **Plan ended** (`ENTITLEMENT_UPDATE` with `ends_at` passed): take away what is left of the last month's credits.
- **Refunded** (`ENTITLEMENT_DELETE`, or an entitlement listed `deleted`): take back what was granted for it, at most
  the balance (camelRun refunds never take a balance below zero; the rest is logged). Discord refunds packs never
  and the plan within 5 days of buying it.
- **Missed events**: a reconciler on the watcher's lease lists our SKUs' entitlements every few minutes
  (`GET /applications/{app}/entitlements?sku_ids=…&exclude_deleted=false`), grants and consumes any pack not done,
  and for each live plan reads the person's subscription (`GET /skus/{sku}/subscriptions?user_id=`) to grant a month
  not yet granted. The gateway path is for speed; the reconciler is what makes it right.

"What is left of a month's plan credits": plan credits are spent first, so it is the month's grant less the paid
spend since it (camelRun's per-day `paidCharged`, from the grant's UTC day), never below 0 nor above the balance.

The buyer is the entitlement's `user_id`: a Discord user id, which is a camelBots account id. Someone without an
account still gets the credit; it is there when they sign in.

Application Test Mode purchases (entitlement type 4) are granted like real ones, and recorded as tests. Only the
app's team can make them.

## Where people buy

- **Discord**: premium buttons (`style: 6`, `sku_id`; Discord shows the name and price) for the three packs and the
  plan, in camelBot's replies when camel-builder's free day is used up, and in the notice to an owner whose bot used
  its free day. A premium button needs a published SKU.
- **Web and the ChatGPT app**: a link to the store page, `https://discord.com/application-directory/{app}/store`. The
  web app shows the balance ("Credits: 1,240") and plan in the account menu.
- **camel-builder** knows the free amounts and credits (docs/builder.md), so it can answer "how do I get more?" and
  never promises free AI it can't give.

Discord does not sell Premium Apps on mobile yet: a person on a phone sees the buttons but may need a desktop to buy.

## No "Made with camelAI" line: how it runs

src/app/made-with-off.ts, with the rule Discord's side reads in src/discord/made-with-off.ts (migrations/135).

- **The switch**: `PUT /api/bots/{id}/made-with` (`{ shown }`), and a bot's `madeWith` in one bot's answers (whether
  it shows, why: `plan`, `paid` until a date, `short`, or `shown`, and the store link). Off without the plan spends 100
  credits at once with the key `made-with:<bot>:<period start>`; too few is 402 `credits_short`, nothing taken. The
  period's start is kept before the spend, so a retry or a second click spends the same key.
- **Renewal**: a round every 5 minutes on the `credits:made-with` lease renews each switched-off bot 30 minutes before
  its period ends: nothing with the plan, else the next 30 days from the end of this one. Too few, and it's switched
  back on and its Settings say so.
- **The plan** is read from the wallet when a bot's page loads, once a day for everyone with a bot whose About me shows
  (a look on Camel's app, or an own app), and again once its renewal or end date has passed. `refreshOwner(owner)` reads
  it at once: the code that grants or ends a plan can call it, so the line goes the moment the plan starts.
- **Applying** re-sends what Discord shows: the bot's servers on Camel's app are queued (ServerProfiles), and an own
  app's About me is sent at once, or each round until its token works again.

## Switching it on

Everything is off until `CREDIT_SKUS` is set, so the code can merge and deploy first:

1. Create the four SKUs in the Developer Portal, unpublished. Each description says what it gives (Discord's
   Monetization Terms require it): the credits, and for the plan that its credits end with the month.
   | SKU | Type | Price | Name | Description |
   |---|---|---|---|---|
   | `pack500` | consumable | $4.99 | 500 credits | 500 credits for AI past your free daily amount, or to take "Made with camelAI" off a bot (100 a month). They never expire. |
   | `pack1000` | consumable | $9.99 | 1,000 credits | 1,000 credits for AI past your free daily amount, or to take "Made with camelAI" off a bot (100 a month). They never expire. |
   | `pack2500` | consumable | $24.99 | 2,500 credits | 2,500 credits for AI past your free daily amount, or to take "Made with camelAI" off a bot (100 a month). They never expire. |
   | `plan` | user subscription | $9.99 a month | camelBot Plus | 1,250 credits every month, and no "Made with camelAI" on your bots. Plan credits are used first and end with the month. |

   `CREDIT_SKUS` then names them: `pack500:<id>,pack1000:<id>,pack2500:<id>,plan:<id>` (the plan's type-5 SKU, not
   the subscription group Discord makes beside it).
2. Merge and deploy. With `CREDIT_SKUS` unset nothing changes for anyone.
3. Test with Application Test Mode (the team buys each pack and the plan; check grants, consumes, the balance).
4. One Terraform apply (`infra/apply.sh`) sets `CREDIT_SKUS`, `BUILDER_DAILY_USD=1` and `AI_DAILY_USD=1` together:
   the free amounts drop the moment people can buy.
5. Publish the SKUs.

Owners the team gave their own bot budget (`scripts/ops.ts budget`) keep it.

## Why (data, 2026-10-28)

- camel-builder costs about 4.6¢ a message, the same for heavy and light users. A first bot costs about $0.80 of
  builder AI; the median person who ships spends about $0.32 in all.
- People who never ship cost almost nothing: 279 people, a median of 1 message, about $24 in three weeks.
- The old free amounts ($50 a day of camel-builder, $5 a bot) were never reached by anyone in camel-builder; the top
  spender averaged under $3 a day. At $1 a day about 5.5% of builders go past it on an average day.
- Voice calls are about half the AI bill (about 22¢ a minute of speech heard); 13 voice bots used their whole $5
  day in one 24 hours. Most of the AI spent past the new free amounts is voice.
