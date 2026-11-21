# Economy

A server's own money. Members earn coins for showing up (a daily with a streak), working shifts and chatting. They
spend them in a shop staff fill with roles, temporary roles and items, send them to each other, and play a small casino
with stated odds. Every coin that moves leaves a record, so anyone can see where their coins went. Coins are for fun
only: never bought with money, never cashed out.

Module id `economy`, command group `coins`, tables `economy_…`, customIds `economy:…`, forms `economy-…`. Tier 2.

## 1. Who it's for

**What people build.** 141 of 1,721 published bots (8%) include an economy. It is the main job of 60 of them; most of
the rest are all-in-one bots where the economy sits beside tickets (49), games (48), moderation (32), a store (31),
leveling (20) or giveaways (20). 75 of the 141 were used by people other than their owner in the last week (1,462
people). Economy bots keep people best of any kind we see: 86% are still used in their second week (a small sample).

What they ask for, by share of the 141: coins (53%), a shop (35%), role rewards (20%), gambling (16%), trading (13%),
jobs (10%) and a leaderboard (9%). Under those, the summaries keep coming back to: salaries paid by role ("income
roles", "role-based salaries"), temporary and color roles in the shop, coin games, drops and event currencies
(Halloween candy, tacos, star dust), city and police roleplay jobs, and pets and collectibles. Themes: Roblox (23),
fantasy (12), food (11), Minecraft (9), police roleplay (7).

Gambling is asked for as a genre, not by game: across all 1,721 summaries roulette is named 6 times, slots once and
blackjack never. Trading shows up in 8 economy summaries, and nearly always beside pets, fish, eggs or cards, which is
the collecting template's ground.

Two warnings in the same data:
- 24 of the 141 handle real money: Pix and crypto payments for shop goods, Robux and V-Bucks sales, a points shop that
  redeems for Robux vouchers, and one bot that runs real-money crypto wagering with deposits and withdrawals (190
  people last week, the most-used pure economy bot). Selling real goods is the `store` template's job. Wagering money,
  or coins that can turn into money, is something this template never does (Principle 1).
- "Economy" is often asked for as one line inside an all-in-one bot. The defaults must make a good economy with no
  setup at all, and stay small enough to sit beside eight other modules.

**The jobs it does for a server.**
- Gives members a reason to come back every day (the streak) and to talk (chat coins).
- Gives staff a reward to hand out that costs nothing (event prizes, roles members buy themselves).
- Gives the server a shared game: who's richest, who's on a streak, who hit three sevens.

**Who touches it.**
- The **owner** names the money and fills the shop once (`/coins manage`, about two minutes).
- **Staff** add shop items and jobs, give and take coins, freeze cheaters, handle requests ("make my custom emoji"),
  run a double-coins weekend, and export or reset for a new season.
- **Members** claim their daily, work, chat, buy, send, play, and check the leaderboard.

## 2. What's out there

**The big general economy bots** give each server a wallet (often cash plus a bank), a daily and a weekly, "work" and
riskier "crime" commands with fail chances and fines, robbing other members, money per chat message (a random amount
with a cooldown), income roles that pay members with a role when they run a collect command, and a store. Store items
can give or take roles (with a timed expiry), need a role or a balance first, have limited stock, and sit in an
inventory until used. Staff add, remove and reset money; the currency's symbol is set per server. Setup is mostly a
web dashboard. Free tiers cap the shop (around 25 items) and the actions an item can do; premium lifts the caps.

**The meme and game economies** are global (one balance across every server), with hundreds of items, fishing and
hunting, prestige, two-sided trade windows where both press accept and any change clears the accepts, and big
gambling sections. After years of banning alts, the biggest ones settled on limiting gifts and taxing trades instead,
and they ban selling currency for real money.

**The social bots** pair credits with profile cards, reputation and a daily with a streak.

**Discord itself** has no currency. Its Server Shop sells premium roles and downloads for real money (Discord handles
payment and takes a cut; eligibility is limited). Roles, role colors and icons are what most economy shops sell.
This template complements that: the Server Shop is for paid perks, coins are for earned ones, and the two never mix.

**Discord's gambling policy** is broken when an activity has a wager of real-world value, prizes of real-world value,
an outcome mostly decided by chance, and is illegal where it happens. Virtual currency counts as real-world value
when it has a market value or "can be exchanged for real-world currency or goods". Coins that can't be bought, sold
or swapped for anything of value keep the casino a game.

**What admins like.** Per-server control (not a global economy they can't reset), timed roles in the shop, income
roles, chat money, a custom currency name and symbol, and logs.

**What admins and members complain about.**
- **Inflation.** Coins pile up with nothing worth buying, and staff mint coins freely; after a month everyone is rich
  and nothing matters.
- **Alts and macros.** Alt accounts claim dailies and send them to a main; scripts farm chat money.
- **Robbing** drives new members away (they get robbed on day one) and turns into staff work.
- **Opaque gambling.** "The slots are rigged." No bot says what its games pay.
- **No history.** "Where did my coins go?" has no answer, and staff can't check a dispute or an abusive admin.
- **Setup in a dashboard**, too many commands, paywalled limits, and economy replies flooding general chat.

## 3. Principles

1. **Coins are for fun, always.** Nothing in the template sells coins, cashes them out, or swaps them for things that
   cost real money. The shop checks each new item and refuses Nitro, gift cards, Robux, crypto and the like
   (`ctx.decide`, with a word list when the AI budget is out). camel-builder keeps that line too (Section 12).
2. **One ledger, kept simple.** A member's balance is one number in one row, and every change to it goes through one
   file (`ledger.ts`), which writes the change's record in the same event. Routine earnings and casino games are kept
   as a day's totals; everything else (gifts, purchases, prizes from staff, fees) is one line each. A bot's events run
   one at a time and an event's writes are saved together or not at all, so a balance and its record can't come apart.
   A test proves the records add up to every balance, and members and staff can read the history.
3. **No dupes.** Every click checks again when it lands. Confirm buttons work once, a button made for an old price or
   an old state does nothing, and the buy confirm charges only the price the member saw. Discord's own actions aren't
   undone with the event, so the bot charges first, then gives the role, and refunds in the same event if Discord
   refuses.
4. **Sinks that keep coins worth something.** The casino keeps a small, stated edge (2.5% and 4%). Temporary roles are
   bought again and again. Stock can be limited. A boost runs a double-coins weekend, so staff don't need to mint, and
   staff can't give themselves coins unless the server turns that on.
5. **Alt-proof without blocking real members.** New Discord accounts (14 days) and members who joined in the last 3
   days can't send coins. Nobody can get more than 🪙 10,000 a day from other members, which stops a ring of alts
   feeding one main. Earning, buying and playing are never limited this way, and anyone can send coins *to* a newcomer,
   so a real new member only waits to send. Staff can freeze a member, and big sends and every staff change are logged.
6. **Fair odds, said out loud.** Every game says what it pays and what the house keeps, and that is exact at every bet
   (payouts that aren't whole coins round up or down by chance). The Odds button shows what this server's casino
   actually paid back over the last 30 days.
7. **Discord-native and cheap.** One card for each thing, with buttons. The dashboard page mirrors the cards on the
   web through the same functions and checks: members see their wallet, the shop and the boards and buy or use their
   own items; staff run members, the shop, requests, earning and settings. Daily, work, giving and the casino stay in
   Discord, so coins are earned in the server. Most messages cost one query and no AI, and nothing posts by itself
   except what a member or staff started.

## 4. Out of the box

**Added with no setup**, the bot:
- answers `/coins daily`, `work`, `balance`, `give`, `richest`, `coin-history`, `items`, `shop`, `flip` and `slots`;
- pays chat coins for messages in its channels (the channels it is added to; with All channels, everywhere);
- calls the money **coins** with the 🪙 emoji;
- has a shop with two collectibles for the balance card, so members have something to save for on day one (below);
- has one job, **Odd jobs**, paying 🪙 30 to 70 an hour;
- turns trivia points into coins when the bot also has the games template's trivia (Section 8);
- posts nothing by itself, DMs nobody, and uses no AI on members' messages;
- asks the server for Manage Roles (`roles: true`) and nothing else. It needs it to give shop roles, to read members'
  roles (role pay, jobs, staff checks) and join dates (the new-member rule). No Manage Messages, no moderation, no
  channels.

**The shop on day one.** The first time anyone in a server opens the shop, the staff card or a balance card, the bot
adds the default items (`DEFAULT_ITEMS` in `shop.ts`) and remembers it did (kv `economy:seeded:<guild>`), so staff who
delete them don't see them come back:

| Item | Price | What it is |
|---|---|---|
| 🎖️ Medal | 🪙 5,000 | A medal for your balance card. One each. |
| 🏆 Golden trophy | 🪙 25,000 | A trophy for your balance card. One each. |

They need no role, no channel and no permission. camel-builder changes them to fit the server it builds for (a
"Sheriff's badge" for a western roleplay server).

**Setup (about two minutes).** `/coins manage` (Manage Server) opens the economy's staff card. Until staff add an item
of their own, its top says:

> **Get started**
> 1. Name your money. Run `/coins manage` with a name and an emoji, like `name: tacos` and `emoji: 🌮`.
> 2. Put roles in the shop. Press **Starter shop** for a ready VIP role, or **Add an item**.
> 3. In `/settings`, pick a log channel so staff see big sends and staff changes. Pick a casino channel too, so games
>    stay in one place.

**Starter shop** (shown until it has been used once) makes a role called `VIP ⭐` (gold, no permissions, at the bottom
of the role list, so the bot can give it) and adds:

| Item | Price | What it is |
|---|---|---|
| VIP for a week | 🪙 3,000 | Gives VIP ⭐ for 7 days. Buying it again adds 7 days. |
| Shout-out | 🪙 2,000 | A request item: using it tells staff, who give a shout-out. Added only when a request or log channel is set. |

camel-builder changes the starter list (`STARTER_ITEMS` in `shop.ts`) too.

The defaults are tuned so an active member earns about 🪙 500 to 800 a day (daily 100 to 200, a few shifts, chat up
to 200) and a casual one about 🪙 150: a week of VIP is a few days of play, the medal about a week and a half, the
trophy about a month.

## 5. Members' side and staff's side

Amounts always show as the emoji and the number: `🪙 1,250` (`money(amount)`, with the server's emoji). The name
("coins") is used in labels and headings. Replies to commands are public unless said; buttons on someone else's card
answer only the person who pressed. Anything a member typed (notes, item names) is escaped and never pings.

### Commands (group `coins`)

| Command | Who | Reply |
|---|---|---|
| `balance [member]` | anyone | public card |
| `daily` | anyone | public line |
| `work` | anyone | public line |
| `give member amount [note]` | anyone | public line, or a private confirm for big sends |
| `shop` | anyone | private |
| `items` | anyone | private |
| `coin-history [member]` | anyone; another member's: staff | private |
| `richest` | anyone | public card |
| `flip amount [call]`, `slots amount` | anyone | public game card |
| `change action [member] [amount] [reason]` | Manage Server (`requires`), private | private |
| `manage [name] [emoji]` | Manage Server (`requires`), private | private staff card |

About 900 characters of command text (leveling: 386; the budget for this module is about 1,000): the most of any
module, because members use most of them. Each later game adds about 80.

`change`'s `action` choices: Give, Take, Set, Reset, Freeze, Unfreeze. `flip`'s `call`: Heads (default), Tails.

These names miss every other spec's, so they work whether command events carry their group (they now do, and core
v2 routes by it) or names must be unique bot-wide ([seams.md](seams.md), section 6). Moderation has `history`, so this one is `coin-history`. Giveaways plans an `edit` and collecting has
`adjust`, so staff changes are `change`. Games uses `coinflip`, `roll`, `play` and `scores`; the store `catalog`,
`orders` and `purchases`; collecting `pull`, `swap`, `collectors` and `staff`. They stay as they are with routing by
group, so a bot's commands don't change name.

### Earning

**`/coins daily`.** Ready 20 hours after the last claim (so the claim time doesn't drift later each day). The streak
holds while claims are at most 48 hours apart.

> ☀️ You got **🪙 130** for your daily. That's 4 days in a row.
> -# 🪙 100 daily, 🪙 30 streak. Next daily <t:…:R>.

A member's very first daily adds one line, once: `-# You also earn coins by chatting and with /coins work. See them
with /coins balance.`
With role pay and a boost the small line grows: `-# 🪙 100 daily, 🪙 30 streak, 🪙 250 from @VIP. 🔥 2× boost.`
A streak that broke: `Your 6-day streak ended, so it starts again today.` before the small line.
Not ready yet (private): `You already got today's daily. The next one is ready <t:…:R>. Claim it before <t:…:f> to
keep your 4-day streak.`

**`/coins work`.** One shift an hour (setting). It pays the best job the member can do: of the jobs whose role they
have, the one with the highest top pay; with none, Odd jobs.

> 💼 You walked the neighbour's dogs and earned **🪙 52**.
> -# Odd jobs. Next shift <t:…:R>.

Odd jobs' lines (`work.ts`, `{coins}` is the amount): You walked the neighbour's dogs and earned {coins}. · You
washed cars all morning and earned {coins}. · You fixed a stranger's bike and earned {coins}. · You sold lemonade on
the corner and earned {coins}. · You helped someone move house and earned {coins}. · You delivered pizzas in the rain
and earned {coins}. · You tutored a kid in math and earned {coins}. · You mowed three lawns and earned {coins}. · You
streamed for an hour and earned {coins} in tips. · You found a lost cat and got {coins} as a reward.
Not ready (private): `You're still resting. Your next shift starts <t:…:R>.`

**Chat coins.** A member's message in a server, outside the no-coin channels, with at least 4 characters of text,
earns 🪙 1 to 5, at most once a minute and 🪙 200 a day (settings). The same text as their last paid message earns
nothing (a stored hash, not the text). Bots' messages earn nothing; a message addressed to another camel bot still
does (a person talking here). Nothing is said: the coins just arrive. A message moderation deleted (it returned
`STOP`) never reaches economy, so it earns nothing.

**Coins from other modules.** Trivia points and level-ups become coins on core v2's event bus, and any other module
pays or charges through economy's own two requests there, `economy:reward` (a giveaway's coin prize, collecting's
recycling) and `economy:charge` (an entry fee, a bought pull) (Section 8). Prizes arrive quietly, show in the history
as prizes, and count toward "Top earners this week".

**Boost.** While a boost is on, daily, streak, role pay, work and chat are multiplied by it (instead of the setting).
Cards that show earnings say `🔥 2× coins until <t:…:f>.`

### Balance card (`/coins balance [member]`)

A layout card, accent `COLORS.brand`, the member's avatar as the thumbnail:

> ## Ana
> 🪙 **12,450**. Number 3 of 214 in this server.
> 🔥 6-day daily streak.
> 🏆 Golden trophy · 🎖️ Medal · 🎟️ Raffle ticket ×3
> @VIP until <t:…:R>, from the shop.
> [Daily] [Work] [Shop] [Items] [History]
> -# Earned 🪙 45,300 in all. Spent 🪙 32,000 in the shop.

Lines with nothing to say are left out. A frozen member's card says `❄️ Staff froze these coins. They can't be sent,
bet or spent for now.` The five buttons work for whoever presses them and answer them privately, so a card in chat is
everyone's shortcut. Someone with no coins yet: `You have 🪙 0 so far. Get your first coins with /coins daily.` (or
`Ana has no coins yet.`). A bot as `member`: `Bots don't have coins.` (private).

### Leaderboard (`/coins richest`)

> ## 🏆 Richest members
> 1. **Ana** · 🪙 52,300
> 2. **Bo** · 🪙 41,050
> …10 a page
> [Richest] [Top earners this week] [◀] [1 / 4] [▶]

**Top earners this week** ranks by coins earned in the last 7 days from daily, role pay, work, chat and prizes (the
day rows plus `reward` log lines; not the casino, not gifts), so newcomers can win it. Names are the stored display
names, never mentions, so nobody is pinged. Frozen members are left off both. Nobody with coins yet: `Nobody has
any coins yet. Try /coins daily.`

### History (`/coins coin-history [member]`, private)

> ## Ana's last 7 days
> **Today** +🪙 340. Daily 🪙 130, 2 shifts 🪙 110, chat 🪙 100.
> **Oct 27** −🪙 220. Casino 14 games −🪙 420, 1 shift 🪙 50, daily 🪙 150.
> ## Recent
> <t:…:R> Sent 🪙 500 to Bo. "for the raffle"
> <t:…:R> Bought VIP for a week for 🪙 3,000.
> <t:…:R> Staff (Cy) gave 🪙 1,000. "Event prize"
> <t:…:R> Got 🪙 140 from collecting. "Recycled 14 extras"
> [◀ Newer] [Older ▶]
> -# Daily totals are kept 35 days, other changes 180 days.

Days are the server's days (core v2's time zone; UTC until one is set). Someone else's history needs `core.isStaff`;
others get `You can see your own history. Staff can see anyone's.`

### Shop (`/coins shop`, private)

> ## 🛒 Shop
> You have 🪙 4,250.
> **VIP for a week** · 🪙 3,000 [Buy]
> Gives @VIP for 7 days. 4 left.
> **Golden trophy 🏆** · 🪙 25,000 [Buy, disabled]
> A trophy for your balance card. You need 🪙 20,750 more.
> [◀] [1 / 2] [▶]
> -# Buying asks you to confirm first.

Six items a page, each a section with its Buy button beside it, in staff's order (cheapest first by default).
A Buy button is disabled with its reason on the item's line: `You need 🪙 X more.` · `Sold out.` · `Only for @Role.`
· `You have this.` (a role they hold for good, a grant of it still queued, or the per-member limit reached) · `You
already have @VIP, so a timed one would take it away at the end.` (a role a boost or staff gave, which the timer would
remove) · `Its role is gone. Staff have been told.` Empty shop (staff deleted everything): `The shop is empty for now.
Staff can fill it with /coins manage.`

**Buy** turns the same private message into a confirm:

> **Buy VIP for a week for 🪙 3,000?** You'll have 🪙 1,250 left. You already have @VIP until <t:…:f>, so this adds
> 7 days.
> [Buy for 🪙 3,000] [Back]

After: `✅ You bought **VIP for a week**. You have @VIP until <t:…:f>. You have 🪙 1,250 left.` plus the item's own
message, if staff wrote one. A refused buy changes nothing and says why: `The price changed to 🪙 3,500. Press Buy
again to pay that.` · `Someone bought the last one.` · `You have 🪙 2,800 now, which isn't enough.` · `I couldn't
give you @VIP, so you weren't charged. Staff have been told.`

Staff can post a shop button in a channel (**Post the shop here** on the staff card): a public card that lists no
items, so it never goes out of date:

> ## 🛒 Shop
> Spend your coins on roles and perks.
> [Open the shop]

**Open the shop** opens the private shop for whoever presses. Where it can't post: `I can't post here. Add me to this
channel first.`

### Items (`/coins items`, private)

> ## Your items
> 🏆 Golden trophy
> 🎟️ Raffle ticket ×3
> **Shout-out** [Use]
> @VIP until <t:…:R>, from the shop.
> -# Request items ask staff for something. Press Use when you want it.

The footer shows only when they have a request item. No items: `You have no items yet. See what's in /coins shop.`

**Use** (request items only) asks `Use Shout-out? Staff will be told, and it's used up.` [Use it] [Back]. Then:
`Staff have been told. They'll get to it soon.` plus the item's message. The bot posts in the request channel:

> 🛎️ **Ana** used **Shout-out** (request 14).
> [Done]

**Done** checks `core.isStaff` (others: `Only staff can mark requests done.`), then the post becomes `✅ Shout-out for
Ana, done by Bo.` If the request can't be posted (no channel, refused): `I couldn't tell staff, so your item wasn't
used. Try again later.`

**Requests as tickets** (with the tickets template in the bot, and `REQUEST_TICKET_TYPE` set in `items.ts`; off,
`null`, by default). camel-builder sets it to a type it adds to tickets' `TICKET_TYPES` (`request`, no questions, no
AI first answer). Then **Use it** opens a ticket instead of the post above, through tickets' bus event
(tickets.md 5.9), and economy never imports tickets:

```ts
const data = { guild, user: { id, name }, type: REQUEST_TICKET_TYPE, from: "economy", ref: `request:${id}`,
  heading: "From the shop", answers: [{ label: "Item", value: item.name }],
  lines: item.description ? [item.description] : [], answer: false };
const [result] = await core.emit("tickets:open", data);
```

- `result.opened`: the item is used up, the request row keeps the ticket's number, and the member hears `I opened a
  ticket for it in <#…>. Staff will get to it there.` plus the item's message.
- `result.refused`: the item isn't used, and the member hears tickets' sentence (they already have one open, say).
- When tickets emits `tickets:closed` for a ticket whose `from` is `economy`, the request is marked done by whoever
  closed it. There is no Done button: closing the ticket is done.

Items can't be given or traded in v1 (Section 14, Later).

### Sending coins (`/coins give member amount [note]`)

Under 🪙 1,000 and under half their balance, it just goes:

> 💸 Bo sent **🪙 500** to @Ana. "for the raffle"

Otherwise a private confirm first: `Send 🪙 5,000 to Ana? You'll have 🪙 1,200 left.` [Send 🪙 5,000] [Cancel]. The
confirm works once; after it the public line is the click's own reply (it needs no permission in the channel) and the
confirm then says `Sent.` Ana is pinged (a user mention), so she knows. If even that reply can't go, the gift stands and
the confirm says Ana wasn't told; it is used either way, so a refused line is never asked again.

Refusals (private), checked in this order:
- `You can't send coins to yourself.` · `Bots don't have coins.` · `Send at least 🪙 1.`
- `Ana isn't in this server.`
- `Staff froze your coins, so you can't send them.`
- `Your Discord account is too new to send coins. You can from <t:…:R>.`
- `New members can send coins 3 days after joining. You can from <t:…:R>.`
- `You have 🪙 300, so you can't send 🪙 500.`
- `Ana can only get 🪙 1,000 more from other members today. That resets <t:…:R>.`

The account and join rules apply to the sender only: anyone may send coins to a newcomer.

### Casino

Off-limits checks first (private): `The casino is off in this server.` · `The casino is in #casino.` (when casino
channels are set) · `Bets are from 🪙 10 to 🪙 10,000.` · `You have 🪙 60, which isn't enough for that bet.` ·
`Staff froze your coins, so you can't bet.` · `Next game in 2 seconds.` (3 s between games). A game card is public,
and only its player can press its buttons (`This is Ana's game. Start your own with /coins slots.`).

**Coin flip** (`/coins flip amount [call]`):

> ## 🪙 Heads
> You called heads and won **🪙 95**. You have 🪙 1,295.
> [Flip again · 🪙 100] [Odds]
> -# A right call pays 1.95× your bet. The house keeps 2.5%.

Lost: `You called heads and lost 🪙 100. You have 🪙 1,100.`

**Slots** (`/coins slots amount`): three reels.

> ## 🎰 Slots
> 🍒 🍒 🔔
> Two cherries! You won **🪙 100**. You have 🪙 2,340.
> [Spin again · 🪙 100] [Odds]
> -# Pays from 2× (two 🍒) to 150× (three 7️⃣). It pays back 96% over many spins.

A loss: `No luck this time. You lost 🪙 100. You have 🪙 2,140.`

**The rules, exactly** (`casino/`, and what the odds below are worked out from):
- Flip: heads or tails, one in two each. A right call pays 1.95× the bet (the bet back plus 95%).
- Slots: three independent reels, each 🍒 25, 🍋 22, 🔔 20, ⭐ 16, 💎 11, 7️⃣ 6 out of 100. Three of a kind pays the
  table below; exactly two 🍒 pays 2×; anything else pays nothing. No result pays less than the bet back, so a "win"
  is always a win.
- **Rounding.** A payout that isn't a whole number of coins (1.95× of 🪙 15 is 29.25) rounds up with the chance of
  its fraction and down otherwise (`payout()` in `odds.ts`: `Math.floor(exact + random())`). On average every game
  pays exactly what it says, at every bet. Rounding down instead would make the house keep 5%, not 2.5%, on a 🪙 10
  flip.
- One game is one call to `bet()`: the bet and the payout are written together.

Every result has **Again** (same bet, edits the same card) and **Odds**. Odds (private):

> ## How the casino pays
> **Coin flip.** You win half the time. A win pays 1.95× your bet. The house keeps 2.5%.
> **Slots.** Three 7️⃣ pay 150× (1 in 4,630). Three 💎 60× (1 in 751). Three ⭐ 30× (1 in 244). Three 🔔 20× (1 in
> 125). Three 🍋 12× (1 in 94). Three 🍒 10× (1 in 64). Two 🍒 2× (1 in 7). It pays back 96.0%, so the house keeps 4%.
> **Here, last 30 days.** 12,340 games. 🪙 1,204,000 bet. 🪙 1,163,500 paid back (96.6%).
> -# Coins are for fun. They can't be bought with money or cashed out. A payout that isn't a whole number of coins
> rounds up or down by chance, so on average each game pays exactly what it says.

With no games yet, the last-30-days line says `Nobody has played here in the last 30 days.`

### Staff card (`/coins manage [name] [emoji]`, private)

With `name` or `emoji` it renames the money first (`Your money is now called tacos 🌮.`). A name is 1 to 24
characters; an emoji is one emoji or one of the server's (`<:taco:123…>`, which Discord fills in when it's picked in
the option). Anything else: `That isn't an emoji. Pick one from the emoji list, or one of this server's.` Then:

> ## Economy
> Your money is **coins** 🪙. Rename it with `/coins manage name: … emoji: …`.
> The casino is on. The coin multiplier is 1×.
> **Shop** · 2 items [Shop items]
> **Jobs** · Odd jobs only [Jobs]
> **Role pay** · none [Role pay]
> [Coin boost] [Post the shop here] [Export] [Reset everyone]
> -# Amounts, cooldowns and limits are in /settings.

Every button edits this private card in place (it's on a private reply to a Manage Server command, as leveling's
reset button is, so no other check is needed).

- **Shop items** lists them, a select `Pick an item to change`, and [Add an item] [Starter shop] (until it has been
  used) [Back]. An item's card shows every value and [Change] [Role and stock] [Hide from shop] or [Show in shop]
  [Delete] [Back]. Delete confirms: `Delete VIP for a week? It leaves the shop for good. Members keep what they
  bought.` (The item's row stays, marked deleted, so members' items keep their names.)
- **Add an item / Change** opens `economy-item` (a form can't start with this item's values, so the card above it
  shows them, and empty fields keep them): `Name` (short, 60), `Price` (short), `Description` (paragraph, 200,
  optional), `Message after buying or using` (paragraph, 300, optional), `Each member can buy` (short, optional;
  empty means no limit).
- **Role and stock** (the item's own page): a role picker for `Role it gives` ([No role] clears it), `How long the role
  lasts` (For good, 1 hour, 1 day, 3 days, a week, 2 weeks, 30 days, 90 days, a year), `Stock` (no limit, 1 to 1,000),
  a role picker for `Only members with this role can buy` ([Anyone]), and `Tells staff: yes/no`. A bot has 25 forms in
  all, and the commonest all-in-one (core 2, moderation 8, welcome 5, tickets 8) leaves a module two: the item's words
  and a job's are the two forms, so the item's role, length, stock and who may buy it are picked here.
- An item is a **role item** when it gives a role (given at once, not kept as an item), a **request item** when it
  tells staff (kept until used), and otherwise a **collectible** (kept, shown on the balance card).
- The bot refuses an item it can't honour: `I can't give @Admin. My role must be above it, and I need Manage Roles.` ·
  `Pick a request or log channel in /settings first, so I can tell staff.` · and the real-money check, on the item's
  name, description and message (a message can say "DM me for $10 PayPal" as easily as the name can): `This shop is
  for things in this server, like roles and perks. Coins can't buy things that cost real money, such as Nitro, gift
  cards, Robux or crypto. To give those away, use a giveaway.`
- **Jobs** lists them, with [Add a job] and a select to change one. `economy-job`: `Name` (short, 40), `Needs this
  role` (role select, optional), `Least pay` (short), `Most pay` (short), `What they do` (paragraph, one line each,
  `{coins}` is the pay, optional). Left empty, the bot writes eight lines from the job's name (`ctx.ai`, once), or uses
  `You worked a shift as {job} and earned {coins}.` when AI isn't available. 25 jobs at most.
- **Role pay** lists them, with a role picker: pick the role, then its coins a day (0, 10, 25, 50, 100, 250, 500,
  1,000, 2,500 or 5,000; 0 removes it). `Members with @VIP get 🪙 250 more with each daily.` Pay from several roles
  adds up.
- **Coin boost**: a multiplier (1.5×, 2×, 3×, 4×, 5×, 10×), then a length (1 hour to 2 weeks), both picked.
  `🔥 2× coins until <t:…:f>. Daily, work, chat and role pay count double.` with [Announce it here] (posts that line
  publicly) and [End it now]. When it ends: a line in the log channel.
- **Export** (Section 6) and **Reset everyone** (below).

### Staff edits (`/coins change action [member] [amount] [reason]`, private)

| Action | Result |
|---|---|
| Give | `Ana now has 🪙 5,500. That's 🪙 500 more.` [Undo] |
| Take | `Ana now has 🪙 5,000. That's 🪙 500 less.` Taking more than they have takes all of it and says `They only had 🪙 200.` [Undo] |
| Set | `Ana now has 🪙 10,000. They had 🪙 4,200.` [Undo] |
| Reset (a member) | `Ana's coins, items, streak and history are reset. Roles from the shop stay.` |
| Reset (no member) | the confirm below |
| Freeze / Unfreeze | `Staff froze Ana's coins. They still earn, but can't send, bet or buy.` / `Ana's coins work again.` |

- Give, Take and Set need `member` and `amount` (from 1 to 1,000,000,000; Set from 0): `Pick a member and an amount.`
  A bot: `Bots don't have coins.`
- Changing your own coins: only the server's owner, unless **Staff can change their own coins** is on. Others get
  `You can't change your own coins. The server owner can, or a setting in /settings allows it.`
- **Undo** works once, for 15 minutes, and reverses exactly that change (a take-back takes what's there and says so).
- Every edit is in the ledger with who did it, and in the log channel: `🧾 Cy gave Ana 🪙 500. They said "Event prize".`

**Reset everyone** (staff card, or Reset with no member):

> **Reset everyone's coins?** Every member's coins, items, streaks and history go. The shop, jobs, role pay and
> settings stay. This can't be undone.
> [Export first] [Reset coins and items] [Reset and take back shop roles]

Taking back shop roles goes through the queue (100 a minute), from the bot's own record of roles it gave. Done:
`Reset 214 members. Taking back 31 shop roles over the next minutes.` and a line in the log channel.

### Log channel (when set)

One line each, via `core.post` (purpose `log`): staff edits, freezes, resets, boosts starting and ending, sends of at
least 🪙 5,000, shop purchases (`🛒 Ana bought VIP for a week for 🪙 3,000.`), and items refused by the real-money
check.

## 6. Settings

`/settings`, Economy page (core pages it), in this order:

| Key | Kind | Default | Why |
|---|---|---|---|
| `currencyName` | text (24) | `coins` | What the money is called, in labels. Also set by `/coins manage name:`. |
| `currencyEmoji` | text (64) | `🪙` | Shown before every amount. A server emoji is set with `/coins manage emoji:`, since forms can't take one. |
| `dailyAmount` | number 0–1,000,000 | 100 | The daily's base pay. |
| `streakBonus` | number 0–100,000 | 10 | Extra for each day in a row. |
| `streakMax` | number 0–365 | 10 | Days the bonus keeps growing (default: 🪙 200 from day 11). |
| `workMin` / `workMax` | number 0–1,000,000 | 30 / 70 | Odd jobs' pay. |
| `workCooldown` | duration 1m–24h | 1h | Time between shifts. |
| `chatCoins` | toggle | on | Coins for chatting. |
| `chatMin` / `chatMax` | number 0–1,000 | 1 / 5 | Coins a message. |
| `chatCooldown` | duration 10s–1h | 60s | A message earns at most once in this time. |
| `chatDailyCap` | number 0–1,000,000 | 200 | Most a member earns from chat a day (0: no cap). Keeps scripts from farming. |
| `noCoinChannels` | channels | none | Messages here earn nothing (spam, bot and counting channels). |
| `multiplier` | number 0.1–10 | 1 | Multiplies daily, streak, role pay, work and chat. A boost replaces it while on. |
| `casino` | toggle | on | Coin flip and slots. Turn off for a younger server, or one that doesn't want them. |
| `casinoChannels` | channels | none (anywhere) | Where games can be played. |
| `maxBet` | number 10–1,000,000,000 | 10,000 | Most one game can bet (the least is 🪙 10). |
| `minAccountAge` | duration 0–90d | 14d | Discord accounts newer than this can't send coins. |
| `newMemberWait` | duration 0–30d | 3d | Members who joined more recently can't send coins. |
| `receiveLimit` | number 0–1,000,000,000 | 10,000 | Most one member can get from other members in a day. Stops alts feeding one main. Staff gifts and prizes don't count. Raise it if you raise earnings. 0: no limit. |
| `logChannel` | channel | none (off) | Where staff changes, big sends, purchases and resets go. |
| `requestChannel` | channel | none (the log channel) | Where request items reach staff. |
| `staffSelfEdit` | toggle | off | Staff can change their own coins with `/coins change`. The owner always can. |

Below them, `panelText` adds: `**Shop** 3 items · **Jobs** 2 · **Role pay** @VIP 🪙 250 a day` and
`-# Change them with /coins manage.`, and problems show at the top (`shop-roles`, `log`, `requests`).

A "day" for the daily caps and limits is the server's day (core v2's time zone; UTC until one is set).

**Changed in code, not in /settings** (`settings.ts` constants or the file named): the daily's 20-hour wait and
48-hour streak window (`daily.ts`); Odd jobs' lines (`work.ts`); the default and starter items (`DEFAULT_ITEMS`,
`STARTER_ITEMS` in `shop.ts`); the confirm threshold for gives (🪙 1,000 or half their balance) and the log threshold
for big sends (🪙 5,000) (`give.ts`); 3 s between games, the least bet (🪙 10) and the paytables (`casino/`); coins
for trivia points and level-ups (`listen.ts`); retention (`sweep.ts`); the biggest balance (🪙 1,000,000,000,000) and
biggest single amount (🪙 1,000,000,000) (`ledger.ts`).

**Export** (staff card): `coins-<server>-<date>.csv` with `user_id, name, balance, earned, spent, streak, frozen,
items`, most coins first; then a second file of the last 30 days' log lines (`at, user_id, kind, delta, other, item,
staff, note`). A call's arguments are capped at 128 KB, so each message holds about 1,500 rows: big servers get
`Part 1 of 4` with a [Next part] button.

## 7. Data

All tables have `guild_id` first in the primary key; Discord ids are TEXT; amounts are INTEGER coins. A day is an
integer: days since 1970 in the server's time zone.

| Table | Key | What |
|---|---|---|
| `economy_members` | guild_id, user_id | `name` (display name at last activity), `balance`, `earned`, `spent`, `streak`, `best_streak`, `daily_at`, `work_at`, `chat_at`, `chat_day`, `chat_today`, `chat_hash`, `game_at`, `got_day`, `got_today`, `frozen`. Index (guild_id, balance desc). |
| `economy_days` | guild_id, user_id, day | One row per member per active day: `daily`, `pay`, `work`, `works`, `chat`, `chats`, `prizes`, `wins` (prize count), `wagered`, `won`, `games`. Index (guild_id, day), and (day) for the sweep. |
| `economy_log` | guild_id, id | One line per change that isn't a day total: `user_id`, `at`, `kind`, `delta`, `other_id`, `item_id`, `staff_id`, `source` (another module's id, on reward and charge lines), `note`. Kinds: sent, got, bought, refund, used, reward, charge, staff_give, staff_take, staff_set, staff_reset, undo, freeze, unfreeze, reset_all (user `*`). Index (guild_id, user_id, id desc), and (at) for the sweep. |
| `economy_counters` | guild_id, name | `next`: short per-server ids for log lines, items, jobs, requests and pending confirms (`request 14`). |
| `economy_items` | guild_id, id | `name`, `description`, `price`, `role_id`, `duration_ms`, `stock`, `per_member`, `needs_role`, `tell_staff`, `reply`, `position`, `hidden`, `deleted`, `sold`, `created_by`, `created_at`. |
| `economy_inventory` | guild_id, user_id, item_id | `qty`. |
| `economy_roles` | guild_id, user_id, role_id | Roles the shop gave: `item_id`, `expires_at` (null: for good). Read for temporary roles, reset's take-back and the balance card. |
| `economy_requests` | guild_id, id | `user_id`, `item_id`, `channel`, `message_id`, `ticket` (its number, when it opened a ticket), `status` (open, done), `done_by`, `at`. |
| `economy_jobs` | guild_id, id | `name`, `role_id`, `pay_min`, `pay_max`, `lines`. |
| `economy_pay` | guild_id, role_id | `amount` a day. |
| `economy_pending` | guild_id, id | One-use confirms (give, buy, use, undo, reset): `user_id`, `kind`, `data` (JSON), `expires_at`. |

kv: `economy:boost:<guild>` (`{ x, until }`; a boost counts only while now is before `until`, so a late timer only
delays the log line), `economy:seeded:<guild>` (the default items were added).

**The balance rule.** Each change is recorded exactly once: daily, role pay, work, chat, prizes without a note and
casino games in the member's day row, everything else (a noted prize too) as a log line. So for every member, before
old rows are pruned:
`balance = Σ economy_days (daily + pay + work + chat + prizes + won − wagered) + Σ economy_log.delta`, and
`balance ≥ 0`. Tests check it after random runs. Production needs no check, and nothing is folded or carried: every
write is the ledger's, an event's writes land together, and pruning deletes old rows without touching a balance.
Freezes, uses and resets are log lines with delta 0 (a reset's note says what they had).

**Kept, and for how long.** Day rows 35 days; log lines 180 days; pending confirms until they expire (the sweep
deletes leftovers); requests 30 days after they're done. The only text people wrote that is kept is notes on gives and
staff reasons (with their log lines, 180 days); chat is never stored (a 32-bit hash of the last paid message, to stop
repeats). Reset of a member deletes their member row, day rows, log lines and inventory, and writes one `staff_reset`
line: that is also how a member is forgotten when they ask. Reset everyone deletes the server's members, days, log,
inventory and pending confirms, and writes one `reset_all` line.

**Size.** About one day row per active member per day. A 50,000-member server with 2,000 active members a day holds
about 70,000 day rows, 15,000 member rows and 50,000 log lines: around 20 MB of the bot's 400 MiB, which all its
servers share. One log line for every chat payment instead would be over a million rows a month there, which is why
routine earnings are day totals.

## 8. Using the platform well

**The ledger (`ledger.ts`)** is the only code that changes a balance. Each function reads the member's row, checks,
writes the balance and its record, and returns what happened:

- `earn(ctx, guild, user, name, amount, source)`: daily, pay, work, chat, into the day row.
- `reward(ctx, guild, user, name, amount, source, note?)`: a prize from another module (`source` its id). Without a
  note it goes into the day row's `prizes` (trivia, level-ups: frequent, so totals); with a note ("Recycled 14
  extras") it is one log line of kind `reward` instead, with `source`, shown in the history's Recent ("Got 🪙 140 from
  collecting."). Never both. Not multiplied; frozen members still get it, as they still earn.
- `charge(ctx, guild, user, amount, source, note?)`: another module's fee (a coin-priced giveaway entry, making or
  buying a pull in collecting), as a log line with `source` (the asking module's id, like `"collecting"`) and the
  note; `{ ok: true, balance }`, or `{ ok: false, text }` when they're short ("You need 🪙 200 more.") or frozen.
- `send(ctx, guild, from, to, amount, note?)`: a gift, two log lines (sent, got) and the receiver's day tally.
- `spend(...)` and `refund(...)`: the shop's, with the item on the log line.
- `bet(ctx, guild, user, wager, payout)`: one casino game, into the day row.
- `staffChange(…)`, `wallet(ctx, guild, user)` (balance, frozen, streak).

Other modules never touch `economy_` tables and never import `ledger.ts`. They reach economy only through core v2
([seams.md](seams.md)): the bus requests `economy:reward` and `economy:charge` (below), which economy answers by
calling `reward()` and `charge()` in the asker's event, so a charge and what it paid for are saved together or not at
all; and the registry's `balanceOf(guild, user)` (coins, or 0), for a module that shows a balance (collecting's cards).

**Why balances can't go wrong.**
1. **One event at a time, all or nothing.** A bot's events run one at a time across all its servers, and all of an
   event's SQL is saved when the handler returns, or none of it when it throws (docs/bot-authoring.md). So a ledger
   function can read a row, check it and write it with nothing changing in between, and a balance and its record are
   saved together or not at all. No `ctx.sql.transaction` is needed: check everything first, then write. Debits still
   say `where balance >= ?`, so a bug can never take a balance below 0 (`changes` 0 means refuse). Core v2's bus runs
   listeners in the same event, so trivia's points and their coins are saved together too.
2. **Stale buttons.** A click is a new event that reads the state as it is now. Confirms are `economy_pending` rows
   deleted on use (`delete … returning`), so a double click acts once. The buy confirm carries the price seen and
   charges only if it's still the price. A shop card's disabled buttons are a hint; the click checks again.
3. **Discord isn't transactional.** Write first, then act, then make up for a failure in the same event. A role buy
   charges and takes stock, then gives the role: a refusal for permissions or role order refunds both and raises a
   `shop-roles` problem; a rate limit (a limited drop where 30 people buy in a minute) keeps the sale and queues the
   role (`moderation` lane), saying `Your role is on its way. It can take a minute.` A grant the queue gives up on
   (three tries) gives back every purchase of it since it was queued, stock, sold and item included, as the refusal in
   the event does. Discord is what says who has a role, so a role is added on every buy (`addRole` changes nothing for a
   member who has it), and a take-back that waited while they bought the role again leaves it alone: its row in
   `economy_roles` runs on.
4. **Timers and jobs run once or retry.** Each is safe to run twice: removing a temporary role that's already gone is
   done; a boost's end posts its line only if the kv still holds that boost.
5. **Things left hanging** (a temporary role whose timer never fired, an old pending confirm): the daily sweep (core
   v2's hourly `sweep` hook, on its `daily` run; no manifest schedule of its own) settles them across servers, then
   prunes old rows, in batches while `core.timeLeft()` allows, carrying on the next day.
6. **Overflow.** Amounts are whole numbers from 1 to 1e9; balances stop at 1e12, far inside JavaScript's safe range.
   Multiplied amounts round to whole coins once, before writing.
7. **A lost event.** A rare storage failure (`lost_claim`) after Discord acted leaves a role given without a charge,
   never a charge without the role. The balance rule holds either way.

**On core v2's bus** (`listen.ts`, `on` in the module; [seams.md](seams.md) section 3). Economy emits only
`tickets:open`, when request items open tickets (Section 5, Items), and exports `balanceOf(guild, user)` through the
registry. It listens to:

| Event | From | What economy does |
|---|---|---|
| `economy:reward` `{ guild, user, name, amount, from, note? }` → `{ balance }` | any module (giveaways' coin prize, collecting's recycling, the bot's own `custom` code) | `reward()` with `source` = `from`. |
| `economy:charge` `{ guild, user, name, amount, from, note? }` → `{ ok: true, balance }` or `{ ok: false, text }` | any module (giveaways' entry fee, collecting's making and bought pulls) | `charge()` with `source` = `from`; the asker shows `text` and stops when it's refused. |
| `trivia:points` `{ guild, user, name, points, reason, players, rank }` | games (trivia), games.md §8.10 | `reward()` of 1 coin for every 10 points (rounded down). A round pays only when `players` is 2 or more, so nobody farms coins alone; a daily answer (`reason: "daily"`) always pays. Staff changes to trivia points emit nothing, so they never become coins. |
| `leveling:level-up` `{ guild, user, name, level, from }` | leveling, at the end of `earnXp` (chat, not staff changes) | `reward()` of `level × 100`. |
| `tickets:closed` `{ guild, ticket, by, reason }` | tickets, tickets.md 5.9 | When `ticket.from` is `economy`, marks the request in `ticket.ref` done by `by`. Any other ticket is ignored. |

Both rates are constants at the top of `listen.ts` (`TRIVIA_POINTS_PER_COIN = 10`, `TRIVIA_MIN_PLAYERS = 2`,
`LEVEL_UP_COINS`). With the other module missing, nothing emits and nothing happens. Without economy in the bot,
nobody answers a request: the asker gets no answer, so a charge counts as refused ("Coins aren't on in this server.")
and a reward as not paid.

**Hot path.** For a message, after core's two queries: skip DMs, bots' messages, short ones, no-coin channels and
chat off (no query); then one upsert that pays only if the cooldown passed, the text isn't a repeat and the day's
cap isn't reached, returning nothing when it didn't. Only a paid message (at most one a minute a member) adds a second
statement (the day row). No Discord call, no AI. This bot needs `messageEvents: "all"` (the default, on main since
#552); without chat coins it could use `"addressed"`.

**customIds** (all under 60 characters, state carried in them): `economy:daily`, `economy:work`, `economy:shop:<page>`,
`economy:buy:<item>`, `economy:ok:<pending>`, `economy:no:<pending>`, `economy:items`, `economy:use:<item>`,
`economy:req:<request>`, `economy:hist:<user>:<page>`, `economy:top:<rich|week>:<page>`,
`economy:again:<game>:<bet>:<call>:<user>`, `economy:odds`, `economy:m:<page>` and `economy:mi:<item>:<action>` (the
staff card), `economy:undo:<pending>`, `economy:reset:<all|roles>`, `economy:export:<part>`.

**Commands** cost a few queries. Daily reads the member's roles from Discord only when the server has role pay; work
only when it has jobs with roles; the shop only when it shows an item with a role; give reads the sender's join date
and checks the receiver is a member (`fetchMember`, two calls), and works out account age from the user id, which needs
no call.

**Where AI fits, and only there:**
- `ctx.decide` checks a new or renamed shop item, its name, description and its own message (`noul`: "This item gives
  something that costs real money or can be sold for it, such as Nitro, gift cards, Robux, V-Bucks, crypto, cash or
  game items with a market price"), refusing above 0.8. Once per item, about $0.00002. When it throws (budget,
  outage), a word list decides.
- `ctx.ai` writes a job's lines once, when staff leave them empty: a few hundred tokens, well under $0.001 a job (an
  estimate; the bot model's price isn't in our docs).
- Both together are capped at 30 a server a day, card and dashboard alike, so a script saving again and again (a
  manager of a server that added the bot through its public link, say) can't spend the owner's AI. Past it, the word
  list and the plain line, as when the budget is out, and staff are told so.
- No agent, and no AI on messages, games or balances: those must be exact, instant and free. camel-builder is the AI
  that personalises the economy (names, items, jobs, lines) when it builds the bot.

**Platform pieces.** Layouts for every card (`card()`, sections with Buy buttons, `pager`). Forms (two, all in the
manifest): `economy-item` and `economy-job`; a bot has 25 forms in all and the commonest all-in-one leaves a module
two, so an item's role, stock and limits and role pay and boosts are pickers. `core.timers`: a
temporary role's end (`role`, key `<user>:<role>`, moved when bought again) and a boost's end (`boost`). `core.queue`:
roles taken back on reset, and role grants that hit the rate limit (`moderation` lane). `core.post`: the log,
requests and the posted shop button. `core.isStaff` for history of others and request Done. One manifest schedule for
the sweep. A confirm click edits its private message (`ctx.discord.edit(event.message.id, …)`) and posts the public
line with `ctx.discord.send(event.channel, …)`, which works in the event's channel.

**Cost a day.**

| Server | Messages | Economy queries | Discord calls | AI | Storage |
|---|---|---|---|---|---|
| 100 members | ~300 | ~400 | ~40 (replies) | $0 | under 1 MB |
| 5,000 members | ~5,000 | ~7,000 | ~500 | about $0 | ~3 MB |
| 50,000 members | ~50,000 | ~70,000 | ~5,000 | under $0.01 | ~20 MB |

When the AI budget runs out, nothing changes for members: the item check falls back to its word list and new jobs get
the plain line.

## 9. Changes people will ask for

1. **"Call them gems, use our emoji."** `/coins manage name: emoji:`. The command group `coins` is renamed in
   `COMMANDS` (`index.ts`): `/mochi gems daily`.
2. **Different amounts or waits.** `/settings`; code-level ones are listed in Section 6.
3. **Roleplay jobs and salaries** (police, medic, mayor). Jobs and role pay on the staff card; a member's job comes
   from their roles, so the applications template's "hired" role is the job. Choosing a job or promotions after N
   shifts: `work.ts`.
4. **Coins for levels or game wins, or a different rate.** `listen.ts` (the bus listeners and their rates). A prize
   from another module: that module emits `economy:reward` where it ends (giveaways: its `onWin` in `hooks.ts`); one
   that emits nothing of its own gets a listener in the bot's `custom` module that emits `economy:reward`.
5. **Blackjack, dice, roulette, higher or lower.** Blackjack's rules and copy are ready in Section 14 (Later). Any
   game is a file in `casino/` like `flip.ts`, using `bet()`, `rng.ts` and `payout()`; each states its pay and keeps
   an edge between 1% and 5%.
6. **Rob, steal, bank, interest.** Not in the template (Section 12). If asked, a new `rob.ts` with a protection for
   members who joined in the last 7 days, a cap per rob, a fine on failure that goes nowhere (a sink), and a log line
   for both sides.
7. **Coin drops, redeem codes, "give everyone with this role 500".** Drops: a 1-in-N chance in `earn.ts` that posts
   a **Grab** button (first click wins, `core.post` to the message's channel). Codes: a new table and a staff form.
   Giving to a role needs the member list (Section 11).
8. **Weekly or monthly claims.** A copy of `daily.ts` with its own wait and amount.
9. **Shop extras.** Categories, items on sale until a date, an item that boosts earnings, selling items back:
   `shop.ts` and a migration adding columns to `economy_items`. Request items that open a ticket:
   `REQUEST_TICKET_TYPE` in `items.ts`, and a `request` type in tickets' `TICKET_TYPES`.
10. **Giving or trading items between members.** Later (Section 14). For pets, cards and other collections, the
    collecting template, which has its own inventory and swaps.
11. **Coins for voice time.** A `voice` handler (`voice: true`) that pays per minute between join and leave, capped
    a day like chat.
12. **Real money** (buy coins, cash out, Robux or gift-card prizes, crypto). Refuse and explain why (Principle 1). For
    selling real things, the store template (no coins involved); for real prizes, a giveaway that's free to enter.

## 10. Edge cases and abuse

- **No Manage Roles, or the role is above the bot's.** Adding the item is refused with the reason. If it changes
  later, buys are refunded (their stock and item with them) and the Economy page of /settings shows `I can't give @VIP.
  My role must be above it, and I need Manage Roles.` with Recheck. A temporary role that can't be removed is retried
  three times through the queue, then shown as a problem, and stays with the member: taking its row would refuse them a
  buy of it later.
- **A shop role deleted.** Its item shows `Its role is gone. Staff have been told.` with Buy disabled; rows for it in
  `economy_roles` are dropped by the sweep.
- **A member who left.** Their coins stay (they're back if they return). Giving to them: `Ana isn't in this server.`
  Their temporary role's end finds no member and is done.
- **Log or request channel deleted, or the bot removed from it.** `core.post` stops after three refusals and shows it.
  Request items then can't be used (and aren't used up); purchases and edits still work.
