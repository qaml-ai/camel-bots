# Paid credits (Discord Premium Apps and the web)

People buy AI credit for camel-builder and their bots in Discord or on the web. This page is the design. Decided by
the founder on 2026-10-28, with monthly free AI and the Free, Plus and Pro plans since 2026-11-29; the numbers behind
the first decision are in the "Why" section.

## What people get

Since 2026-11-29 free AI comes once a month and there are three plans (`MONTHLY_FREE_TIER`, `TIER_GATES` and
`STRIPE_CHECKOUT` on in production). The numbers live in `src/shared/tiers.ts`, `src/shared/free-tier.ts` and
`src/shared/paywall.ts`; this section says them as people read them, and the sales site's prices come from here.

| | Free | camelBot Plus | camelBot Pro |
|---|---|---|---|
| Price | $0 | $9.99 a month | $19.99 a month |
| AI credits | 100 free AI credits a month | 1,000 credits a month | 2,200 credits a month |
| Live bots (published and not paused) | 1 | 5 | 15 |
| Their own Discord apps | 1 | 5 | 15 |
| Servers per bot | unlimited | unlimited | unlimited |
| Repeating schedules per bot | 3 | 25 | 100 |
| Custom pages per bot | 2 | 10 | 10 |
| Collaborators per bot | none | 1 | 5 |
| Public install links | no | no | yes |
| No "Made with camelAI" line at no charge | no bots | 5 bots | all bots |
| Bot database (storage, traffic) | Standard: 25 MiB | High: 4× the storage, 5× the traffic | Scale: 16× the storage, 20× the traffic |

- **Free AI**: 100 credits each UTC calendar month, one pool for camel-builder and all the person's bots (`ctx.ai`,
  agents, voice calls). It comes back at 00:00 UTC on the 1st, and what is left doesn't roll over. 100 credits are
  about 10 camel-builder messages (`CREDITS_PER_MESSAGE`, 10). Creators get 5 times the free AI, 500 credits a month.
- **Welcome credits**: a new Free account gets 125 credits once, which expire 14 days after they are granted.
- **Plans**: a paid plan's credits replace the free pool; they never add to it. Each month's credits come on the plan's
  renewal date and end with that month. Each month is a camelRun credit lot expiring at its period's end, and camelRun
  takes away what is left of it then (an `expiry` entry). Decided by Miguel on 2026-11-03: plan credits expire, pack
  credits never do.
- **Limits**: a plan's limit stops only something new (another live bot, app, schedule and so on). What people
  already have keeps working, and bots and apps from before the launch are grandfathered. Past a limit, people make room
  (pause a bot, remove an unused app) or upgrade.
- **Packs** (one-time purchases, never expire): 500 credits for $4.99, 1,050 for $9.99, 2,650 for $24.99. Bigger packs
  give more credits per dollar, so no mix of smaller packs beats a bigger one for the same money.