- **The command's channel isn't one of the bot's.** Answers are interaction replies, which always work.
- **Alts.** New accounts (14 days) and new members (3 days) can't send; nobody gets more than 🪙 10,000 a day from
  other members; earning alone is capped by cooldowns. An alt ring shows in the export and the log; staff freeze the
  main and take the coins back. On the day the bot is added nobody real is blocked: members keep their real join
  dates, and balances start at 0, far under the limit.
- **Scripts farming chat.** One payment a minute, a daily cap, repeats earn nothing. Moderation (if in the bot) runs
  first and stops spam.
- **Farming trivia alone.** Rounds with one player pay no coins.
- **Abusive staff.** Staff can't edit their own coins by default; every edit is logged with who and why, and the
  owner can read the export.
- **Raids.** Raiders can earn a little; they can't send it for 3 days. Staff reset them one by one.
- **Casino cards flooding chat.** Again edits the same card instead of posting a new one, games are 3 s apart, and the
  setup card asks for a casino channel.
- **Many servers.** Everything is keyed by server; one server's settings never touch another's.
- **Rate limits.** Game and shop replies are interaction replies (no send limit). Role grants share the bot's 30 a
  minute: past that, queued. Reset's take-backs are queued at 100 a minute.
- **The bot's own wrong calls.** The real-money check can refuse a fair item ("Gold role"): staff rename or describe
  it and try again; camel-builder can raise the threshold in `shop.ts`. A wrong charge is fixed with `/coins change`
  and Undo; the history shows exactly what happened.
- **DMs.** Commands work in servers only; DMs earn nothing.

## 11. Platform gaps

| Gap | Workaround |
|---|---|
| Forms take only text, so a server emoji can't be typed in one. | `/coins manage emoji:` takes it as a command option, where Discord fills in `<:name:id>`. |
| A `ctx` call's arguments are 128 KB, so a big export can't be one file. | Exports go in parts of about 1,500 rows, with a Next part button. |
| Paying everyone with a role (automatic salaries, "give @Winners 500") needs the member list, which needs the Members intent the shared app may lose. | Role pay is collected with the daily; staff give one by one. A "give to a role" for own-app bots with `members: true` comes later. |
| Command options have no min or max, so Discord can't stop a negative or huge amount. | Every amount is checked in code. |
| No typed crypto-strength random numbers (ES2023, no `crypto.getRandomValues`). | `Math.random` in one place (`casino/rng.ts`), fine for coins with no value. A test runs games in separate events and checks the results differ, in case sandboxes start from the same seed. |
| A form's starting values are fixed in the manifest, so it can't open with an item's current values. | Edit cards show the current values above the button; empty fields keep them, and `none` clears one. |
| Custom emoji may not show in the bot's messages where its app can't use them. | The rename reply shows the emoji, so staff see at once whether it works. |
| Core timers have no "set only if not set", so a per-server daily sweep can't be armed safely. | Core v2's hourly `sweep` hook (one manifest schedule for every module) sweeps every server that has work, on its `daily` run. |
| Buttons have no `requires`. | Staff buttons sit on private replies to Manage Server commands; the public request Done button checks `core.isStaff`. |
| Core v2's bus is being built, and leveling (already shipped) doesn't announce level-ups yet. | Economy is written against core v2. Leveling gets one line at the end of `earnXp` in `leveling/earn.ts`, `core.emit("leveling:level-up", { guild, user, name, level, from })` (seams.md); until then the listener simply never fires. |