- **Where to buy**: in Discord (camelBot's buy buttons and its store) or on the web at bots.camelai.com, through Stripe
  Checkout (card, Apple Pay, Google Pay, Link or USDC). The prices are the same. Discord's Developer Policy requires
  the same final price anywhere else we sell, so the web is never cheaper.
- **Credits**: spent once the free AI is used up, by camel-builder and every bot of the person who holds them.
- **Earned and invite credits** (founder, 2026-11-10): new grants, including codes, last 30 days from the grant
  (`FREE_CREDIT_DAYS` in `src/shared/rewards.ts`). They are camelRun lots; camelRun posts an `expiry` for what remains.
  The updated Free Credits Terms also allow existing free balances to get one end date, 30 days after
  [the one-off](credits-handoff.md#one-offs) runs.
- **Order of spend**: AI takes the free pool first. Only when that is used does it take from the balance, the
  soonest-expiring lot first (a plan's month, welcome, earned or invite credits), then bought packs last. The one gap
  is calls running at the same moment: while one holds the last of the free pool, another is held against the
  balance, and if the first then costs less than it held, a few credits of free AI stay unspent for later calls. It is
  at most one call's cost. Checked in camelRun's code (`split`, `settleUsage` and `moveLots` in
  src/end-user-credits.ts) and in `ctx.decide`'s fall-through (src/app/ai.ts). Not AI: the 100-credit "Made with
  camelAI" spend takes straight from the balance, the soonest-expiring lot first, with no free amount in front of it.
- **A warning before camel-builder's free AI runs out**: about 4 messages left and no credits, once a UTC day per
  person (`builder_agents.free_low_day`), a footnote on a DM's answer. The web app says it with the bar above the
  message box, below. Only a message: nothing is limited, and the model isn't told.
- **No day's cap** (removed 2026-10-30): credits work as soon as they are bought, until they run out. A busy or
  runaway bot can spend its owner's whole balance in a day: only the balance bounds it.
- **No "Made with camelAI" line** (added 2026-10-28 by the founder): Camel ends every bot's About me with "Made with
  camelAI · bots.camelai.com" (src/shared/made-with.ts). A switch in a bot's Settings takes it off that bot. Plus covers
  up to 5 of the person's bots at no charge while it lasts (when it starts, it takes the line off their bots already
  paid for first, then their live bots in the most servers), and Pro covers all of them. Any other bot costs 100
  credits per 30 days, renewed by itself while the credits are there; when they aren't, or the plan ends, the line
  comes back. It costs us nothing to run, so it is all margin.

Outside the monthly free tier (`MONTHLY_FREE_TIER` off, or `team` for anyone not on the team) the free AI is daily, as
before: 60 credits a UTC day for camel-builder (100 on the first two UTC days) and 45 shared by all the person's bots,
back at midnight UTC.

## Credits, not dollars

GET `/api/credits/today` supplies the shared-balance forecast for the usage rings, credits-low bar and opt-in low-credit DM (Settings > Notifications).
It caches each owner for 30 seconds; `?fresh=1` bypasses and refreshes that cache after a purchase. If only the usage
read fails, balance and pools remain available, with no pace, forecast or low-credit warning.

People read AI as credits everywhere: the test channel's "AI today: 12 of 60 credits", a run's "AI 3 credits", what camel-builder says, the referral rewards. Only the store's prices are in dollars, and the team's dashboard. AI at raw cost reads at what the same AI takes from a balance (`creditsOfCostUsd`, src/shared/paywall.ts: raw cost x 100 x 1.75), so $1 of raw cost reads as 175 credits and a credit always buys the same AI. GPT models cost 0.7 of that while `GPT_CREDIT_MULTIPLIER` is 0.7. The free amounts come from `src/shared/free-tier.ts` and `src/shared/tiers.ts`: 100 credits a month shared by camel-builder and the bots (daily, outside the monthly free tier: builder 60, first two UTC days 100, all bots share 45). Creators get 5 times the free AI.

## Pricing, in camelRun

camelRun's end-user credits do the accounting (camelRun docs/guides/end-user-credits.md; src/app/credits.ts):

| Setting | Value | What it does |
|---|---|---|
| `allowances` | `builder`: 60 credits ($0.342857 raw), `decide:*`: $0.25 raw | `src/shared/free-tier.ts`; builder 100 on the first two UTC days via per-person override, creators 5 times the free AI; decide still uses `DECIDE_DAILY_USD` |
| `sharedAllowances` | `bot:*`: 45 credits ($0.257143 raw) | One pool per person, shared by every bot; never use `*` |
| `markupBps` | 7500 | paid spend is charged at cost +75% |
| `dailyLimit` | `null` | no cap; sent so it clears the old 500 |
| `bucketLimits` | `*` and `decide:*`: 0, `builder` and `bot:*`: $1,000,000, camelRun's highest, in effect none | only camel-builder and bots spend paid credit; triage, self-healing and anything unnamed never do |

The `builder` and `bot:*` allowances above are the daily free AI. Under the monthly free tier, a person's free AI is
one shared allowance instead, `monthly` (`MONTHLY_POOL_KEY` in src/app/local-end-user-credits.ts): 100 credits a UTC
month for camel-builder and every bot together, 5 times that for creators, and none on a paid plan.

`ctx.decide` uses `decide:<bot id>` first, under the same subject as the bot. IDs over 93 characters use
`decide:sha256:<hash>` to fit camelRun's 100-character bucket limit. It never spends paid balance. Once
refused for credit it retries the bot's normal wallet, which can use paid credits. Owner AI allowance overrides
apply only to `bot:*`. Previews and heal replays keep their existing payer. Live bot costs still enter `bot_ai_spend`; preview and heal accounting stays unchanged.

A person's balance is in charged micro-USD, so a credit is 10,000 of them. A pack grants its credits at the pack's
rate; camelBot Plus grants 1,000 credits a month and camelBot Pro 2,200. All used, at the +75% markup, they cost us
$5.71 and $12.57 of AI, or $8.16 and $17.96 if it is all GPT AI while `GPT_CREDIT_MULTIPLIER` is 0.7.

What we keep, after Discord's 6% processing fee and 15% of the rest (about 79% of the price, a point less for tax):

| | Price | Our AI cost if all used | Ours |
|---|---|---|---|
| 500-credit pack | $4.99 | $2.86 | about $1.08 (22%) |
| 1,050-credit pack | $9.99 | $6.00 | about $1.89 (19%) |
| 2,650-credit pack | $24.99 | $15.14 | about $4.60 (18%) |
| camelBot Plus, a month | $9.99 | $5.71 ($8.16 if all GPT) | about $2.18 (22%); about $0.27 lost if all GPT; more for credits left unused |
| camelBot Pro, a month | $19.99 | $12.57 ($17.96 if all GPT) | about $3.22 (16%); about $2.17 lost if all GPT; more for credits left unused |

These are Discord's cuts. A web purchase pays Stripe's fees instead, not worked out here.

Past $1M of Discord sales the cut rises to about 34% (Standard tier): packs then keep about 5–9%, and a fully used plan
loses about 6%. Revisit then.

## How a purchase becomes credit

Discord sends entitlement and subscription events on the shared camel app's gateway, **shard 0 only** (they have no
guild). Grants are idempotent by key in camelRun, so every path below may run any number of times.

- **Pack bought** (`ENTITLEMENT_CREATE`, a consumable SKU): grant its credits (key `discord:<entitlement id>`),
  then consume the entitlement (`POST /applications/{app}/entitlements/{id}/consume`). Discord lets nobody buy the
  same pack again until it is consumed, so consume promptly.
- **Plan started** (`ENTITLEMENT_CREATE`, the subscription SKU) and **each month after** (`SUBSCRIPTION_UPDATE` with a
  later `current_period_start`): if the entitlement is live (not deleted, `ends_at` unset or later), grant the plan's
  month, 1,000 credits for Plus or 2,200 for Pro (key
  `discord-plan:<subscription id>:<period start>`) with `expiresAt` its period's end (31 days from its start if Discord
  gives none): a lot camelRun spends after the day's free AI and before credits that never expire, and expires itself. Discord sends no entitlement event on renewal. A period
  already over when first seen gets nothing: its credits would expire as they came.
- **Plan cancelled** (`SUBSCRIPTION_UPDATE` with status ENDING, 2; Discord's statuses are ACTIVE 0, INACTIVE 1,
  ENDING 2): kept (credit_subscriptions), so the wallet says when the plan ends rather than that it renews. Resumed
  (ACTIVE again), it renews again. Its period over, the wallet has no plan, though the entitlement's end may come later.
- **Plan ended** (`ENTITLEMENT_UPDATE` with `ends_at` passed): its last month ends with its lot (camelRun).
- **Refunded** (`ENTITLEMENT_DELETE`, or an entitlement listed `deleted`): take back what was granted for it (key
  `discord-refund:<entitlement>`), at most the balance (a camelRun refund never takes a balance below zero). What it
  couldn't take was spent already: it is owed. It is recorded (`unrecovered`), logged, and taken with a negative
  adjustment (key `discord-refund-debt:<entitlement>`; camelRun checks no balance for an adjustment), so the balance
  goes below zero and the person's next purchase repays it first. Until then nothing paid can be spent. Discord
  refunds packs never and the plan within 5 days of buying it. A refunded plan's refund names its month's lot
  (camelRun takes it first); a pack's takes credit that never expires first.
- **Spends** ("Made with camelAI" off, 100 credits a month): a camelRun `spend` entry (soonest-expiring credits first, straight from the balance: it is not AI, so no free amount comes before it).
  Before 2026-11-03 they were posted as refunds (`credit_spends.posted_as`); such a key again is taken already.