## 12. Out of scope

- **Real money, in any direction.** No buying coins, cashing out, crypto, deposits, or shop items that cost real
  money. That is what turns a coin casino into gambling under Discord's policy and most laws, and it's how the worst
  economy scams start. Selling real goods is the store template; real prizes are giveaways.
- **Robbing, stealing, crime with fines, a bank, loans, interest, stocks, businesses, property.** Robbing drives new
  members away and makes staff work; banks only exist to protect from robbing; interest and investments print coins
  and need balancing nobody does. All can be added on request (Section 9).
- **A global economy across servers.** Each server owns its money and can reset it.
- **Pets, fishing, collecting, RPG and item trading.** The collecting template; it can price things with
  `economy:charge` and `economy:reward`.
- **Auctions, lotteries, item markets.** Later, or the giveaways template.
- **Generated profile images.** A layout card with the avatar is free and instant; an image costs a cent and 10 s.

## 13. Acceptance scenarios

Each is a `TemplateRig` test (`message`, `command`, `click`, `alarm`, `query`/`exec`, `refuse`, `refuseRoles`), with
randomness fixed through `casino/rng.ts` and the clock through the rig.

**Earning**
1. Given a new member, when they run `daily`, then they have 🪙 100, streak 1, a day row with `daily = 100`, and the
   reply has the first-daily tip; a second `daily` 1 hour later replies privately with a timestamp and changes
   nothing. Their next daily has no tip.