- **Missed events**: a reconciler on the purchases lease lists our SKUs' entitlements every 5 minutes
  (`GET /applications/{app}/entitlements?sku_ids=…&exclude_deleted=false&after=…`: packs from an id for 31 days ago,
  plans from `after=0`; always with `after`, which lists the oldest first, a page of 100 at a time: without it Discord
  lists the newest first), grants and consumes any pack not done, and for each live plan whose month is over reads the
  person's subscription (`GET /skus/{sku}/subscriptions?user_id=`) to grant a month not yet granted. The gateway path
  is for speed; the reconciler is what makes it right. An event that fails 30 times (about 4 hours) is given up,
  loudly (`purchase_event_abandoned`): the reconciler still grants what Discord lists.
- **Where it runs** (src/app/purchases.ts): the events arrive on a gateway task (production's `camel-bots-gateway`,
  where two tasks may hold shard 0 while a deploy overlaps). It only writes each to `credit_events`, once (two
  copies are one row), so a grant never holds up the gateway or its drain. The node holding the `ops:purchases` lease
  (any node: each has the same camelRun key) handles them within seconds, retries a failure with backoff, and runs
  the reconciler. Before granting anything it checks Discord lists each `CREDIT_SKUS` id with its type (3 for a pack,
  5 for the plan); a wrong one's purchases wait, said loudly, rather than being granted at the wrong amount.

"What is left of a month's plan credits": its lot's `remaining`, as camelRun keeps it.

The buyer is the entitlement's `user_id`: a Discord user id, which is a camelBots account id. Someone without an
account still gets the credit; it is there when they sign in.

Application Test Mode purchases (entitlement type 4) are granted like real ones, and recorded as tests. Only the
app's team can make them.
A team member's purchase outside Test Mode is a real one (type 8) at $0: Discord gives the app's team its products
free. It is granted like any, and the ops tools count it apart from sales (`team` in `purchases` and `money`), by the
team's accounts (OPS_MCP_USERS).

## Where people buy

- **Discord**: premium buttons (`style: 6`, `sku_id`; Discord shows the name and price) for the three packs and the
  plans, in camelBot's replies when camel-builder's free AI is used up, and in the notice to an owner whose bots used
  theirs. A premium button needs a published SKU. Discord's DMs, slash commands and Activities only ever sell through
  Discord.
- **Web**: Buy credits in the account menu opens the in-app paywall, with Plus and Pro, and packs (none on a plan
  limit, which a pack can't lift). With `STRIPE_CHECKOUT` on, each opens Stripe Checkout (card, Apple Pay, Google Pay,
  Link or USDC; src/app/stripe-purchases.ts, web/src/lib/billing.ts), and "Prefer Discord billing?" opens Discord's
  store instead; off, each opens its own product in Discord's store, in a new tab. The dialog checks the balance every 5
  seconds for up to 15 minutes after a buy click, and when the window gets focus. It says when the credits arrive. The
  account menu shows the balance ("Credits: 1,240") and plan. The bot's “Made with camelAI” switch opens it on
  `credits_short`, with Plus first.
- **ChatGPT app**: when camel-builder's AI is used up, links to camelBot's store in Discord,
  `https://discord.com/application-directory/{app}/store`, and to the web app's Credits page.
- **Invites**: while referrals are open to the person, the paywall also offers their invite. The rail's gift and the
  account menu's invite item open it with the invite first. No published bot yet: it says what unlocks an invite.
- **camel-builder** knows the plans, their limits, the free AI and credits (`creditsNote` and `creditsNoteV2` in
  src/api/builder.ts, after its instructions while paid credits are on, made from src/shared/tiers.ts and
  src/shared/free-tier.ts), so it can answer "what do I get?", "why can't I publish another bot?" and "how do I get
  more?", and never promises free AI it can't give.

What each place says when camel-builder's AI is used up (`builderFreeUsed`, with when it comes back from
src/app/ai-back.ts): with monthly free AI, "Your free AI for this month is used up. It comes back on December 1, or
buy credits to keep going."; on a paid plan, "You're out of credits. Your plan's credits renew on December 14, or buy
credits to keep going." (no date when the renewal isn't at hand); with daily free AI, "camel-builder's free AI for
today is used up. It comes back at midnight UTC (in N hours), or buy credits to keep going." Only camelRun's end-user credit
says so: the tenant's monthly cap (a spend limit without an end-user reason, or a service refusal) keeps the daily
limit's or the service's words, with nothing to buy. The web chat's refusal is a 429 `free_ai_used` while paid credits
are on, `builder_limit` as before while off. The chat client doesn't throw for it: it marks the message failed, with the
code. That opens the paywall at most once a UTC day in that browser, and the failed message offers “Get more AI” after
that. A turn the web chat sees stopped for credit says "Your free AI for this month is used up. It comes back on
December 1." (the day in the person's language; on a paid plan, when its credits renew; with daily free AI,
"camel-builder's AI for today is used up. It comes back at midnight UTC."). Only the last message offers “Get more
AI”, when the balance is zero, negative or unread. A live turn that
stops for credit opens the paywall when the balance is zero or negative; loading history never opens it. Once credits
arrive, the dialog offers to send the refused message.