2. Given a 4-day streak claimed 30 h ago, `daily` pays 140 and the streak is 5. Claimed 49 h ago: pays 100, streak 1,
   and the reply says the streak ended. Streak 15 pays 200 (bonus capped at 100).
3. Given role pay @VIP 250 and @Mod 100, a member with both gets 450 from `daily` and the line names both roles; a
   member with neither gets 100, and no `fetchMember` happens when the server has no role pay.
4. Given `multiplier` 2, `daily` pays 200; with a 3× boost on it pays 300; after the boost timer fires it pays 200
   and the log channel says the boost ended. With the timer skipped, a daily after `until` pays 200 too.
5. `work` pays 30 to 70 with one of Odd jobs' lines; a second within the hour changes nothing. Given a job Police
   (@Police, 100 to 150), a member with @Police is paid as Police, one without as Odd jobs.
6. A 2-word message pays 1 to 5 and writes a day row; another 30 s later pays nothing; one 61 s later pays; the same
   text 61 s after that pays nothing; after 🪙 200 that day nothing more; bots, DMs and no-coin channels pay nothing.
7. A message that doesn't pay costs one economy query and no Discord call; a paying one costs two.
8. With moderation first in compose, a message moderation deletes earns nothing.
9. A `trivia:points` event with points 250, reason "round" and players 2 adds 🪙 25 to the day row's `prizes`; the
   same with players 1 adds nothing; reason "daily", points 130, players 1 adds 🪙 13. With a 2× boost it's still 🪙 25.
   `reward()` with a note writes one `reward` log line and adds nothing to the day row; either way the weekly board
   counts it. An `economy:reward` from a test module with `from: "collecting"`, 140 and note "Recycled 14 extras"
   answers `{ balance }` and shows "Got 🪙 140 from collecting." in the history. An `economy:charge` of 300 with 🪙 200
   answers `{ ok: false }` with "You need 🪙 100 more." and changes nothing; with 🪙 500 it answers `{ ok: true,
   balance: 200 }`; for a frozen member it is refused.