Above the message box, after any LiveBar and before an announcement, a bar says “About 3 messages of this month's
free AI left” at 80% used, counted as they spend, or “You're out of free AI for this month” at 99% or after a refused
send (“today's” and “for today” with daily free AI). Each says when it comes back and has “Get more AI”. The low bar
can be dismissed for that UTC day. Neither shows with credits held or an unread balance. The bars never stop typing.
The paywall's headlines are “Plans & credits” from the menu, “You're out of free AI for this month” when out, and
“You've used most of this month's free AI” when low. Discord's store and Stripe Checkout show the final price and
any tax. With `REFERRALS=on`, the free-AI builder DM and the owner notice DM add:
"Or invite a friend with `/camel invite` and you both get 100 credits."

When the sum of an owner's bots uses the shared pool, the owner gets one notice that UTC day (with monthly free AI,
once a month: "Your free AI for this month is used up."). It excludes
decision spend, follows creator/team pool amounts and the existing quiet periods, and uses different words with
and without credits (docs/operations/owner-notices.md).

If Discord refuses a message's buy buttons (a 4xx, as while a SKU is unpublished), it goes once more without them,
with the store's link in its words: camelBot's DMs and the owner notice's DM are never left unsent.

People buy on a phone in its browser. Discord's Premium App FAQ (read 2026-10-30, last updated about two years ago) says buying works on desktop and in a browser, not in the mobile app. So the web app's store links opening in the phone's browser is what we want, and we don't send phones into the app (PR #586 tried that and was undone). Discord's iOS app doesn't claim `/application-directory/*` links (its apple-app-site-association, read 2026-10-30). Android's file lists no paths, so what Android does with them is unchecked. Nobody here has tried a buy button inside the phone app, and the FAQ suggests it won't sell.

Where a store link ends up (tried 2026-11-01 without buying). On a computer signed in to Discord, `/application-directory/<app>/store/<sku>` redirects to `/discovery/applications/<app>/store/<sku>`: the web app opens on that product with its Buy button, one click from checkout. Signed out, on a computer or in a phone-sized browser (375 wide, Android Chrome's User-Agent), it is the same page, and Buy goes to Discord's login with `redirect_to` back to the product, so a login stands between the click and the price. No step offered the Discord app. A real phone, signed in or out, wasn't tried.

The paywall's events record the kind of browser (`device`, `inApp`) since 2026-11-11; the money tool's `funnel.paywall.by_device` and `by_product` read it, and the product clicked. Discord tells us only about completed purchases, so nothing shows what happens between the click and checkout.

## No "Made with camelAI" line: how it runs

src/app/made-with-off.ts, with the rule Discord's side reads in src/discord/made-with-off.ts (migrations/135).

- **The switch**: `PUT /api/bots/{id}/made-with` (`{ shown }`), and a bot's `madeWith` in one bot's answers (whether
  it shows, why: `plan`, `paid` until a date, `short`, or `shown`; how many bots the plan covers, its cap, and the
  store link). Plus has 5 places. Pro covers all bots. Switching off takes a place (`plan_at`) when one is free.
  Places are taken under a lock per person, only while the plan kept there lasts, so two clicks can't both take the last and
  none is taken after the plan's end; a bot whose spend is under way (kept start under 5 minutes old) takes none, and
  one whose spend's answer was lost longer ago can, keeping its key for a later charge. A click that is the first to
  find the plan started gets its bot the first place. A bot's `madeWith.price` is what off costs now, worked out on
  the server by the same checks the switch makes (so a payment still going through, `why: paying`, shows 100 until
  it's older, not "free"); the page shows it and sends it back (`expect`: 0 or 100); if
  off costs otherwise now (the plan started or ended, or another tab took the last place), nothing is charged or
  changed: 409 `price_changed`, whose words say the price now, and the page reads the bot again. Otherwise off spends 100
  credits at once with the key `made-with:<bot>:<period start>`; too few is 402 `credits_short`, nothing taken. The
  period's start is kept before the spend, so a retry or a second click spends the same key, with the same words
  (they name the bot by its id: camelRun refuses a key used again with other words, so a rename must not change
  them). The 30 days run from that start, or from when the spend's answer is recorded if later: a spend that got no
  answer and is asked again days later pays for 30 days from then. On frees its place in the plan.
- **camel-builder** (`set_made_with`, an approved tool, src/api/builder.ts): the same for the bot's owner. Its card
  shows the price `list_bots` gave (`madeWith.price`) and sends it as `expect`, so a changed price charges nothing and
  needs a new card. Off is refused for a bot on Camel's app with no look (`needsLook`): its servers show camelBot's own
  About me, line and all. A typed yes counts only in the card's direction (src/shared/card-answers.ts).
- **Renewal**: a round every 5 minutes on the `credits:made-with` lease renews each switched-off bot 30 minutes before
  its period ends: nothing while the plan covers it (or has a free place, which it takes), else the next 30 days from
  the end of this one. Too few, and it's switched back on and its Settings say so. Only clicks and these renewals
  charge, and a renewal pays only for a bot still due, decided in the statement that keeps its period's start: a
  stale list, two rounds, or a plan's end found mid-round never pay twice. A place the plan no longer backs is let go
  there (no paid days left: the line comes back, free). A refused renewal switches the bot back on only if it still
  needs that period: a click that paid meanwhile keeps its days.
  After five minutes without a payment result, the round looks up the original spend key. A recorded debit pays for the period. A missing debit clears the pending payment. Accepting an ownership transfer waits for that marker to clear. Paid days stay with the bot. Renewal from the recipient’s credits starts only if they switch the line off themselves.
- **The plan starts** (the wallet had no plan and now has one; never at a month's renewal, so a bot switched back on
  stays on): Plus's 5 places go first to bots switched off and paid for (the longest off first; their paid days stay),
  then to live bots that still show the line (a look on Camel's app, or an own app), the ones in the most servers
  first and the newest on a tie. **It ends**: a bot it covered with paid days left keeps them and renews from credits
  at their end; one without gets the line back. A start or end is kept with its places in one transaction, under the
  person's lock: a start that failed to fill them isn't kept, so the next read finds it again.
- **The plan** is read from the wallet when a bot's page loads, once a day for everyone with a bot whose About me shows
  (a look on Camel's app, or an own app), and again once its renewal or end date has passed. `refreshOwner(owner)` reads
  it at once: the code that grants or ends a plan can call it, so its bots lose the line the moment the plan starts.
  The wallet is read before the lock, and its answer counts only if no read that started later was kept already
  (`checked_at` is when a read started): a slow "plan" can't undo a newer "ended", nor the reverse.
- **Applying** re-sends what Discord shows: the bot's servers on Camel's app are queued (ServerProfiles), and an own
  app's About me is sent at once, or each round until its token works again. It runs whatever happened before it (a
  click that was short still sends the bots a plan's start it found changed).

## Switching it on

This records the October 2026 launch. For updates to the current `CREDIT_SKUS`, use
[`cloudflare-worker/wrangler.jsonc`](../cloudflare-worker/wrangler.jsonc) and the [Deploy workflow](../.github/workflows/deploy.yml).

Everything is off until `CREDIT_SKUS` is set, so the code can merge and deploy first:

1. Create the four SKUs in the Developer Portal, unpublished. Each description says what it gives (Discord's
   Monetization Terms require it): the credits, and for the plan that its credits end with the month.
   | SKU | Type | Price | Name | Description |
   |---|---|---|---|---|
   | `pack500` | consumable | $4.99 | 500 credits | 500 credits for AI past your free monthly amount, or to take "Made with camelAI" off a bot (100 a month). They never expire. |
   | `pack1000` | consumable | $9.99 | 1,050 credits | 1,050 credits for AI past your free monthly amount, or to take "Made with camelAI" off a bot (100 a month). They never expire. |
   | `pack2500` | consumable | $24.99 | 2,650 credits | 2,650 credits for AI past your free monthly amount, or to take "Made with camelAI" off a bot (100 a month). They never expire. |
   | `plan` | user subscription | $9.99 a month | camelBot Plus | 1,000 monthly AI credits, up to 5 live bots, up to 5 custom Discord apps, unlimited servers per bot, High bot capacity, and no "Made with camelAI" on up to 5 bots. Credits end with the month. |
   | `pro` | user subscription, in Plus's subscription group | $19.99 a month | camelBot Pro | 2,200 monthly AI credits, up to 15 live bots, up to 15 custom Discord apps, unlimited servers, Scale bot capacity, up to 5 collaborators per bot, and no "Made with camelAI" on all bots. Credits end with the month. |

   The `plan` and `pro` rows are the descriptions since the plans launch of 2026-11-29 (Plus gave 1,250 credits a
   month before it). [stripe-and-discord-pro-setup-for-gpt.txt](operations/stripe-and-discord-pro-setup-for-gpt.txt)
   has the Pro SKU's setup and the Stripe products.

   `CREDIT_SKUS` then names them: `pack500:<id>,pack1000:<id>,pack2500:<id>,plan:<id>` (the plan's type-5 SKU, not
   the subscription group Discord makes beside it). They exist (unpublished) on the camelBot app
   1556800379226951682, so the value to set is
   `CREDIT_SKUS=pack500:1565112043063746720,pack1000:1565112331611021502,pack2500:1565112515149570258,plan:1565112639636373534`.
2. Merge and deploy. With `CREDIT_SKUS` unset nothing changes for anyone.
3. **Credits on** (2026-10-29): the ECS rollout set `CREDIT_SKUS` before the free amounts dropped, so the team
   could buy for real first. The free amounts were $50 of camel-builder and $5 a bot at the time.
4. Publish the four SKUs, then add them to the store on the Developer Portal's Manage Store page
   (`/developers/applications/<app>/storefront/`): it takes published SKUs only ("Publish SKUs to add to store"). Their
   store images: 680x240 for the packs, 250x250 for camelBot Plus. Discord shows no unpublished SKU anywhere a buyer
   can reach, Application Test Mode included, so testing waits for this.
5. Test with Application Test Mode (Discord's settings, Developer): the team buys each pack (free in test mode) and
   camelBot Plus (free to the app's team: a live subscription that renews until cancelled). Check grants, consumes,
   the balance and plan in the account menu, Plus's 5 places in a bot's Settings, and the `purchases` ops tool.
   Done 2026-10-29, after the apply that set `CREDIT_SKUS` (task definitions 520): each pack landed in the balance
   within seconds and was consumed (`unconsumed` 0). Plus granted 1,250 (its amount then) and showed in the account
   menu. The original 3 places took the line off for free. A 4th bot cost 100 credits (from the plan's credits first),
   and a page's stale price was refused with 409 `price_changed`. The team's Plus is a $0 live subscription that renews
   monthly: the `purchases` tool counts it as a plan start with $9.99 gross, the price Discord lists, not what was paid.
6. **Free amounts down**: both free allowances went to $1, so people past the free amounts saw buy buttons.
   Code constants replaced the old Terraform defaults on 2026-11-10.

Owners the team gave their own bot budget (`scripts/ops.ts budget`) keep it.

## Why (data, 2026-10-28)

- camel-builder costs about 4.6¢ a message, the same for heavy and light users. A first bot costs about $0.80 of
  builder AI; the median person who ships spends about $0.32 in all.
- People who never ship cost almost nothing: 279 people, a median of 1 message, about $24 in three weeks.
- The old free amounts ($50 a day of camel-builder, $5 a bot) were never reached by anyone in camel-builder; the top
  spender averaged under $3 a day. At $1 a day about 5.5% of builders go past it on an average day.
- Voice calls are about half the AI bill (about 22¢ a minute of speech heard); 13 voice bots used their whole $5
  day in one 24 hours. Most of the AI spent past the new free amounts is voice.
- Plus originally covered 3 bots. At the time, 92% of owners with live bots had 3 or fewer. Bots in 3 or more servers
  were 7% of bots but reached 38% of people that week. The Plus cap was later raised to 5 bots.

## Plan-lots migration (2026-11-03, done)

The three Plus months granted before lots were marked as camelRun lots (`POST /v1/end-users/{id}/lots`), each balance
unchanged, by a one-off `scripts/ops.ts plan-lots` (removed after, with camel-bots' own reconstruction of what was left
of a month from per-day paid spend, `paid_before`).