**Shop**
10. A fresh server's first `/coins shop` lists Medal and Golden trophy. Staff delete both; the next `/coins shop` says
    the shop is empty, and they don't come back.
11. Given 🪙 5,000 and the item VIP for a week (3,000, @VIP, 7 days), Buy then confirm leaves 🪙 2,000, gives @VIP,
    records an `economy_roles` row ending in 7 days and a `bought` log line, and sets a timer; firing it removes @VIP
    and the row. A member who rejoins without the role (Discord dropped it) gets it added again on a buy: a role is
    added every time, not only when its row is new.
12. Buying it again with 2 days left charges 3,000 again and moves the end to 9 days from now. A member who has @VIP
    with no `economy_roles` row (a boost, staff) can't buy it: `You already have @VIP, so a timed one would take it
    away at the end.` A take-back that waited in the queue while they bought it again leaves the role with them.
13. With 🪙 2,000, the Buy button is disabled with "You need 🪙 1,000 more"; a forged confirm click charges nothing.
    A double click on a real confirm buys once.
14. Given stock 1, two members confirm one after the other: the first gets it, the second hears "Someone bought the
    last one." and keeps every coin.
15. A price changed between the confirm and the click: refused with the new price, no charge.
16. With `refuseRoles`, a buy refunds the coins and the stock, says "you weren't charged", and shows a `shop-roles`
    problem. With a rate-limit refusal the sale stands and a queued job gives the role. A grant that fails all three of
    its tries gives back every purchase of it since it was queued (a rebuy made while it waited too), with the stock,
    `sold` and the inventory row. Two confirms opened before the grant was queued are charged once: the second says
    "You have this."
17. A request item is bought, then used: it leaves the inventory and the request channel gets a post with Done.
    Done by a member is refused; by staff, the post says who did it. With the request channel refusing, the use
    fails and the item stays. With `REQUEST_TICKET_TYPE` "request" and a test listener on `tickets:open`, Use emits it
    once with `from: "economy"`, `ref: "request:1"` and `answer: false`; when the listener answers `{ opened }`, the
    item is used and the reply names the ticket's channel; when it answers `{ refused }`, the item stays and the reply
    is that sentence. A `tickets:closed` for that ticket marks the request done; one with another `from` changes nothing.
18. An item needing @Level 10 can't be bought without it.
19. Staff adding "Discord Nitro (1 month)" is refused with the real-money copy (`decide` above 0.8); "Pick the next
    movie night film" is added. With `decide` throwing, "Nitro" is still refused by the word list.
20. A deleted item leaves the shop, and a member who bought it still sees it by name in `/coins items`.

**Sending coins**
21. Bo (1,000) gives Ana 200: Bo 800, Ana 200, a `sent` and a `got` log line, one public line that mentions Ana.
22. Bo gives 5,000 of 6,200: a private confirm; two clicks on Send move it once.
23. Refused, with nothing moved: to yourself, to a bot, to a non-member, more than you have, from an account 3 days
    old, from a member who joined yesterday, while frozen, and past the receiver's 🪙 10,000 from others today (staff
    gives and prizes to her that day don't count toward it).
24. A member who joined yesterday can still claim daily, work, buy and play; Bo can send her coins.
25. Day one: the bot is added to a server where Bo joined a year ago with a two-year-old account; his first give
    goes through.

**Casino**
26. `flip 100 heads` with heads: balance +95, the day row has `games 1, wagered 100, won 195`; with tails: −100.
27. Bets over the balance, over `maxBet`, under 10, with the casino off, outside casino channels, while frozen, or
    within 3 s of the last game are refused with nothing changed.
28. The slots paytable, from the weights, pays back 96.04% exactly (a unit test over every combination).
29. Rounding: `payout(10, 1.95)` is 19 or 20, and over 10,000 draws its mean is within 0.05 of 19.5. A flip of 🪙 100
    always pays exactly 195.
30. Ten games in ten events with the real `rng.ts` don't all give the same result.
31. Odds shows the table and this server's 30-day totals from the day rows; with no games, the "nobody has played"
    line.
32. Again by the player edits the same card and plays the same bet; Again by anyone else is refused privately.

**Correct balances and staff**
33. After a random run of 300 actions by 10 members (every kind above, plus staff edits, undo, freeze, a member reset
    and bus prizes), every member's balance equals their day rows plus their log lines, and none is below 0. Then the
    sweep runs with the clock moved 200 days: no balance changes, and only rows past their keep time are gone.
34. `/coins change give @Ana 500 reason:Event prize` adds 500, writes a `staff_give` log line with the staff id, posts
    in the log channel, and Undo reverses it once (a second Undo is refused).
35. A staff member (not the owner) editing their own coins is refused; the owner isn't; with `staffSelfEdit` on,
    staff aren't.
36. Take 500 from a member with 200 takes 200 and says so.
37. Reset of a member removes their member row, day rows, log lines and items, writes one `staff_reset` line, and
    leaves their shop roles.
38. Reset everyone, then "Reset and take back shop roles": balances, items and history are gone, the shop stays, one
    `reset_all` line is written, and queued jobs remove each shop role.
39. Export with 3,200 members gives part 1 of 3 (about 1,500 rows) with Next part, and the parts together list
    everyone once.

**Display and out of the box**
40. `/coins manage name:tacos emoji:🌮` makes every card show 🌮 and "tacos"; an emoji that isn't one is refused.
41. `richest` lists the top 10 by balance without frozen members and without pings; "Top earners this week" leaves
    out casino winnings and gifts and includes prizes.
42. Another member pressing Daily on Ana's balance card claims their own daily, answered privately.
43. A fresh bot with no setup: daily, work, chat coins, give, flip, slots and richest all work; the shop holds the two
    default items; nothing is posted unasked. Starter shop adds VIP for a week and the VIP ⭐ role, and leaves the
    staff card.

## 14. Scope

**v1 must have**
- The ledger and the balance rule, with its test; the sweep.
- Daily with streak and role pay; work with Odd jobs and staff jobs; chat coins with cooldown, cap and repeat check;
  the `economy:reward` and `economy:charge` listeners and `balanceOf` for other modules; the `trivia:points` and
  `leveling:level-up` listeners; multiplier and boost.
- Shop: role, temporary role, request and collectible items; stock, per-member limit, needed role, message; the
  real-money check; the default items and the starter shop; inventory and use; requests with Done, or as tickets
  through tickets' bus events; the posted shop button.
- Give with confirm and the alt rules.
- Casino: flip and slots, with chance rounding, Again, Odds and the 30-day stats.
- Balance card, richest (both boards), history.
- Staff: `/coins manage` with shop, jobs, role pay, boost, export, reset; `/coins change` with Undo, freeze; log channel.

**If v1 must be smaller, cut in this order**: the posted shop button; the 30-day casino stats (keep the odds table);
export parts (one file, capped); the boost (keep the multiplier setting); staff jobs (keep Odd jobs). The ledger, the
alt rules, chance rounding and the real-money check are never cut.

**Later**, in about this order:
- **Blackjack**, ready to build (below).
- **Giving and trading items.** A `give member item` first. Then two-sided trades if servers ask: one public card for
  both people, coins and items held by the trade the moment they're added (a `held` log line and back on cancel or
  expiry), Accept marks the trade's current version, any change clears both accepts, the swap happens when both
  accepted the same version, ten minutes with no change closes it, one open trade a member, the send rules for both
  sides. Items don't count toward the receive limit. Pets, cards and other collections trade in the collecting
  template instead.
- Dice and roulette; coin drops and redeem codes; weekly claims; giving to everyone with a role (with `members: true`);
  voice coins; shop categories and timed sales; job promotions; a `/coins odds` command; `economy:bought` and
  `economy:used` on the bus for other modules; agent tools that read balances and the shop for an ai-character bot
  (paying stays with staff).

**Blackjack, ready to build** (`/coins blackjack amount`, `casino/blackjack.ts`, a table `economy_hands` (guild_id,
id: `user_id`, `bet`, `doubled`, `player`, `dealer`, `step`, `status`, `channel`, `message_id`, `at`), a `hand`
timer, customIds `economy:bj:<hand>:<step>:<h|s|d>`):

> ## 🃏 Blackjack · 🪙 200
> **You** 10♠ 6♥, so 16.
> **House** 9♣ and a hidden card.
> [Hit] [Stand] [Double · 🪙 200 more]
> -# Blackjack pays 3 to 2. The house stands on 17. No splits. If you don't move, I'll stand for you <t:…:R>.

- Endings: `You have 19. The house went bust with 22. You won 🪙 200.` · `Blackjack! You won 🪙 300.` · `You went bust
  with 23.` · `You both have 18. Your bet came back.` Double shows only on the first two cards and when they can pay
  it. Two minutes untouched: the bot stands for them and settles the hand. One open hand a member: `Finish your
  blackjack hand first.` A reset ends open hands (`Staff reset the economy, so this ended.`); the sweep settles any
  the timer missed.
- Rules: every card drawn on its own (2 to 9 and A one in 13 each, a 10-value one in 13 four times), with a random
  suit for show. The house checks for blackjack at the deal and ends the hand if it has one (a player blackjack then
  gets the bet back). It draws to 17 and stands on every 17. Double takes one card and stands. No splits, insurance or
  surrender. Ties give the bet back. Blackjack pays 3 to 2, with chance rounding. The bet is taken at the deal
  (`wagered`) and paid when the hand ends (`won`). Buttons carry the hand's step, so an old one does nothing.
- Odds line: `**Blackjack.** About 1% to the house with the best play, more when you play by feel.` (1.09%, worked out
  for exactly these rules; 2.4% if you never double.)
- Tests: the deal takes the bet; only the player's clicks count; Double takes the bet again; an old step does nothing;
  the timer stands and pays; a house blackjack ends the hand at the deal; a player blackjack on 🪙 15 pays 🪙 22 or 23.

**Suggested files** (`lib/economy/`, short files with one job each, as leveling's): `index.ts` (commands, routing),
`settings.ts`, `store.ts` (migrations, queries), `ledger.ts`, `earn.ts` (chat), `daily.ts`, `work.ts`, `shop.ts`,
`items.ts` (inventory, use, requests), `give.ts`, `listen.ts` (the bus), `casino/` (`rng.ts`, `odds.ts`, `flip.ts`,
`slots.ts`), `views.ts` (balance, richest, history), `manage.ts` (staff card and forms), `admin.ts` (edit, undo,
reset, export), `sweep.ts`, `README.md`. Catalog `order` 55: after moderation (so its STOP comes first), next to
leveling.

**Seams with other templates** (all through core v2's bus and registry, as [seams.md](seams.md) sets out; no module
imports economy's files)
- **leveling**: both read every message (two upserts together). Level-ups become coins through `leveling:level-up`,
  which leveling emits at the end of `earnXp`. Shop items can need a level role. Leveling's reward roles
  (`rewardRoles`) and shop roles are kept apart.
- **games**: trivia points become coins through `trivia:points` (games.md §8.10), at economy's rate and with its
  two-player rule. Economy owns betting (`flip`, `slots`, later `blackjack`); games uses other command names (`roll`,
  `coinflip`) for its free versions.
- **moderation**: runs first and stops spam from earning; the economy log can share its log channel.
- **giveaways**: coin prizes with `economy:reward` from its `onWin` hook, coin entry fees with `economy:charge`, whose
  answer says whether they paid. Real-value prizes stay free to enter.
- **store**: real goods for real money, never for coins; economy's shop is server perks for coins. The store's later
  loyalty coins on a delivered order are an `economy:reward`.
- **collecting** (collecting.md, "Seams with economy"): owns pets, cards and other collections, their inventory and
  their swaps. With economy in the bot, camel-builder can make recycling pay coins (`economy:reward` with a note,
  `from: "collecting"`) and making or buying pulls cost coins (`economy:charge`), and its cards show `balanceOf`.
  Economy has no trades in v1, so coins never ride in a swap: members send coins with `/coins give`. Its
  `collecting:completed` event could pay for a finished set later.
- **tickets**: with `REQUEST_TICKET_TYPE` set, a request item opens a ticket through `tickets:open` (`from: "economy"`,
  `ref: "request:<id>"`, `answer: false`) instead of a staff post, and `tickets:closed` marks it done. No import, no
  registry read.
- **applications** and **rp-community**: a hired role is a job and can carry role pay; fines are staff takes with a
  reason. Coins on acceptance or for duty time: an `on` listener for `applications:decided` or rp-community's
  `shifts:ended` in the bot's own `custom` module, emitting `economy:reward`.
- **events/scheduler**: starts a boost for an event night.
- **welcome**, **verification**: no coins until verified needs a role check on chat, which economy skips to stay
  cheap; the template leaves it to code (or a `verification:verified` listener that marks members).
- **ai-character**, **voice-character**: may read a member's balance through a tool later (`balanceOf`); paying stays
  with staff. Voice has no game points on the bus in v1; if it emits them later, the name is `voice:points`, shaped as
  `trivia:points`.

## Review

Second author's pass (2026-10-28). What changed, and why.

**The ledger is simpler and still provably right.** The original kept a balance, a `carried` column for folded-away
records, day totals and an events table, with a rule tying all four together and a daily sweep that folded what it
deleted into `carried`. The platform makes most of that unnecessary: a bot's events run one at a time, and all of an
event's SQL is saved together or not at all (docs/bot-authoring.md). So now the balance is a plain column, each change
is recorded exactly once (routine earnings and casino games as day totals, everything else as one log line), pruning
just deletes, and the balance rule is a test, not a production mechanism. Gone: `carried`, the fold,
`ctx.sql.transaction`, and the "conditional statements only" rule (debits keep a `balance >= ?` guard as a cheap
belt). Why not a log line for every change, as the lead suggested: chat pays up to about 70 times a member a day, which
on a 50,000-member server is over a million rows a month, past the then-shared 100 MB. Day totals are the one aggregation
that pays for itself; they also feed history, the weekly board and the casino's 30-day stats. The table is now
`economy_log`, not `economy_events`, so it isn't confused with bot events or the bus. The original also recorded a
noted prize twice (day row and event), which broke its own rule; now a prize is one or the other.

**The casino was overbuilt.** v1 is coin flip and slots, both instant, one `bet()` call each. Dice did the same job as
the flip (a 50/50 with a tie). Blackjack is the only game with choices, but it alone needed a table, a timer, step
tokens, a sweep path and reset handling, and no summary of 1,721 names it. Its rules, copy and tests are kept under
Later, ready to build. I dropped the "This run" footer on Again, which needed state the design never stored.

**Odds, checked.** Flip keeps 2.5%, slots pays back 96.04% (the paytable is right), dice kept 2.2%. Blackjack under
these exact rules keeps 1.09% with the best play, by my own calculation (infinite deck; 2.4% if you never double), so
"about 1%" was right. One real bug: payouts rounded down, so a 🪙 10 flip paid 19 and the house kept 5%, not the 2.5%
the card claimed. Payouts now round up or down by chance, which makes every stated edge exact at every bet. The
principle said 1% to 4% and Section 9 said 1% to 5%; both now say what the games keep, and new games keep 1% to 5%.

**Trades are later.** In the data, trading sits with pets, fish, eggs and cards, which is the collecting template's
job. Economy's own items are roles (not tradeable) and a few trophies. Trades were also broken by their limit rule:
items counted at their shop price toward a 🪙 10,000 daily limit, so a 🪙 25,000 trophy could never be traded. The
escrow design is kept in Later in a paragraph.

**Alt rules, day one.** They block almost nobody on day one. Members keep their real join dates and balances start
at 0. I replaced the two daily limits (sent and received) with one receive limit. That's what stops a ring of alts
feeding a main, and it no longer stops a member giving their savings away. The page now says the account and join
rules bind the sender only. So anyone can send coins to a newcomer, and newcomers can still earn, buy and play.

**Day one for a 200-member server.** The shop now opens with two collectibles that need no role or permission
(before, members found an empty shop until staff acted). The first daily tells members about chat coins and work. A
zero balance says how to start. Setup asks for a casino channel, since casino cards in general chat were a top
complaint. The posted shop is a single "Open the shop" button that never goes stale. Before, the bot had to track
and edit every posted list. Deleted items stay as hidden rows, because a hard delete would have left members' items
nameless.

**Bus seams.** Economy listens to `trivia:points` (1 coin per 10 points, rounds need 2+ players, daily answers always
pay), as games.md asked, and to `leveling:level-up` (level × 100). The original's "a request item can open a ticket"
is now tickets' own bus events (tickets.md 5.9): `tickets:open` with `from: "economy"` and `answer: false`, reading
the answer `emit` gives back, and `tickets:closed` to mark the request done. It's off until camel-builder sets
`REQUEST_TICKET_TYPE`, needs no import and no registry read.

**Command names.** When this was written command events carried no group, so names had to be unique bot-wide (the
platform now carries the group; the names below stay, seams.md section 6). `history` clashed with
moderation's `/mod history`, so it's `coin-history`. `edit` would block giveaways' planned `edit`, and collecting
already took `adjust`, so staff changes are `change`. I checked the rest against every spec in docs/templates (games'
`coinflip`, `roll`, `play`, `scores`; giveaways' `start`, `end`, `reroll`, `cancel`, `list`, `bonus`; the store's
`catalog`, `orders`, `purchases`; collecting's nine; rp-community's grouped ones; tickets' six; leveling's four; core's
`settings` and `help`) and found no other clash.

**Other modules pay through the bus** (seams.md, 2026-10-28). The first version had camel-builder import
`reward()` and `charge()` from `ledger.ts` into other modules. Now they emit `economy:reward` and `economy:charge`,
whose answers say what happened, and read `balanceOf` through the registry; nothing imports the ledger. A prize without a note is a day total (trivia,
level-ups). One with a note ("Recycled 14 extras") is one log line instead, never both, and the weekly board counts
both.

**Smaller fixes.** Days now use core v2's server time zone. The `bigTransfer` setting moved to code. Copy was
rewritten where it joined ideas with colons ("Items." and "From the shop." labels on the balance card).

**For the founder or the lead to settle**
1. **Is the casino on by default?** On: it's what the 16% asking for gambling expect. It's the economy's main sink,
   and it needs no setup. Coins can't be bought or cashed out, so it isn't gambling under Discord's policy. Off: many
   economy servers are Roblox and Minecraft communities with young members. Slots on by default there is the screenshot
   a parent or a reporter posts, and on the shared app it lands on camelBot. Off costs one toggle and one setup line.
   Two middle paths: on only once staff pick a casino channel, or camel-builder asks "Do you want casino games?" as it
   builds.
2. **Should camel-builder refuse real-money wagering bots?** Refuse: deposits, bets and withdrawals in money or crypto
   are illegal without a licence in most places our users live. They're a magnet for scams and money laundering.
   camelBots would host the wagering code, and on the shared app, Discord acting against one bot can hit every camel
   bot. Allow: the most-used pure economy bot on the platform (190 people last week) does exactly this, and refusing
   loses that owner and that segment. Discord's own policy bans it only where it's illegal, so a blanket refusal is
   stricter than Discord. A middle path: allow it only on the owner's own app, never on the shared camel app.
3. **The two cuts** (blackjack and trades to Later) are my calls against the original author. Bring blackjack back
   first if the founder wants the casino to match the big bots on day one; it costs one table, one timer and about
   150 lines.

**Consistency notes for other specs:** settled in seams.md (2026-10-28). Voice has no points event in v1 (later
`voice:points`); store's loyalty coins are an `economy:reward`; verification emits `verification:verified` with
`(name, data)`; leveling emits `leveling:level-up`; giveaways' `onWin` emits `economy:reward` and `collecting:give`
rather than calling functions; collecting's swaps carry items only and coins go with `/coins give`; giveaways and
moderation emit `tickets:open`.
