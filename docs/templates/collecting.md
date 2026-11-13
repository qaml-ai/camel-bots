# Collecting and light RPG (`collecting`)

A server's own collecting game, sized for the small servers most of these bots live in. Things to collect turn up in
chat while people talk, and the first to press Catch keeps one. Everyone also gets a free pull every day, with a lucky
one every seventh day in a row. Members fill a collection, recycle extras into shards and turn shards into the ones
they're missing, swap one for one, and battle with what they have (a member, or a wild one), which levels it up. Staff
run seasonal events, drop one on demand, give and take, and block cheaters. The whole set (names, rarities, odds,
emoji or picture links, stats) is one data file camel-builder rewrites for the person's theme. Nothing is ever sold
for money.

Module id `collecting`, command group `collect`, tables `collecting_…`, customIds `collecting:…`, forms
`collecting-…`. Tier 3. Catalog `order` 57. It needs no permissions beyond posting: no `roles`, `messages`,
`moderation`, `channels` or `history`.

## 1. Who it's for

**What people build.** 104 of 1,721 published bots carry the `collect_rpg_games` key, but about half of those are
false matches (bots that "collect applications", "collect reports"). Reading the summaries of every bot with the key,
plus `story_roleplay`, `game_integration` and the rest, **47 bots are collecting or light RPG games**. 18 of them are
mainly that; the rest sit beside mini-games (18), an economy (17), leveling (7), tickets (7), moderation (6) and
giveaways (5). 21 of the 47 (45%) were used by someone other than the owner last week, 283 people in all. The two
most-used are an economy with pets and trading (120 people) and an all-in-one bot with Halloween candy games (67).

What the 47 ask for (one-line summaries, so lower bounds):

| Ask | Bots | Share | In v1 |
|---|---|---|---|
| Something to collect (creatures, cards, pets, fish, candy, eggs, loot) | 37 | 79% | yes |
| Coins or a currency beside it | 16 | 34% | shards; coins with economy |
| Battles, bosses, fights | 15 | 32% | battles that play out at once |
| Levels, upgrades, training | 13 | 28% | levels from battles |
| Quests, missions, adventures | 11 | 23% | later |
| Fishing, mining or hunting with a cooldown | 11 | 23% | the pull's wait (change 9) |
| A seasonal event (Halloween candy, Easter eggs, Christmas snowflakes) | 10 | 21% | yes |
| A shop | 10 | 21% | economy's |
| Pets to care for | 9 | 19% | out of scope |
| Trading between players | 9 | 19% | one-for-one swaps and gifts |
| A leaderboard or rankings | 8 | 17% | yes |
| Spawning in chat and catching, named outright | 6 | 13% | yes |
| Character sheets and inventories (roleplay servers) | 6 | 13% | staff give and take |

Themes: fantasy (18), anime (4), Roblox (4), food (4), pets (3), military (2), sports cards and franchise fan games (a
few). Only 2 or 3 of the 47 make pictures with AI. **Servers are tiny**: where it's known (35 bots), the median biggest
server has 8 members, the 75th percentile 36, and only 5 have 100 or more. So v1 is built for a solo player and a few
friends, and must not drown a busy server. Seasonal events matter now: it's the end of October, and a fifth of these
bots are a holiday hunt.

`game_integration` bots (game-server status, account links) and `story_roleplay` bots (AI scenes, character sheets)
are mostly other templates' work. What they share with this one is staff-managed inventories ("admin-managed
inventory", "staff give items"), which `collect adjust` covers.

**The jobs it does for a server.**
- Turns chatting into a game: a drop shows up, people race for it, the channel wakes up.
- Gives everyone a reason to come back each day (the pull and its streak).
- Gives the server its own shared thing to talk about: who found the Legendary first, who finished the set, whose
  critter wins. Themed to the server (its game, its fandom, its in-jokes).
- Gives staff an event to run for a holiday or a milestone, with one button.

**Who touches it.**
- **The owner** tells camel-builder the theme. camel-builder rewrites the set (`catalog.ts`) and the words.
- **Staff** (Manage Server) pick a drop channel if the server is busy, run events, drop one during a stream, give
  prizes, fix mistakes, and block cheaters.
- **Members** catch, pull, look at their collection, recycle and make, swap and battle.

## 2. What's out there

How the most-used bots of this kind work, from bot listings, their published guides and open-source projects (read
2026-10-28). Genre level only; nothing here is copied.

**Creature-catching bots.** Each message in a server has a small chance to spawn a creature in that channel. Members
catch it by typing its name (with a hint command for the stuck), so typing speed and knowing the roster win. Admins can
turn spawns on or off per channel and redirect every spawn to one channel. Catches carry random stats and a rare
"special colour" variant. Members pick a partner that levels up, battle each other, trade, and sell on a global
market. Collections are global (one across every server). Paid boosts raise spawn rates.

**Card-drop bots.** A member drops a set of three cards on a cooldown (8 to 30 minutes in published guides), and anyone
may grab one each with a button, on a separate grab cooldown. Activity drops add small checks (type the code shown,
pick which of six hides the card). Cards carry print numbers and condition; extras are burned for currency. Wishlists
ping members when a card they want drops. Trades are multi-item, and both confirm.

**Idle RPG bots.** Hunt, fish, mine or adventure commands on a cooldown give loot and experience. Characters have
health, gear and pets. Daily and weekly quests, bosses, raids and leaderboards keep people coming back.

**Discord itself** has no collecting. Activities run games inside voice calls; the Server Shop sells paid roles; polls
have no right answer. A text game themed to the server is still a bot's job. Discord's file links on messages expire
after about a day, and Discord's own advice to apps is to read the message again for a fresh link.

**What admins like.** Control over where spawns go, a theme that fits their server, events, leaderboards, and no setup.

**What admins and members complain about.**
- **Spam.** Spawns flooding #general; bots that post constantly in a quiet channel.
- **Auto-catchers.** Self-bots that spam messages to make spawns and catch them in milliseconds, aimed at the biggest
  global bots. The fastest clicker (or script) wins every race.
- **Useless duplicates** and **a wall at the end**: the last few rare ones take months of luck.
- **Pay to win.** Paid boosts and paid packs. Some countries treat paid random rewards as gambling, and app stores make
  games show their odds.
- **Hidden odds.** "Is the Legendary even in the pool?"
- **Global collections** make a server's own game meaningless (someone's bot farm elsewhere tops the board).
- **Trade scams** (bait and switch at the last second) and **duplication bugs** that break the game for everyone.
- **Losing everything** when a bot shuts down, and franchise bots taken down over names and art.

## 3. Principles

1. **The theme is one data file.** Everything that makes the set (items, rarities and their odds, emoji, picture
   links, stats, event sets, the words "critter" and "shards") lives in `catalog.ts`. camel-builder rewrites it for
   the person's theme and a test checks it.
2. **Fair, stated odds, the same for everyone, never for money.** Every find picks a rarity, then one item of it, at
   odds the Odds card states plainly. A lucky pull every seventh day in a row guarantees Rare or better. Nothing can be
   bought with money, and nothing can be sold for it.
3. **No wall at the end.** Every extra is worth shards, and shards make a missing one of the rarity you choose. An
   active member finishes the starter set in about three to five weeks; a casual one keeps finding new ones for about
   two months (Section 7's pacing).
4. **Drops come from people talking, and the race is one conditional write.** A run of messages from one person counts
   once every 30 seconds, so nobody makes drops alone. One drop is open at a time per server. The catch is a single
   `update … where winner is null` on the drop's row: the first press to reach the bot wins, and nothing can win twice.
   Deadlines are judged by Discord's clock (`event.at`).
5. **Nothing is ever duplicated.** One file (`owned.ts`) changes what anyone holds, with conditional statements, and
   writes a move for each change. What a member holds always equals what their moves add up to, and a test proves it.
   A swap offer is fixed once made, so there is nothing to bait and switch.
6. **Small on purpose, for small servers.** One critter a drop, one-for-one swaps, battles that play out in one click.
   Each is the version a server of 8 enjoys and a server of 5,000 survives. What busy servers or keen players want
   next (three at once, quests, turn-by-turn battles, AI pictures) is in Section 14's "Later", each with its place.
7. **Cheap and quiet.** A message costs one query, no AI and no Discord call unless it makes a drop. No AI runs at
   all. Nothing posts by itself except drops (while people chat) and the events staff start.

## 4. Out of the box

**The moment it's added** (no setup):
- **Drops are on**, in the channels the bot is added to, where people chat. The first drop comes for sure after three
  counted messages, so a new server sees it at once. After that, at most one about every 10 minutes while people talk.
  The first press of **Catch** keeps it. It runs off after 5 minutes.
- `collect pull`, `collection`, `view`, `swap`, `battle` and `collectors` work.
- The set is whatever camel-builder wrote for the owner's theme; the template's own example is **Wildwood critters**,
  24 made-up woodland critters (Section 7), with emoji pictures. A ready event set, **Lantern Night** (6), waits for
  staff to start it.
- No AI, no DMs, no roles, and no permissions beyond posting in its channels.
- The first drop in a server ends with `-# Everyone gets a free pull a day. Try collect pull. Staff can pick a drop
  channel or turn drops off in /settings.` Later drops don't.

**Day one in a 10-member friends server, with no setup.** The owner asked camel-builder for "a game where we collect
our D&D party's monsters" and added the bot to #general.
1. Nothing posts until people talk. Three messages in, the first drop appears in #general, with the hint line.
2. Ana presses Catch after 3 seconds. The drop becomes `Ana caught Gloom Wisp!` with `✨ The first Gloom Wisp anyone
   here has found.` and `-# Bo was 0.8 seconds behind.` Bo gets, privately, `Ana got there first. So close. Just 0.8
   seconds. Try collect pull for a free one today.`
3. Bo, Cy and others pull. Each gets a public card (`New for your collection. 1 of 24 found.`, `🔥 Pull again tomorrow
   to start a streak.`). Their cards' Collection and Odds buttons show the rest without anyone reading /help.
4. Over a two-hour evening of chat, about five or six more drops come, one winner each. Nobody needs a setting.
5. Someone with two of a kind finds the Swap and Battle commands from `/help` or a friend's card. Nothing else posts,
   pings or DMs anyone.

**The two-minute setup** (all optional):
1. `/settings`, **Collecting** page. In a busy server, pick a **drop channel**, so drops go there whatever channel
   people chat in. Pick **channels with no drops** (rules, venting, serious channels). Pick a **log channel** for
   staff.
2. `collect staff`. Press **Start an event** for Lantern Night (or the server's own event set), or **Drop one here**
   to show people how it works.

Defaults most servers never change: drops on at the normal rate, where people chat, 5 minutes to catch, battles and
swaps on, swaps for Discord accounts older than 14 days.

**When camel-builder builds it for someone:** it rewrites `catalog.ts` from the person's theme (20 to 40 items over
the five rarities, stats that fit, an emoji each, one-line descriptions, an https picture link each if the person has
pictures hosted somewhere), renames the words ("cards", "grab", "gems"), and renames the command group if asked
(`collect` to `cards`). The template's example set is never kept in a themed bot. Original items only (Section 12).

## 5. Members' side and staff's side

Copy below is exact, `{…}` filled in. Every string is in `copy.ts`, and the theme's words (`{one}` "critter",
`{many}` "critters", `{shards}` "shards" with 🔹) come from `catalog.ts`, so a new voice or language is two files.
Names are shown as text (escaped), never mentions, except where the ping is the point: a swap offer's other member and
a battle challenge. The platform pings users only, never roles. Amounts of shards show as `🔹 12`.

Rarity looks (from `catalog.ts`): ⚪ Common, 🟢 Uncommon, 🔵 Rare, 🟣 Epic, 🟡 Legendary. An item is written
`{emoji} **{name}**` and its rarity as `{rarity emoji} {Rarity}`. With a picture link, cards show it as the thumbnail
(drops, pulls) or a gallery (`view`).

### 5.1 Commands (group `collect`)

| Command | Description (Discord) | Who | Reply |
|---|---|---|---|
| `pull` | "Your free pull for today" | anyone | public card; refusals private |
| `collection [member]` | "Your collection, or a member's" | anyone | public card |
| `view item` | "Look at one up close" | anyone | public card |
| `swap member give [get]` | "Offer a member a swap" | anyone | public offer card; refusals private |
| `battle [member] [with]` | "Battle a member, or a wild one" | anyone | public card; refusals private |
| `collectors` | "The server's top collectors" | anyone | public card |
| `adjust action member [item] [count]` | "Give, take, reset or block" | `requires: ["manageServer"]`, `ephemeral` | private |
| `staff` | "Events, drops and resets" | `requires: ["manageServer"]`, `ephemeral` | private staff card |

Options: `collection` `member` "Whose collection". `view` `item` "Its name" (required). `swap` `member` "Who to swap
with" (required), `give` "Which of yours you give" (required), `get` "Which of theirs you want (none for a gift)".
`battle` `member` "Who to battle (none for a wild one)", `with` "Which of yours fights (none for your strongest)".
`adjust`: `action` "What to do" (required; choices Give an item, Take an item, Give shards, Take shards, History,
Reset, Block, Unblock, with short values), `member` "Who" (required), `item` "Which item", `count` "How many (1 if
empty)". About 655 characters of command text by a count of the above (leveling: 386; the test allows 700). Command
names avoid every other template's (`daily`, `give`, `trade`, `items`, `shop`, `top`, `pick`, `roll`, `rank`, `edit`,
`manage`, `points`). Command names in copy (`collect pull`) show in code style in Discord.

Off-limits answers, private, before anything else: in a DM, `Collections are kept per server. Use this in one.`;
blocked, `Staff have blocked you from collecting here.`; a feature turned off, `Battles are off in this server.` (or
Swaps); a bot as `member`, `Bots don't collect.`

**Typed item names** (`view`, `swap`, `battle`, `adjust`) are matched in code (`find.ts`): case, accents, punctuation
and spaces don't matter, an id works, and a unique start works (`ember` finds Ember Fox). Members' lookups only match
items someone in the server has found, so names of undiscovered ones never leak (`give` and `with` match only the
member's own). No match: `I don't know that one. Did you mean Ember Fox?` (the closest one or two, by spelling) or `I
don't know that one.` Unfound for everyone here: `Nobody here has found that one yet. Keep looking.`

### 5.2 Drops

**When one comes.** Only messages from people in a server count: not bots, not DMs, not channels with no drops, and not
messages addressed to this bot (those are conversations with it, and may come from channels it isn't added to). A
message addressed to another camel bot still counts (a person talking here). A run of messages from one person counts
once every 30 seconds. The first drop in a server comes at the third counted message. After that, the next can come
once the rate's wait has passed and enough counted messages have come in; then each counted message has the rate's
chance. One drop is open at a time per server.

| Rate (`dropRate`) | Wait after a drop | Counted messages first | Then each message |
|---|---|---|---|
| Often | 5 minutes | 3 | 1 in 4 |
| Normal (default) | 10 minutes | 5 | 1 in 6 |
| Rarely | 30 minutes | 8 | 1 in 10 |

A busy channel gets about 5 drops an hour at Normal; a quiet one gets none until people talk. An event moves the rate
one step up (Rarely to Normal, Normal to Often; Often stays).

**Where.** In the drop channel when one is set; else in the channel of the message that made it.

**What drops.** One item, rolled as in 5.4's Odds. During an event, it has an even chance to come from the event set.

**The drop** (layout, accent the rarity's colour; with a picture link, it's the thumbnail):

> ## 🌿 A wild Ember Fox appeared!
> 🔵 Rare
> First to press Catch keeps it. It runs off <t:…:R>.
> [🫳 Catch]

The heading and the button's label come from `catalog.ts` (`A wild {name} appeared!`, `Catch`).

**Caught** (the same message, edited; the button goes):

> ## 🦊 Ana caught Ember Fox!
> 🔵 Rare. Caught in 2.4 seconds.
> ✨ The first Ember Fox anyone here has found.
> -# Bo was 0.4 seconds behind.

- The third line is the first of these that's true for Ana: `✨ The first {name} anyone here has found.`, `New for
  Ana's collection. {n} of {total} found.`, or `Ana has {n} now.` Completing a set adds `🎉 That's every {set name}
  {one}!`
- The small line is added by the first other press, if any: `Bo was 0.4 seconds behind.`, or `Bo pressed at almost
  the same moment.` when Bo's press is no later than Ana's by Discord's clock (presses can reach the bot out of order).
- Times are from the drop's message id to the press's `event.at`, both Discord's clock.

**Someone else pressed** (private): `Ana got there first.`, then ` So close. Just 0.3 seconds.` within a second (or `
You pressed at almost the same moment.` as above), then ` Try collect pull for a free one today.` while the presser
has never pulled. A second press by the winner: `You caught this one.`

**Got away** (edited by the timer, 5 minutes after posting): `## 🍃 Ember Fox got away.` / `Nobody caught it this
time.` A press with `event.at` after that: `It got away before you pressed.` A drop whose row is gone (a lost event):
`This one got away.` An item since removed from the catalog: `This one isn't in the set any more.`

### 5.3 The daily pull (`collect pull`)

Ready 20 hours after the last one (so the time doesn't drift later each day). A streak holds while pulls are at most 48
hours apart. Every seventh pull in a row is lucky: Rare or better.

> ## 🎁 Ana's pull
> 🦊 **Ember Fox** · 🔵 Rare
> New for your collection. 19 of 24 found.
> 🔥 4 days in a row. Day 7 is a lucky pull.
> [Collection] [Odds]
> -# Next pull <t:…:R>.

- Instead of the "New" line: `You have 3 now.` First finds and completed sets add the same lines as a catch.
- The streak line: day 1, `🔥 Pull again tomorrow to start a streak.`; from day 2, `🔥 {n} days in a row. Day {next
  multiple of 7} is a lucky pull.`; lucky, the heading is `## 🍀 Ana's lucky pull` and the line `🔥 {n} days in a row,
  so this one was Rare or better.` A broken streak adds `Your 6-day streak ended, so it starts again today.`
- Not ready (private): `You've had today's pull. The next one is ready <t:…:R>. Pull before <t:…:f> to keep your 4-day
  streak.` (no streak: the first two sentences only).

### 5.4 The collection (`collect collection [member]`)

> ## 📖 Ana's collection
> **Wildwood critters** · 19 of 24 found ▰▰▰▰▰▰▰▰▱▱ 79%
> ⚪ 10 of 10 · 🟢 6 of 7 · 🔵 2 of 4 · 🟣 1 of 2 · 🟡 0 of 1
> 🔹 37 shards · 14 extras · ⚔️ 5 wins, 2 losses
> 🐌 Moss Snail ×4 · level 2
> 🦀 Pebble Crab
> ▫️ ??? · 🟢 Uncommon
> ▫️ Mist Swan · 🔵 Rare
> 🦊 Ember Fox · 1 offered in a swap
> 🐸 Puddle Frog · none now
> … (12 a page, the set's order)
> [Pick a set ▾] (only with more than one set found or on)
> [◀] [1 / 2] [▶]
> [Recycle extras] [Make one] [Odds] [Pull]
> -# Extras are copies beyond your first. Recycle them for shards, or swap them.

- A missing item shows `▫️ ??? · {rarity}` until someone in the server has found one, then its name. A count of 1
  shows no `×1`; a found one with no copy left (swapped or recycled away) shows `none now` and still counts as found.
  Level shows from level 2. The wins part shows once they've battled a member.
- A completed set's line ends `🎉 Complete.`
- Another member's card has the pager and set select only; its pager works for anyone (it pages that card).
- **Recycle extras**, **Make one**, **Odds** and **Pull** always act for whoever presses them, privately, so a card in
  chat is everyone's shortcut.
- Nobody to show: `Ana hasn't found anything yet.` / for yourself, `You haven't found anything yet. Try collect pull.`

**Recycle extras** (private confirm):

> **Recycle 14 extras for 🔹 31 shards?** You keep one of each. Copies offered in a swap stay.
> [Recycle 14] [Cancel]

Done: `♻️ Recycled 14 extras for 🔹 31 shards. You have 🔹 68.` Nothing to recycle: `You have no extras. An extra is any
copy beyond your first.` What it recycles is counted again at the click, so a double click or a copy that arrived
meanwhile does no harm, and the message says the real numbers.

**Make one** (private):

> ## ✨ Make one you're missing
> You have 🔹 68. Making one gives you a missing one of that rarity, picked at random.
> [⚪ Common · 🔹 5] [🟢 Uncommon · 🔹 15] [🔵 Rare · 🔹 40] [🟣 Epic · 🔹 100] [🟡 Legendary · 🔹 250]
> -# Lantern Night ones can't be made. Find them during the event.

A button is disabled when nothing of that rarity is missing or the shards aren't enough (the event line shows only when
the catalog has event sets). Pressing one: `**Make a missing Rare for 🔹 40?** You're missing 2 Rares. You'll get one of
them, picked at random.` [Make it] [Back]. Done: `✨ You made a 🦢 **Mist Swan**. You have 🔹 28 left.` plus first-find
and complete lines. Refused at the click: `You have 🔹 31 now, which isn't enough.` · `You're not missing any Rares now.`
· a second click on the same confirm, `This was done already.` "Missing" means never found.

**Odds** (private, worked out from `catalog.ts` and the server's event):

> ## 🎲 How finding works
> Every pull and drop picks a rarity first, then one of that rarity. Each one of a rarity is as likely as the others.
> ⚪ Common 55%. 10 of them, 5.5% each.
> 🟢 Uncommon 27%. 7 of them, about 3.9% each.
> 🔵 Rare 12%. 4 of them, 3% each.
> 🟣 Epic 5%. 2 of them, 2.5% each.
> 🟡 Legendary 1%. 1 of them, 1%.
> 🍀 Every seventh pull in a row is Rare or better. Then Rare is about 67%, Epic 28% and Legendary 6%.
> ♻️ Recycling an extra gives 🔹 1, 3, 8, 20 or 50 by rarity. Making a missing one costs 🔹 5, 15, 40, 100 or 250.
> -# The same odds for everyone. Nothing here can be bought or sold for money.

During an event a line is added: `🏮 Lantern Night is on. Half of all finds come from its 6, at the same odds.` A
rarity with no items is left out and the others share its chance, which the card shows.

### 5.5 One item up close (`collect view item`)

> ## 🦊 Ember Fox
> 🔵 Rare · Wildwood critters
> Its tail glows like a coal when it's happy.
> ❤️ 82 health · ⚔️ 17 attack · 💨 14 speed
> You have 2, at level 3 (40 of 150 to level 4). At that level it's ❤️ 95 · ⚔️ 19 · 💨 14.
> First found here by Bo <t:…:R>. 9 members have one.
> (gallery: its picture, when it has a link)

Without one: `You don't have one yet.` No buttons: battling and swapping it are commands (`battle with:`, `swap
give:`).

### 5.6 Swaps (`collect swap member give [get]`)

One offer, fixed once made: one copy of one of yours for one copy of one of theirs, or a gift with `get` left empty.
The copy you give is taken out at once and held by the offer, so it can't be recycled, given or offered twice, and
goes back to you if the offer ends without a swap.

> ## 🤝 Bo offers @Ana a swap
> **Bo gives** 🦊 Ember Fox · 🔵 Rare
> **Ana gives** 🐸 Puddle Frog · ⚪ Common
> [Accept] [Cancel]
> -# Only Ana can accept. Either of them can cancel. It closes <t:…:R>.

A gift reads `## 🎁 Bo wants to give @Ana a gift` / `🦊 **Ember Fox** · 🔵 Rare`, with the same buttons and line.

- **Accept** (Ana only). The swap happens in that click. The card becomes `## ✅ Swapped` / `Bo gave 🦊 Ember Fox. Ana
  gave 🐸 Puddle Frog.` (a gift: `## ✅ Gift accepted` / `Ana got 🦊 Ember Fox from Bo.`), plus first-find and
  completed-set lines. Ana with no free Puddle Frog by then: `You don't have a Puddle Frog free any more, so this swap
  can't happen yet.` (the offer stays open).
- **Cancel** (either). Bo: `Bo took the offer back. The Ember Fox went back to Bo.` Ana: `Ana said no thanks. The
  Ember Fox went back to Bo.` Ten minutes untouched: `The offer closed. The Ember Fox went back to Bo.`
- Anyone else pressing: `This swap is between Bo and Ana.` Bo pressing Accept: `Only Ana can accept. You can cancel.`
  A finished one: `This swap is over.`

Refusals when making the offer (private), in order: `You can't swap with yourself.` · `Bots don't collect.` · `Swaps
are off in this server.` · `Staff have blocked you from collecting here.` · `Staff have blocked Ana from collecting
here.` · `Your Discord account is too new to swap. You can from <t:…:R>.` (account age from the user id,
`swapAccountAge`) · `Ana's Discord account is too new to swap yet.` · `You have an offer open already. It closes
<t:…:R>, or you can cancel it.` · `You have no Ember Fox free to give.` · `Ana has no Puddle Frog free to swap.` ·
`That's the same one on both sides. Pick another.` The block and account checks run again at Accept; failing then
cancels the offer and gives the copy back.

### 5.7 Battles (`collect battle [member] [with]`)

A battle plays out in one go. Each side brings one: the one named in `with`, or their strongest with a copy free (by
power, `health ÷ 4 + attack × 2 + speed` at their level, rounded down). Nothing is locked or lost.

**A wild battle** (no `member`). A wild one of the main set at the fighter's rarity (70%) or one step either side (15%
each), at its level, give or take one. The result is the reply:

> ## 🏆 Bo's Ember Fox beat a wild Pond Turtle!
> 🦊 Ember Fox (level 3) vs 🐢 Pond Turtle (level 2)
> Ember Fox struck first for 17.
> Pond Turtle landed a lucky hit for 15.
> Ember Fox won in round 6, with 21 of 95 health left.
> Ember Fox gets 30 toward level 4. Bo gets 🔹 2. 3 of today's 5 wild battles left.
> [How battles work]

A loss reads `## 🍃 The wild Pond Turtle won.`, and the fighter gets 10 toward its level. Five wild battles a day,
the server's day (core v2's time zone, UTC until one is set): `That's today's 5 wild battles. More <t:…:R>.`

**A challenge** (`member`):

> ## ⚔️ Bo challenges @Ana
> Bo brings 🦊 **Ember Fox** (level 3, power 75).
> [Accept] [No thanks]
> -# Ana's strongest one fights. The challenge ends <t:…:R>.

Only Ana may press (others: `This challenge is for Ana.`). **Accept** plays it at once and the card becomes the result
(`## 🏆 Bo's Ember Fox wins!` / `🦊 Ember Fox (level 3) vs 🐌 Moss Snail (level 5)` / the lines / `Ember Fox gets 30
toward level 4. Moss Snail gets 10.`). **No thanks**: `Ana said no thanks.` Two minutes untouched: `The challenge ran
out.` (a press after: `This challenge ran out.`). Wins and losses against members go on the Battlers board.

**The play-by-play** is at most three lines: who struck first, the first lucky hit if any, and the finish. Finishes:
`{a} won in round {n}, with {h} of {max} health left.` · `After 10 rounds, {a} had more of its health left, so {who}
wins.` · a draw, heading `## 🤝 A draw` and `After 10 rounds, both had the same share of health left.`

**The rules** (`battles.ts`, one pure function `fight(a, b, rng)`; **How battles work** shows them privately):

> ## How battles work
> Your strongest one fights, or the one you name with `with`.
> Each round, the faster one strikes first, then the other strikes back.
> A strike does about its attack. One strike in eight is a lucky hit, for half as much again.
> The first one out loses. After 10 rounds, the one with more of its health left wins.
> The winner gets 30 toward its next level, and the other one 10.

Exactly: a strike is `attack × random 0.85 to 1.15`, rounded, at least 1; a lucky hit (1 in 8) is that × 1.5, rounded.
Equal speed: a coin flip each round. A knock-out stops the round. Stats at level L are health and attack ×
`1 + 0.08 × (L − 1)`, rounded down; speed stays.

Refusals (private): `You can't battle yourself. Leave out the member for a wild one.` · `Battles are off in this
server.` · `You need one to battle with. Try collect pull.` · `Ana has nothing to battle with yet.` · `You have a
challenge open already. It ends <t:…:R>.` · `You have no Ember Fox to battle with.` (for `with`). At Accept, each
side's fighter is read again: one that's gone since (swapped away) is replaced by the strongest left.

### 5.8 Leaderboards (`collect collectors`)

> ## 🏆 Top collectors
> 1. **Ana** · 24 of 24 🎉
> 2. **Bo** · 21 of 24
> … 10 a page
> [Collectors] [Battlers] [◀] [1 / 4] [▶]

- **Collectors**: kinds found in the main set; ties go to whoever reached it first.
- **Battlers**: wins against members, then fewer losses.

Stored display names, never mentions, so nobody is pinged; blocked members are left off. Nobody yet: `Nobody has found
anything yet. Try collect pull.`

### 5.9 The staff card (`collect staff`, private)

> ## Collecting
> **Wildwood critters** · 24 to find, plus Lantern Night (6). 41 members collect here.
> Drops are on, at the normal rate, where people chat.
> No event is on.
> [Start an event] [Drop one here] [Reset everyone]
> -# Drop rate and channels are in /settings. Give, take or block with collect adjust.

Every button edits this private card. It is a private reply to a Manage Server command, as leveling's reset button is,
so only that staff member sees or presses it and no other check is needed.

- **Start an event** (shown when the catalog has event sets) opens `collecting-event`: `Which event` (select, each
  event set), `How long` (short, optional, placeholder `3d`, empty means 3 days, from 1h to 14d), `Announce it here`
  (checkbox, on by default). Started: `🏮 Lantern Night is on until <t:…:f>.` and, if announced, a public post in that
  channel (purpose `events`): `## 🏮 Lantern Night has started!` / `For the next 3 days, Lantern Night's 6 critters
  turn up in drops and pulls, and drops come more often. It ends <t:…:R>.` A bad length: `Say how long as 1h to 14d,
  like 3d or 12h.` One event at a time: `Lantern Night is on until <t:…:f>. End it first.`
- During an event the card shows `🏮 Lantern Night is on until <t:…:f>. 34 found so far.` and [End the event].
  Ending (the button, or the timer): a post where it was announced, `🏮 Lantern Night is over. 34 were found by 12
  members.`, and a log line.
- **Drop one here** posts a drop in this channel now, whatever the rate's wait, and restarts the wait. `Dropped it.`
  Where the bot can't post: `I can't post here. Add me to this channel first.` A drop already open: `A drop is still
  open in #general. It runs off <t:…:R>.`
- **Reset everyone**: `**Reset everyone's collections?** Every member's items, shards, levels, streaks and wins go, and
  so do the first finds. Open swaps and challenges end. Settings stay. This can't be undone.` [Reset everything]
  [Cancel]. Done: `Reset 41 members. A fresh start.` and a log line.

### 5.10 Staff changes (`collect adjust`, private)

| Action | Reply |
|---|---|
| Give an item | `Gave Ana 2 × 🦊 Ember Fox. She has 3 now.` |
| Take an item | `Took 1 × 🦊 Ember Fox from Ana. She has 2 now.` More than she has free takes what's free: `She only had 1 free. 1 is offered in a swap.` |
| Give shards / Take shards | `Ana has 🔹 120 now. That's 🔹 50 more.` (taking stops at 0 and says so) |
| History | Her last 20 moves: `<t:…:R> Caught 🦊 Ember Fox.` · `Pulled 🐌 Moss Snail.` · `Recycled 6 extras for 🔹 14.` · `Made 🦢 Mist Swan for 🔹 40.` · `Swapped 🦊 Ember Fox to Bo.` · `Got 🐸 Puddle Frog from Bo.` · `Staff (Cy) gave 2 × 🦊 Ember Fox.` |
| Reset | A confirm: `Reset Ana's collection? Her items, shards, levels, streak and wins go.` [Reset Ana] [Cancel] |
| Block | `Ana is blocked from collecting. She can't catch, pull, battle or swap until you unblock her. Her collection stays.` |
| Unblock | `Ana can collect again.` |

- `item` is needed for Give and Take (`Say which item.`), and matched as in 5.1, over every item. `count` from 1 to
  1,000 for items and 1 to 1,000,000 for shards (`The count must be a whole number from 1 to 1,000.`).
- Staff gifts count as finds (found counts and first finds) but are never announced publicly.
- A mistake is fixed with the opposite action (Take what was given). Every change is a move (`staff_give` or
  `staff_take`, with who did it) and a log line: `🧾 Cy gave Ana 2 × Ember Fox.`
- Pronouns: `copy.ts` uses the member's name instead of `She` and `her` (`Ana has 3 now.`); the table shortens it.

### 5.11 The log channel (when set)

One line each, via `core.post` (purpose `log`): staff changes, blocks, resets, events starting and ending, and Epic and
Legendary finds (`🟡 Ana found **Grove Dragon** (Legendary) in a drop.`). Nothing else.

### 5.12 Who may press what

| Control | Who | How it's checked |
|---|---|---|
| Catch | anyone not blocked | the conditional update on the drop row; blocked from the member row |
| Collection's Recycle, Make, Odds, Pull; the pull card's buttons | whoever presses, for themselves | act on `event.user` only, answer privately |
| Collection and leaderboard pagers, How battles work | anyone | they only page a public card or answer privately |
| Swap Accept | the offer's receiver | user id against the swap row |
| Swap Cancel | the offer's two members | user id against the swap row |
| Challenge Accept, No thanks | the challenged member | user id against the battle row |
| Recycle and Make confirms | the member | they're on that member's private reply |
| Staff card buttons and its form, adjust's Reset confirm | staff | they're on private replies to `requires: ["manageServer"]` commands |

No public button needs `core.isStaff`, so the module asks for no `roles` permission.

## 6. Settings

`/settings`, Collecting page, in this order:

| Key | Kind | Default | Why |
|---|---|---|---|
| `drops` | toggle | on | Drops in chat. Off: pulls, battles and staff drops still work. |
| `dropRate` | choice: often, normal, rarely | normal | How often (5.2's table). Plain words, no numbers to tune. |
| `dropChannel` | channel | none (where people chat) | Busy servers send every drop to one channel. |
| `noDropChannels` | channels | none | Messages here count for nothing, and drops never show here. |
| `battles` | toggle | on | |
| `swaps` | toggle | on | |
| `swapAccountAge` | duration 0–90d | 14d | Discord accounts newer than this can't swap (alts feeding a main). |
| `logChannel` | channel | none (off) | Staff changes, events and big finds. |

`panelText` adds `**Set** Wildwood critters, 24 · **Event sets** Lantern Night (6) · **Event** none` and `-# Start
events and drops with collect staff.` Problems show at the top: `drops`, `events`, `log`.

**In code, not in /settings** (camel-builder changes these):
- `catalog.ts`: the set, rarities (odds, recycle values, make costs, colours), event sets, the words, pictures
  (`emoji` or `links`).
- `rules.ts`: the pull's 20-hour wait, 48-hour streak and lucky 7th; the drop rates' numbers, the first drop's three
  messages, 30 seconds a person, 5 minutes to catch; levels (50 × level to the next, 10 at most, +8% health and attack
  a level); battle numbers (10 rounds, 1 in 8 lucky, 30 and 10 toward a level, 5 wild battles a day, 🔹 2 a wild win,
  2 minutes to accept); swaps (10 minutes); events (1 hour to 14 days, 3 days if empty, half of finds from the set).
- `seams.ts`: what recycling pays with economy in the bot, a pull's coin price, the level a rarity needs with
  leveling, a trivia winner's pull and welcome's starter (Section 8).

## 7. Data

### The catalog (`catalog.ts`, the one file camel-builder rewrites)

```ts
export const COLLECTION = {
  name: "Wildwood critters",           // the main set
  one: "critter", many: "critters",    // in every message
  shards: { name: "shards", emoji: "🔹" },
  appeared: "A wild {name} appeared!", // a drop's heading
  catchLabel: "Catch",
  pictures: "emoji",                   // "emoji" | "links" (each item's `picture`, an https image link)
} as const;

export const RARITIES = [
  { id: "common",    name: "Common",    emoji: "⚪", chance: 55, recycle: 1,  make: 5,   color: 0x99aab5 },
  { id: "uncommon",  name: "Uncommon",  emoji: "🟢", chance: 27, recycle: 3,  make: 15,  color: 0x57f287 },
  { id: "rare",      name: "Rare",      emoji: "🔵", chance: 12, recycle: 8,  make: 40,  color: 0x3498db },
  { id: "epic",      name: "Epic",      emoji: "🟣", chance: 5,  recycle: 20, make: 100, color: 0x9b59b6 },
  { id: "legendary", name: "Legendary", emoji: "🟡", chance: 1,  recycle: 50, make: 250, color: 0xf1c40f },
] as const;

export const ITEMS: Item[] = [
  { id: "moss-snail", name: "Moss Snail", rarity: "common", emoji: "🐌", hp: 70, attack: 8, speed: 2,
    about: "Slow and patient. Its shell is a tiny garden." },
  // … every item; `picture: "https://…"` with pictures "links"
];

export const EVENT_SETS: EventSet[] = [
  { id: "lantern-night", name: "Lantern Night", emoji: "🏮", items: [ /* as ITEMS */ ] },
];
```

Ids are what the database keeps: renaming an item is free, changing its id loses it from everyone's collection, and an
id is never reused. A removed item stays in the tables, hidden, and counts for nothing; re-adding the id brings it back.
`tests/templates-collecting.test.ts` checks the catalog: ids unique across sets and of 1–40 lowercase letters, digits
and `-`; names 1–40 characters and unique; every rarity used exists; chances whole and adding up to 100; every item has
an emoji and positive whole stats (health 1–999, attack and speed 1–99); with `links`, every item has a `picture` that
is https and not a Discord file link (`cdn.discordapp.com` or `media.discordapp.net` attachments, which stop working
after about a day); at most 200 items in all and 50 a set; at most 25 event sets (the form's select).

**The example set** (original, neutral, made for this template; camel-builder replaces it):

| Id | Name | Rarity | Emoji | ❤️ | ⚔️ | 💨 | About |
|---|---|---|---|---|---|---|---|
| moss-snail | Moss Snail | common | 🐌 | 70 | 8 | 2 | Slow and patient. Its shell is a tiny garden. |
| pebble-crab | Pebble Crab | common | 🦀 | 64 | 10 | 5 | Collects shiny pebbles and won't share them. |
| dew-moth | Dew Moth | common | 🦋 | 48 | 9 | 12 | Only flies at dawn, when the grass is wet. |
| thistle-mouse | Thistle Mouse | common | 🐭 | 50 | 10 | 11 | Its fur is soft. Its tail is not. |
| puddle-frog | Puddle Frog | common | 🐸 | 56 | 11 | 8 | Every puddle is the best puddle. |
| acorn-squirrel | Acorn Squirrel | common | 🐿️ | 52 | 10 | 10 | Has buried more acorns than it can remember. |
| reed-duckling | Reed Duckling | common | 🐤 | 54 | 9 | 9 | Follows anyone who walks by the pond. |
| clover-bunny | Clover Bunny | common | 🐇 | 50 | 9 | 13 | Lucky, or so it keeps saying. |
| bark-beetle | Bark Beetle | common | 🪲 | 66 | 11 | 4 | Strong for its size. Very strong. |
| drizzle-worm | Drizzle Worm | common | 🪱 | 60 | 8 | 6 | Comes out to dance when it rains. |
| bramble-hedgehog | Bramble Hedgehog | uncommon | 🦔 | 80 | 12 | 6 | Hides in hedges and grumbles at birds. |
| brook-otter | Brook Otter | uncommon | 🦦 | 72 | 13 | 11 | Juggles stones when it thinks nobody is looking. |
| dusk-bat | Dusk Bat | uncommon | 🦇 | 62 | 13 | 14 | Wakes up when everyone else goes to bed. |
| honey-cub | Honey Cub | uncommon | 🐻 | 88 | 13 | 5 | Sticky paws. Big heart. |
| fern-lizard | Fern Lizard | uncommon | 🦎 | 66 | 12 | 12 | Its frills look just like fern leaves. |
| pond-turtle | Pond Turtle | uncommon | 🐢 | 96 | 10 | 3 | Has seen everything twice. |
| meadow-goat | Meadow Goat | uncommon | 🐐 | 78 | 13 | 8 | Will climb anything, including you. |
| ember-fox | Ember Fox | rare | 🦊 | 82 | 17 | 14 | Its tail glows like a coal when it's happy. |
| frost-hare | Frost Hare | rare | 🐰 | 74 | 16 | 18 | Leaves frosty footprints, even in summer. |
| mist-swan | Mist Swan | rare | 🦢 | 80 | 16 | 13 | Seen on foggy lakes, then gone. |
| iron-boar | Iron Boar | rare | 🐗 | 100 | 17 | 7 | Its tusks ring like bells when it runs. |
| starlit-owl | Starlit Owl | epic | 🦉 | 96 | 21 | 15 | Its feathers hold a little piece of the night sky. |
| crystal-stag | Crystal Stag | epic | 🦌 | 110 | 22 | 12 | Its antlers chime in the wind. |
| grove-dragon | Grove Dragon | legendary | 🐉 | 140 | 27 | 14 | Sleeps under the oldest tree. Some say it is the tree. |

**Lantern Night** (event set): lantern-moth Lantern Moth (common, 🏮, 50/10/12, "Follows any light, especially
yours."); candle-mouse Candle Mouse (common, 🕯️, 52/10/10, "Carries a candle stub everywhere."); pumpkin-toad Pumpkin
Toad (uncommon, 🎃, 84/12/5, "Lives in a pumpkin. Won't move out."); maple-squirrel Maple Squirrel (uncommon, 🍁,
64/13/13, "Its tail turns red in autumn."); moon-hare Moon Hare (rare, 🌕, 78/17/17, "Only comes out on bright
nights."); night-wisp Night Wisp (epic, 👻, 90/22/16, "A friendly little light that leads you home.").

**Pacing** (what the numbers aim for, from a simulation of the example set's odds, recycle values and make costs, with
the lucky 7th, making the cheapest missing one whenever shards allow; 2,000 runs each):

| Finds a day | Who | Days to finish the 24 (median, middle half) |
|---|---|---|
| 4 | keen, in an active server | 19 (14 to 27) |
| 3 | active | 24 (18 to 34) |
| 2 | regular | 34 (25 to 49) |
| 1.5 | casual | 42 (31 to 59) |

In a 10-member server a regular finds about 2 or 3 a day (one pull, a share of the evening's drops). Without Make, 3 a
day takes a median 36 days, with a long tail: Make is what removes the wall. Wild battles add at most 🔹 10 a day,
which takes about two days off. Change the pace with `chance`, `recycle` and `make` in `catalog.ts`.

### Tables

All keys start with `guild_id`; Discord ids are TEXT; item ids are the catalog's; times are epoch ms.

| Table | Key | What |
|---|---|---|
| `collecting_members` | guild_id, user_id | `name` (display name at last activity), `shards`, `carried_shards` (pruned moves' total), `pull_at`, `streak`, `found` (kinds of the main set found), `found_at` (when `found` last rose), `wins`, `losses`, `wild_day`, `wild_today`, `blocked`. Index (guild_id, found desc, found_at). |
| `collecting_owned` | guild_id, user_id, item_id | `qty` (copies free now; 0 once all are offered or gone, and the row stays: it is "found"), `carried` (pruned moves' total), `level`, `progress`, `found_at`, `how` (pull, drop, made, swap, staff, prize). Index (guild_id, item_id). |
| `collecting_moves` | guild_id, id | Every change to what someone holds: `user_id`, `at`, `kind` (caught, pulled, made, recycled, held, returned, swapped, battle, staff_give, staff_take, prize, reset), `item_id` (null for shards), `delta`, `shards`, `other_id`, `staff_id`, `ref` (drop, swap). Index (guild_id, user_id, id desc). |
| `collecting_seen` | guild_id, item_id | The first find here: `user_id`, `at`. |
| `collecting_done` | guild_id, user_id, set_id | When they completed a set: `at`. |
| `collecting_servers` | guild_id | Drop state: `activity` (counted messages since the last drop), `last_user`, `last_at`, `next_drop_at`, `drops` (in all, for the first drop and its hint), and the event: `event_id`, `event_set`, `event_ends`, `event_channel`. |
| `collecting_drops` | guild_id, id | `channel`, `message_id`, `item_id`, `posted_at` (from the message id), `expires_at`, `winner`, `won_at`, `runner_up`, `runner_ms`, `status` (open, caught, gone). Index (guild_id, status). |
| `collecting_swaps` | guild_id, id | `a` (giver), `b`, `give_item`, `get_item` (null for a gift), `status` (open, done, cancelled, expired), `channel`, `message_id`, `expires_at`. Index (guild_id, a, status), (guild_id, b, status). |
| `collecting_battles` | guild_id, id | A challenge: `a`, `b`, `a_item`, `status` (challenge, done, declined, expired), `channel`, `message_id`, `expires_at`, `result` (JSON, once played). Wild battles keep no row. |
| `collecting_events` | guild_id, id | `set_id`, `starts_at`, `ends_at`, `ended_at`, `started_by`, `finds`, `finders`, `channel`. |
| `collecting_pending` | guild_id, id | One-use confirms (make, reset one, reset everyone): `user_id`, `kind`, `data` (JSON), `expires_at`. |
| `collecting_counters` | guild_id, name | `next`: short ids for drops, swaps, battles, events, moves, pending. |

**The holdings rule.** For every member and item, at every moment: `qty` + copies held in their open offers =
`carried` + the sum of their kept moves' `delta` for that item; and `shards` = `carried_shards` + the sum of their kept
moves' `shards`. Both are ≥ 0. A test checks it after a random run (Section 13), and again after a prune.

**Kept, and for how long.** Members, owned rows, first finds and completed sets until a reset. Moves 90 days (enough
for a dispute); the daily sweep folds what it prunes into `carried` and `carried_shards`, so the rule still holds.
Drops 30 days. Finished swaps and challenges 30 days. Events a year. Pending confirms until they expire (15 minutes).
No message text is ever stored: the drop counter keeps the last counted person's id and time only. A reset deletes the
server's members, owned rows, moves, first finds, completed sets, open and finished swaps and challenges, and writes
one `reset` move (user `*`). A member reset does the same for one member, and first cancels offers made to them, giving
the givers' copies back.

**Size.** About one owned row per member per kind. A 50,000-member server with 3,000 players and 30 kinds holds about
90,000 owned rows and 100,000 moves at a time: around 15 MB of the bot's 400 MiB, which all its servers share. A reset
there is one delete per table, well inside an event.

## 8. Using the platform well

### Where each piece fits

- **Message handler** (passive: it reads every message to count activity, and answers none). It skips messages that
  address this bot (`mentionsBot`), which also keeps draft-lint content. `messageEvents` stays "all" (the default);
  core v2's compose merge keeps it when another module asks for "addressed".
- **Layouts** for every card: `card()`, a section with the drop's Catch, `pager`, a gallery for `view` with a link.
- **One form** in the manifest: `collecting-event` (its select built from `EVENT_SETS`).
- **core.timers**: a drop's end (`drop`, 5 minutes and 3 seconds after posting), an offer's expiry (`swap`, 10
  minutes), a challenge's end (`battle`, 2 minutes), an event's end (`event`). Timers tidy up; they never decide.
  Clicks check deadlines themselves, by `event.at`.
- **core.post**: drops, event posts, the log. Its refusal counting stops drops to a channel the bot can't post in, and
  shows why in /settings.
- **The sweep**: core v2's hourly `sweep` hook, on its `daily` run (no manifest schedule of its own): settles
  offers, challenges, drops and events whose timers didn't fire, then folds and prunes old rows, in batches while
  `core.timeLeft()` allows, carrying on the next day.
- **No queue**: nothing acts on many members at once (reset is SQL only).
- **No `ctx.decide`, `ctx.ai`, `ctx.images` or agents.** Every rule here is exact, instant and free, and members type
  nothing but item names, which code matches. camel-builder is the AI that writes the set. `ctx.decide` comes in only
  with a typed-name catch mode (change 12).

### The cheap path for every message

After core's two queries for the event: skip DMs, bots, messages addressed to this bot, drops off and no-drop channels
(no query). Then one statement:

```sql
insert into collecting_servers (guild_id, activity, last_user, last_at) values (?, 1, ?, ?)
on conflict (guild_id) do update set activity = activity + 1, last_user = excluded.last_user, last_at = excluded.last_at
where collecting_servers.last_user <> excluded.last_user or collecting_servers.last_at <= ?   -- now - 30 s
returning activity, next_drop_at, drops, event_set, event_ends
```

No row back (the same person within 30 seconds), or the wait not over, or too few counted messages, or the chance says
no: done. That is one query and no Discord call for nearly every message. A drop adds about five queries and one
`core.post`.

### Drops, and fairness when many press at once

1. **The first drop.** With `drops` 0, the third counted message makes one, with no wait and no roll.
2. **One drop at a time.** `next_drop_at` = posted + the larger of the rate's wait and 5 minutes. Staff drops set it
   too, and refuse while one is open.
3. **Id, post, then row.** The drop takes an id from the counter, posts with it in the button's customId
   (`collecting:catch:<drop>`), and only on `{ ok: true }` inserts its row, resets `activity` and sets `next_drop_at`
   and the timer. A refused post leaves nothing but a skipped id; `core.post` stops trying a refusing channel after
   three. In a backlogged bot a background event's Discord call fails fast (more than 2 s waiting on a rate limit,
   #552): that drop simply doesn't happen. Any failed post sets `next_drop_at` a minute ahead, so a struggling channel
   isn't tried on every message.
4. **The catch is one conditional update.** `update collecting_drops set winner = ?, won_at = ?, status = 'caught'
   where guild_id = ? and id = ? and winner is null and ? <= expires_at` (the last `?` is `event.at`). `changes` 1:
   theirs, and the same event gives the item, writes the move and edits the message. 0: a select of the row says why
   (they won already, someone else did, it got away, or there's no row). A double click, two people at once, and a
   press handled late can each win at most once, in any order. The event is all or nothing for SQL (a click that
   throws undoes its writes), so a catch whose give fails leaves the drop open for the next press.
5. **First press wins, in practice Discord's order.** A bot's events run one at a time. Clicks wait in the interactive
   lane, which passes background work, and each takes its place in the bot's line as it arrives (#552), so the first
   press to reach the bot is nearly always the first press Discord sent. Two presses a few milliseconds apart can
   arrive the other way round; the copy never claims otherwise (`pressed at almost the same moment`). Choosing the
   earliest `event.at` instead would mean waiting before announcing a winner, which the game doesn't need.
6. **The runner-up line.** The first losing press sets `runner_up` and `runner_ms` with `… where runner_up is null`
   and edits the message once; later presses only answer privately.
7. **Deadlines by Discord's clock.** A press counts when its `event.at` is at or before `expires_at`, even when the bot
   handles it late. The timer only edits the message (3 seconds after the end, so presses in flight land first) and
   sets `status` to gone `where winner is null`; a valid press after the timer edits it again. The catch never reads
   `status`.
8. **What busy servers do.** In a 50,000-member server a drop can draw 50 presses in a second: 50 short events (about
   two queries each, one private reply), a few seconds of the bot's line. Rarely spreads the drops; a drop channel keeps
   #general calm. Three at once is a later piece (Section 14).
9. **Auto-catchers.** Drops need several people (or one person over minutes), catch times show on every catch, and
   staff block. Self-bots are aimed at big global bots, not a server's own game; Discord bans them, and staff report
   them there. A catch check (pick the right name) is a later piece.

### No dupes: the races, and how each is closed

`owned.ts` is the only code that changes `qty` or `shards`, and each change writes its move in the same event. Its
functions take the `sql` they run on (`ctx.sql`, or a transaction's): `giveItem(sql, guild, user, name, item, count,
how, ref?)`, `takeItem`, `addShards`, `spendShards`, `hold`, `release`, plus `recycleExtras`, `makeOne`.

1. **Read then write.** Never. Every take is `update … set qty = qty - ? where qty >= ?` (or `shards >= ?`), and
   `changes` says whether it happened.
2. **The catch.** One conditional update on the drop's row (above).
3. **Two pulls at once.** `update collecting_members set pull_at = ?, streak = ? where … and (pull_at is null or
   pull_at <= ?)`; only a changed row rolls and gives.
4. **The same copy offered twice, or offered and recycled.** Offering takes it out of `qty` at once (`hold`), so a
   second offer or a recycle finds none free. One open offer per giver.
5. **Accepting a changed offer.** An offer can't change: a different swap is a new offer. Nothing to bait and switch.
6. **Accept, cancel and expiry together.** Each is `update swaps set status = ? where id = ? and status = 'open'` (and,
   for Accept, `? <= expires_at` by `event.at`); only the one that changed the row gives or returns anything.
7. **The swap itself.** In the Accept click, one `ctx.sql.transaction`: close the offer, take Ana's free copy
   (conditional), give Bo's held copy to Ana and Ana's to Bo, with moves. Any failed condition throws inside, undoing
   all of it, and the click says why.
8. **Blocked or too new at Accept.** Checked again; refused, the offer is cancelled and the copy goes back.
9. **A challenge accepted twice, or accepted as it runs out.** `update battles set status = 'done' where id = ? and
   status = 'challenge' and ? <= expires_at`; only that click plays it. A fighter gone since is replaced, never
   duplicated (battles move no items).
10. **Double clicks on confirms** (make, reset one, reset everyone). Each is a `collecting_pending` row, used by
    `delete … returning`, so the second click finds nothing: `This was done already.` Recycle needs none: it counts
    extras at the click.
11. **A throw where the event goes on.** In a timer, the sweep or a bus listener, core v2 runs each module's part of
    the event in its own savepoint: a throw undoes exactly that module's writes and the event's other writes are
    kept. So an offer's expiry, a member reset or the prune's fold is all or nothing without a transaction of its own
    (a `ctx.sql.transaction` nests inside the savepoint). `core.emit` is called after the writes, so listeners see
    them.
12. **Discord isn't transactional.** Writes first, then the edit or post. A catch whose message edit fails is still
    theirs; a drop whose post fails never gets a row. A rare storage failure keeps all of an event's writes or none,
    so the holdings rule holds either way.

### Pictures

- **Emoji** (default): free, instant, always work.
- **Links** (`pictures: "links"`, a `picture` per item): https links to an image host the person controls. The catalog
  test refuses Discord file links, which stop working after about a day.
- **AI-made pictures are not in v1.** The platform has no lasting place for a picture a bot makes: an `Image` lasts
  one event, a posted file's link about a day, bot files are code only, and `ctx.fetch` gives handles, not bytes. The
  workaround (post each picture once, keep the message, read it again with `fetchMessages` when the link runs out)
  works but adds `history`, a table, a Redo flow and a picture that breaks when anyone deletes that message, and
  `ctx.images.generate` holds up the bot's whole line of events for its 10 seconds or more (events run one at a time
  across all servers), with no way to stop a hang before the event's limit. So v1 makes none, and nothing in v1 calls
  `ctx.images.generate`. Section 14's "Later" keeps the design for when the platform keeps files.

### Seams with economy, leveling and the rest

All in `seams.ts`, so each is one obvious change. Off by default.

- **Economy: coins instead of shards.** `RECYCLE_PAYS` is `"shards"`. With economy in the bot, camel-builder sets
  `"coins"` and `COINS_PER_SHARD` (10). Collecting never imports economy: it asks on core v2's bus
  ([seams.md](seams.md)). Recycling emits `economy:reward` `{ guild, user, name, amount: coins, from: "collecting",
  note: "Recycled 14 extras" }`. Making emits `economy:charge` `{ guild, user, name, amount: cost, from: "collecting",
  note: "Made a Rare" }` and goes on only when the answer is `{ ok: true }`; a refusal (short, frozen, or no economy
  answering) shows its `text` and makes nothing. Cards then show coins (`core.module("economy")?.balanceOf(guild,
  user)`) and shards disappear. One currency for the server. Economy has no trades in v1, so coins never ride in a
  swap: members send coins with `/coins give`.
- **Economy: buy a pull.** `PULL_PRICE_COINS` (0, off). Above 0, the not-ready reply gets `Buy a pull · 🪙 300`, at
  most `PAID_PULLS_A_DAY` (3), charged with `economy:charge` (`note: "Bought a pull"`). A bought pull rolls like any
  pull, isn't lucky and doesn't touch the streak. Coins can't be bought with money (economy's Principle 1), so this
  stays a game.
- **Leveling: levels unlock rarer finds.** `NEEDS_LEVEL` (empty). For example `{ epic: 5, legendary: 10 }`: a member's
  own finds (pulls, making) skip rarities above their level. The level comes from core v2's read-only registry,
  `(await core.module("leveling")?.levelOf(guild, user))?.level ?? 0`; no leveling in the bot means nothing is gated.
  Collecting never reads `leveling_` tables. Drops stay open to everyone, since a drop is everyone's. The Odds card
  says `🟡 Legendary from level 10.`
- **Events for other modules** (core v2's bus): `core.emit("collecting:found", { guild, user, name, item, rarity,
  how, first })`, `"collecting:completed"` (`{ guild, user, name, set }`) and `"collecting:won"` (`{ guild, user,
  name, wild }`). Nobody listens in v1; the bot's own `custom` module can give XP or coins for them.
- **Giving from other modules** (the bus): collecting listens to `collecting:give` (`{ guild, user, name, item?, count?,
  from }`): that item (or, without `item`, one rolled as a pull, which isn't lucky and doesn't touch the streak), as a
  `prize` move, and answers `{ given: [{ item, first }] }` or `{ refused: "the sentence" }`, which `emit` gives back to
  the asker. Giveaways' `onWin` and the bot's own code use it; nobody imports `owned.ts`.
- **Games: a trivia win.** `TRIVIA_PULL` (off). On, collecting listens to `trivia:points` and gives the round's
  winner (`rank` 1, `reason: "round"`, `players` 2 or more) a pull's worth as a `prize` move. Trivia knows nothing of
  it.
- **Welcome: a starter.** `STARTER_ITEM` (none). Set, collecting listens to `welcome:welcomed` and gives each person
  on a welcome or group card that item once. Welcome never emits it for a wave card, so a raid gets nothing.

### Cost a day

| Server | Messages | Collecting queries | Discord calls | AI |
|---|---|---|---|---|
| 100 members | ~300 | ~450 | ~40 (drops, edits, replies) | $0 |
| 5,000 members | ~5,000 | ~7,000 | ~800 | $0 |
| 50,000 members | ~50,000 | ~60,000 | ~8,000 (most are presses' private replies) | $0 |

Nothing uses the AI budget, so it running out changes nothing here.

## 9. Changes people will ask for

1. **"Make it about our game / anime / server."** `catalog.ts`: items, rarities, words, event sets. The test says
   what's wrong. Original items in the person's theme; see Section 12 for franchises and real people.
2. **"Use our pictures."** `pictures: "links"` and a `picture` per item, https links the person hosts. Discord file
   links are refused by the test. AI-made pictures wait for the platform (Section 11).
3. **"Call them cards, grab instead of catch, gems instead of shards, `/cards` instead of `/collect`."** `COLLECTION`
   in `catalog.ts`; the group in `COMMANDS` (`index.ts`); other words in `copy.ts`.
4. **"More or fewer drops, only in #spawns."** `/settings` (rate, drop channel, no-drop channels). Other numbers:
   `DROP_RATES` in `rules.ts`.
5. **"Coins for duplicates," "buy pulls with coins."** `seams.ts` with economy in the bot (Section 8).
6. **"A Halloween (Christmas, Easter) event."** A new entry in `EVENT_SETS`; staff start it from `collect staff`.
   Scheduled starts are the events template's job.
7. **"Fishing (mining, hunting) every hour instead of a daily."** `PULL_WAIT` in `rules.ts` (1 hour, say) and the
   pull's words in `copy.ts` (`🎣 Ana cast a line…`); lucky every 7th becomes every 7th cast, so lower its odds there.
8. **"Quests: send one off and it comes back later with loot."** A `quests.ts` (Section 14's sketch): a table, a core
   timer for the return, the reward through `owned.ts`, and a return line in the channel.
9. **"Busy server: three at once, so more people catch."** `drops.ts`: a bundle of three, a section with a Catch each,
   and a claims table (`guild_id, drop_id, user_id` key, unique `(guild_id, drop_id, slot)`) so each person wins one.
10. **"Battles where we pick moves," "teams of three," "bosses."** `battles.ts`. Picking moves turns `fight()` into a
    turn a click (Section 14's sketch); a team is three fighters in turn.
11. **"A role for finishing the set" (or for a Legendary).** Needs `roles: true` (servers grant Manage Roles): off by
    default. `onCompleted` in `seams.ts` gives `COMPLETE_ROLE`, and the README says the role must sit under the bot's.
12. **"Catch by typing its name."** A mode in `drops.ts`: the drop shows the emoji or picture, and the message handler
    checks the channel's open drop (one more query, in channels with an open drop only). Exact names by code first,
    then one `ctx.decide` for near misses (`noul`: "this names {name}"), about $0.000005 a guess.
13. **Real money** (sell packs, Nitro prizes, crypto). Refuse and explain (Section 12).

## 10. Edge cases and abuse

- **The bot can't post where people chat** (read-only for it, or not added): `core.post` stops after three refusals
  there and shows `I can't post drops in #general.` with Recheck. Messages there then cost no Discord call. A drop
  channel the bot can't post in stops all drops, said the same way.
- **The drop channel or a no-drop channel deleted.** The setting points at nothing: drops fall back to where people
  chat, and /settings shows the empty pick.
- **A drop message deleted by staff.** Nobody can press it; the timer's edit fails quietly; the row ends as gone.
- **The bot removed from a channel mid-drop.** Presses still work: a click's reply and the edit of its own message go
  through the interaction.
- **A command used in a channel the bot isn't added to.** Replies and clicks work. A timer can't edit an offer or
  challenge card there, so the card keeps its buttons; the next click shows the state (`This swap is over.`).
- **Members who leave.** Their collection stays. Offers to or from them expire and give the copy back; their
  challenges run out.
- **Raids and alts.** Raiders can catch and pull (harmless); they can't swap for 14 days. An alt feeding a main shows
  in History; staff block both and take back.
- **Passing one Legendary around** so everyone "finds" it: found stays found, by design (a friendly server game).
  Swaps need the receiver's Accept and 14-day-old accounts; staff see it in History.
- **Auto-catchers**: Section 8, drops item 9.
- **Catalog changes.** An item added: totals grow (`19 of 26`). An item removed: hidden, counts for nothing, and its
  open drop says `This one isn't in the set any more.` A rarity's chance changed: the Odds card follows at once. An
  event set removed while on: the event ends at its next roll.
- **Two events, or a reset during one.** One event at a time; a reset ends the event too.
- **Many servers.** Everything is keyed by server.
- **Rate limits.** Drops are at most one a server every 5 minutes or more. Presses, swaps and battles answer
  interactions and edit through them. Event posts are one each.
- **Bot's wrong calls.** A drop lost to a refused post: no harm. A disputed catch ("my click was first"): staff give
  one with `adjust`. A wrong staff change: the opposite action.
- **DMs.** Commands work in servers only; DMs count for nothing.

## 11. Platform gaps

| Gap | Workaround |
|---|---|
| No lasting place for a picture the bot makes or is given: an `Image` lasts one event, attachment links about a day, bot files are code only, `ctx.fetch` gives handles, and camel doesn't offer Discord's link refresh. | v1 shows emoji or links the person hosts. AI pictures wait (Section 14). Ask: a bot file store with lasting links (camelRun's volumes and signed links are most of it), or a call to refresh attachment links. |
| `ctx.images.generate` can hang past the event's limit (reported 2026-10-26), with no `setTimeout` to race it, and any call holds up the bot's other events while it runs. | Not used in v1. Ask: fail fast before the limit, as `ctx.ai` does. |
| No autocomplete for command options. | Item names are typed and matched in code, with "Did you mean". |
| Join dates need a `fetchMember` per swap (it needs no flag since platform 38c766a0, but it is a Discord call). | Swaps check account age from the user id only. |
| Buttons have no `requires`. | Every staff button sits on a private reply to a Manage Server command. |
| Timers are background events, so they can be late in a backlogged bot. | Clicks judge deadlines by `event.at`; timers only tidy, and the sweep catches what they miss. |
| A background event's Discord call fails fast in a backlogged bot (#552). | A drop whose post fails gets no row; nothing is lost but the drop. |
| Core v2's registry and bus are being built, and leveling exports no `levelOf` yet. | `seams.ts` reads `core.module("leveling")?.levelOf` and treats its absence as "no gate". Leveling gets an `api` with `levelOf(guild, user)` (seams.md). |
| No member list without the Members intent. | No "give everyone an item"; staff use Drop one here or an event. |
| Bots can't ping roles. | Event posts ping nobody; staff mention a role themselves if they want. |
| `Math.random` only. | One place (`rng.ts`); a test runs rolls in separate events and checks they differ. |

## 12. Out of scope

- **Real money, in any direction.** No paid pulls, packs or boosts, no selling items, no prizes worth money. Paid
  random rewards are treated as gambling in some countries, and they're how these games turn sour. camel-builder
  refuses and offers the economy (coins can't be bought) or a free giveaway.
- **Copies of an existing game or bot, and real people.** The template ships original critters, and camel-builder
  writes original items in the spirit of a fan server, never a franchise's creatures, names or art, and never real
  people (a server's own members least of all: ranking people by rarity is a bullying tool). Whether franchise names
  should be allowed on request is the founder's call (Section 14, question 1).
- **A global collection across servers.** Each server owns its game and can reset it.
- **Per-copy items** (print numbers, condition, special-colour variants, unique codes). They need a row per copy and
  more UI; v1 counts copies.
- **A market, auctions, multi-item trades, wishlists.** Later. One-for-one swaps and gifts cover a small server.
- **Shared bosses and raids, teams, gear, pets that need feeding.** Later or other modules.
- **Typed-name catching by default.** It favours fast typists and roster experts and costs a query a message in drop
  channels; it's a change on request (change 12).
- **AI in play** (written stories, an AI game master) and **AI-made pictures** (Section 8). Story bots are the
  ai-character and rp-community templates.
- **Role rewards by default.** They need Manage Roles (change 11).
- **DMs.** Nothing here needs them.

## 13. Acceptance scenarios

`TemplateRig` tests (`message`, `command`, `click`, `alarm`, `query`/`exec`, `refuse`), randomness fixed through
`rng.ts` and the clock through the rig. People: `you` (owner), `alex`, `sam`, `cy`.

**Catalog**
1. The shipped catalog passes the catalog test; one with a duplicate id, chances adding to 99, a Discord file link, or
   an unknown rarity fails it with a message naming the item.

**Drops**
2. A fresh server: the third counted message (Alex, Sam, Alex) posts a drop with a Catch button, a drop row and the
   hint line; a second drop later has no hint line.
3. Given Normal and the chance forced to yes, when Alex and Sam send 5 messages in turn more than 10 minutes after the
   last drop, then one drop is posted in that channel; more messages post nothing while it's open.
4. Alex sending 20 messages in 10 seconds raises `activity` by 1.
5. A message that doesn't make a drop costs one collecting query and no Discord call; bots', DMs, no-drop channels,
   drops off and messages addressed to this bot cost none.
6. Alex presses Catch, then Sam: Alex owns one (an owned row, a `caught` move, a first-find row), the message says
   `Alex caught Ember Fox!` with the first-find line and `Sam was … behind.`; Sam gets `Alex got there first.` and the
   pull hint privately and owns nothing. A third press by Cy answers privately and doesn't edit the message.
7. Sam's press with an earlier `event.at` than Alex's, handled after it: Alex keeps it and the line says `Sam pressed
   at almost the same moment.`
8. Alex double-clicks: one copy, one move.
9. A press with `event.at` after `expires_at`: `It got away before you pressed.`, nothing given. With nobody pressing,
   the timer edits the drop to `got away`. A press with `event.at` before the end, handled after the timer: it's caught
   and the message is edited again.
10. With a drop channel set, activity in #general posts the drop in the drop channel. With it refusing three times,
    /settings shows the `drops` problem, no drop row is left, and later messages make no Discord call.
11. A blocked member's press is refused privately; a moderation `STOP`ped message doesn't count.

**Pulls and the collection**
12. A first pull gives one item, streak 1, a `pulled` move, `New for your collection` and the day-1 streak line; a
    second within 20 hours is refused with both timestamps and changes nothing.
13. Pulls 30 hours apart keep the streak; 49 hours ends it with the line; the 7th in a row is Rare or better even with
    the roll forced to Common.
14. The collection card shows 19 of 24, per-rarity counts, `???` for a Rare nobody here found and the name of one Bo
    found, `none now` for one swapped away; Alex's card viewed by Sam has no action row, and Sam pressing Odds on Sam's
    own card gets the odds privately.
15. Recycle: with Moss Snail ×4 and Ember Fox ×2 (one offered in a swap), recycling gives 🔹 3 (three snails); the
    offered fox stays; a second click finds nothing to recycle.
16. Make a Rare with 🔹 40 while missing two Rares: one of them is given, 🔹 0 left, a `made` move; with none missing
    the button is disabled and a forged click refused; with 🔹 39 refused; a second click on the same confirm gets
    `This was done already.`
17. The find that completes the set says so once and writes one `collecting_done` row.
18. The Odds card's numbers match `catalog.ts`; with Lantern Night on it adds the event line; a rarity with no items is
    left out and the others' shares add up to 100%.
19. `view ember` finds Ember Fox; `view grove` with nobody here having found Grove Dragon says `Nobody here has found
    that one yet.`; `view embr fx` suggests Ember Fox.

**Swaps**
20. Bo offers Ember Fox for Ana's Puddle Frog: Bo's `qty` 2 to 1 and a `held` move; Ana accepts; Bo has the frog, Ana
    the fox, `swapped` moves, and the card says `Swapped`.
21. A gift (no `get`): Ana accepts and gets the fox; Bo gets nothing.
22. Cancel by either returns the fox; the 10-minute timer returns it; with the timer skipped, the sweep does. An Accept
    after any of these gets `This swap is over.` and moves nothing.
23. Refused: with yourself, with a bot, an account 3 days old, a second open offer, Bo pressing Accept, Cy pressing
    anything, Ana with no free frog at Accept (the offer stays open), the same single copy offered twice.

**Battles**
24. A wild battle with fixed rolls plays as `fight()` says (faster first, lucky hit × 1.5, 10 rounds); a win gives 🔹 2
    and 30 toward a level; the 6th wild battle of the server's day is refused.
25. Bo challenges Ana: only Ana can Accept; Accept plays it and edits the card to the result; Accept twice plays once;
    after 2 minutes the timer edits it to `ran out` and a later Accept gets `This challenge ran out.`
26. After 10 rounds the higher share of health wins; equal is a draw. Wins and losses against members update the
    Battlers board; wild ones don't.
27. Bo swaps away his named fighter before Ana accepts: his strongest left fights.

**Staff**
28. `adjust` Give an item: owned +2, a `staff_give` move with the staff id, a log line, no public post. Take more than
    she has free takes what's free and says what's offered.
29. Block: Ana can't catch, pull, battle or swap; her card still shows; Unblock restores it.
30. Start Lantern Night with `How long` empty: it runs 3 days; rolls with a forced coin come from the set; the rate is
    one step up; the announcement is posted; the end timer posts the end line with counts; Lantern items can't be made.
31. Drop one here posts a drop in that channel inside the rate's wait, and sets the wait again; with a drop open it
    refuses with where.
32. Reset everyone: the server's members, owned rows, moves, first finds, swaps and challenges are gone; another
    server's are untouched; a press on an old offer card gets `This swap is over.`
33. Reset Ana while Bo's offer to her is open: the offer is cancelled and Bo has his copy back.

**Correctness and the box**
34. After a random run of 400 actions by 6 members (catches, pulls, recycles, makes, offers with accepts, cancels and
    expiries, battles, staff gives and takes, a member reset), for every member and item the holdings rule holds and
    nothing is below 0; it still holds after the sweep prunes moves older than 90 days.
35. A timer whose handler throws halfway through an offer's expiry leaves the offer and the copy as they were (the
    transaction), and the sweep settles it later.
36. Seams: with `RECYCLE_PAYS` "coins" and a test listener on `economy:reward`, recycling emits it once with `from:
    "collecting"` and pays no shards; making with a listener that answers `economy:charge` with `{ ok: false, text }`
    makes nothing and shows the text; with no listener, making is refused. With `NEEDS_LEVEL { legendary: 10 }` and a
    registry stub whose `levelOf` returns `{ level: 3 }`, a pull forced to Legendary gives an Epic; with no leveling in
    the registry, nothing is gated. A catch emits `collecting:found` once, and `collecting:give` gives a prize with a
    `prize` move and answers `{ given }`. With `TRIVIA_PULL`, a `trivia:points` of rank 1 and 3 players gives a pull's
    worth; rank 2 gives nothing. With `STARTER_ITEM`, a `welcome:welcomed` for two people gives each one the item,
    once.
37. A fresh bot with no setup: drops, pull, collection, view, swap, battle and collectors work; the manifest asks for no
    `roles`, `messages`, `moderation`, `channels` or `history`, and nothing calls `ctx.ai`, `ctx.decide` or
    `ctx.images`.
38. The module's command text is at most 700 characters; a bot with economy, leveling, games and collecting composes
    with no command name clash.

## 14. Scope

**v1 must have**
- `catalog.ts` with the example set and Lantern Night, its test, and `rules.ts`, `copy.ts`.
- Drops: activity counting, the certain first drop and its hint, the three rates, one open at a time, drop channel and
  no-drop channels, the conditional catch, `event.at` deadlines, the runner-up line.
- The daily pull with streak and lucky 7th; the collection card with sets, pages, `???`, extras; recycle; make; the
  Odds card; `view` with name matching.
- `owned.ts` with moves, the holdings rule and the prune's fold, and its random-run test.
- Swaps: one-for-one offers and gifts, the held copy, Accept by the receiver, expiry, account age.
- Battles that play out at once, wild (5 a day) and challenges, with levels.
- Leaderboards (Collectors, Battlers). Staff card (events, drop one here, reset), `adjust` with History and Block; the
  log; the sweep.
- Pictures: emoji and links.
- `seams.ts` with the economy, leveling-registry and bus seams written and off.

**If v1 must be smaller, cut in this order:** battle challenges (keep wild battles); the Battlers board; History;
events (Lantern Night stays in the catalog for later). Never cut: the conditional catch, `event.at` deadlines,
`owned.ts` and the holdings rule, the held copy in offers, the stated odds, recycle and make, and Block.

**Later, roughly in order of asks:**
- **Quests** (23% of these bots). `collect quest`: send one of yours off for 1, 4 or 8 hours (🔹 2, 5 or 8, and 15%,
  40% or 70% for a find); it's away (held like an offered copy) until a core timer brings it back with its reward and
  a line in the channel it was sent from, which mentions the member (a `questPings` setting turns that off). One at a
  time; a timer that didn't fire is settled on the member's next command and by the sweep.
- **Busy servers**: three at once (change 9), and a catch check (three name buttons, one right; a wrong guess sits you
  out), for servers where scripts appear.
- **Battles where you pick moves**: each turn both pick Strike, Guard or Focus at once (Guard beats Strike, Strike
  beats Focus, Focus beats Guard), 60 seconds a turn, the turn in the button's customId and a conditional `update …
  where turn = ?` for each pick, a turn timer that plays a missed pick as Guard.
- **AI-made pictures**, once bots can keep files. Until then the workaround is: made in a staff click only (one a
  click, never in a timer, whose killed run would come back every minute), posted once as a message with the image
  attached, its link reused until its `ex=` time less an hour, then read again with `fetchMessages(channel, { after:
  <id − 1>, limit: 1 })`, checking the id that comes back is the picture's (else it's gone, and the emoji shows). About
  $0.013 each at medium (camelRun's prices); it needs `history: true`.
- Wishlists that mention members when their wish drops (opt-in, 5 a drop); multi-item trades; Lucky time (Rare or
  better twice as likely, for a few hours); a "caught this week" board; per-copy variants (a rare colour, print
  numbers); a shared event boss; teams of three; typed-name catching; scheduled events (with the events template); a
  staff form to add a one-off item for an event; this server's own odds over 30 days on the Odds card; agent tools for
  an ai-character ("what's in Ana's collection?"); a "give everyone" for own apps with `members: true`.

**Suggested files** (`lib/collecting/`, short files with one job each, as leveling's): `index.ts` (module, commands,
routing), `settings.ts`, `catalog.ts`, `rules.ts`, `copy.ts`, `store.ts` (migrations, queries), `rng.ts`, `roll.ts`
(odds, events, lucky pulls, level gates), `owned.ts`, `find.ts` (name matching), `drops.ts`, `pulls.ts`,
`collection.ts` (card, recycle, make, odds), `view.ts`, `swap.ts`, `battles.ts`, `boards.ts`, `staff.ts` (staff card,
events, adjust, reset), `seams.ts`, `sweep.ts`, `README.md`.

**Catalog entry:** `{ "id": "collecting", "title": "Collecting and light RPG", "kind": "module", "needs": [],
"order": 57, "summary": "A server's own collecting game from one data file (items, rarities, odds, emoji or picture
links, stats): drops in chat with a Catch button (first press wins), a daily pull with a lucky 7th, a collection with
progress, extras recycled into shards that make missing ones, one-for-one swaps and gifts, battles that play out at
once and level them up, leaderboards, seasonal events, and staff give, take and block." }` Order 57: after moderation
(its `STOP` comes first), leveling (50) and economy (55), before tickets (60).

**Seams with other templates** (core v2's bus and registry, [seams.md](seams.md); nothing imports another module's files)
- **economy**: coins instead of shards, and pulls for coins, through `economy:reward` and `economy:charge`, and the
  balance through `balanceOf` (Section 8). Economy's shop and casino stay its own; it leaves pets, cards and
  collections, their inventory and their swaps to this template. Neither has trades in v1.
- **leveling**: rarer personal finds by level, read through core v2's registry (`levelOf`). XP for finds isn't
  built: leveling doesn't listen to `collecting:found` in v1 (the bot's own code can). Both read every message: two
  cheap statements side by side.
- **games**: with `TRIVIA_PULL`, a trivia round's winner gets a pull's worth (collecting listens to `trivia:points`);
  collecting's battles and games' commands share no names.
- **giveaways**: `onWin` gives a collectible through `collecting:give`.
- **moderation**: runs first and stops spam from counting; the log channel can be the same.
- **welcome**: with `STARTER_ITEM`, a starter collectible for each person welcome greets, from `welcome:welcomed`.
- **events/scheduler**: a scheduled start for a collecting event (later).
- **rp-community**: staff-given items as roleplay gear (`adjust`); character sheets stay theirs.
- **store**: never sells collectibles or pulls for money.
- **ai-character**, **voice-character**: read a collection through an agent tool (later).
- **tickets**, **verification**, **applications**, **ai-helpdesk**: nothing but core.

**Open questions for the founder**
1. **Franchise and real-people sets.** A few users want a real franchise's characters or real athletes. Original only
   (this spec), or allow names on request? The Review lays out the trade-off.
2. **A bot file store** with lasting links (camelRun's volumes and signed links are most of it), or attachment link
   refresh. AI pictures here wait for it, and the picture and emoji requests in recent reports would use it.

## Review

Second author's pass, 2026-10-28. The original was careful and mostly correct; its problem was size. It specced the
full feature set of the big global bots (bundles, catch checks, quests, turn-by-turn battles with a move triangle,
multi-item trades with versions, AI pictures with a link-refresh store, Undo) for servers whose median has 8 members.
Every one of those is a feature a server of 8 never uses, or a moving part that can break.

**What changed, and why**
- **Scope cut to the smallest excellent v1.** Kept: drops, the daily pull, the collection, recycle and make, the Odds
  card, events, staff tools. Moved to "Later", each with a sketch so nothing is lost: three-item drops and the catch
  check (auto-catchers target big global bots, not a friends server); quests (the pull and drops already bring people
  back, and "fishing every hour" is the pull's wait); turn-by-turn battles with the move triangle (a 60-second turn
  needs both players online, and it was the most stateful part: 28 columns and a timer a turn); AI pictures; Undo
  (the opposite staff action does it); Lucky time; the "caught this week" board. Settings went from 12 to 8, forms
  from 3 to 1, tables lost their claims, quests and art.
- **Battles play out in one click**, wild and challenge, from one pure `fight()` in `battles.ts`. That's still the
  32% who ask for battles and the 28% who ask for levels. Wild battles are capped at 5 a day and refused after that,
  instead of posting reward-less cards that spam the channel.
- **Swaps are one-for-one offers, fixed once made**, with gifts. That removed versions, accept-clearing, the add and
  take-back selects, shards in swaps and their form, and the platform gap about editing a public card from a private
  select. Bait and switch is impossible by construction.
- **The catch is one conditional update on the drop's row** instead of a claims table with a partial unique index. It
  is airtight under one-at-a-time events. The order is "first to reach the bot", which is nearly but not always
  Discord's order: the copy now says `pressed at almost the same moment` instead of printing a negative gap, and the
  "N others pressed" count became a runner-up line, which needs no claims table.
- **The races list rewritten for v1.** Added what was missing: two pulls at once, a member reset with offers made to
  them, and above all that compose catches a module's throw in timers, the sweep and listeners, so those keep partial
  writes unless the change runs in one `ctx.sql.transaction`; `owned.ts` now takes the `sql` it runs on, and `emit`
  goes after the transaction. The holdings rule broke after the 90-day prune; pruned moves now fold into `carried`.
  Drops post first and write their row only on success, so a failed post leaves nothing to delete.
- **Pictures.** Emoji by default, https links the person hosts, and no AI in v1. Nothing in v1 calls
  `ctx.images.generate`, so no hang can stall anything. Even in a click, a generation holds up every other event of
  the bot for its 10 seconds or more, because events run one at a time across all servers. Re-reading the message
  is Discord's own advice and works, but the original's `after: id − 1` read could return the next message once the
  picture's message was deleted; "Later" now checks the id. Cost fixed to $0.0132 at medium (camelRun's docs).
- **Leveling through core v2's registry** (`core.module("leveling")?.levelOf(guild, user)`), never
  `leveling_members`; other modules give items through the bus (`collecting:give`), not by importing `owned.ts`.
  Economy is reached through the bus too (seams.md, 2026-10-28): `economy:reward` and `economy:charge`, each with
  `from: "collecting"` and a note, the charge refused when they're short or frozen; no import of economy's ledger.
  A trivia winner's pull and welcome's starter are collecting's own listeners (`trivia:points`, `welcome:welcomed`),
  so neither module changes.
- **Day one.** The first drop now comes for sure at the third counted message, so a new server sees the game working
  in its first minute. Its hint tells members about the pull, and anyone who loses a race and has never pulled is told
  to try it. A day-one walk-through for a 10-member server is in Section 4.
- **Pacing replaced with a simulation.** "Commons done in days" was wrong (all 10 commons need about 50 finds). The
  table in Section 7 gives the real figures, and they still meet "three to five weeks active, about two months
  casual".
- **Smaller fixes.** Forms can't be prefilled, so the event length is an optional field with a `3d` placeholder. The
  streak line reads well on day 1. Found-but-gone items show `none now`. `view` lost buttons that only repeated
  commands. Real people are out of scope, not just franchises.

**Disagreements with the original author, for the founder to settle**
- **Battles at once, not by turns.** The original kept turn-based battles as a must-have and listed only "PvP
  challenges" as cuttable. I think turns are the wrong first step for 8-member servers: both players must be online
  for up to 12 minutes, and it is the hardest code for camel-builder to change. Turns are change 10, sketched in
  "Later".
- **Quests later.** The original had them in v1. 23% ask for them, and the sketch is ready. They are the first thing
  to add if the founder wants v1 a little bigger.
- **No AI pictures in v1.** The original had them in v1, with a workaround. I'd ship them only once the platform
  keeps files.

**Franchise and real-people names: the trade-off (founder's call)**
- **Original only (this spec).** No takedown risk to camelBots, and every set is safe to show anywhere. The cost is a
  few fan servers (sports cards, franchise fan games, a handful of the 47). They'll ask camel-builder for "the real
  ones", get told no, and may leave or build something worse without the template.
- **Names on request, no pictures or logos of them, emoji only, a `-# A fan-made game, not official.` line on the
  Odds card.** This is what fan wikis and trivia bots do. It is low risk for a free server game. Rights holders do
  send takedowns to bots that use their names and art, but the art is the usual trigger. The risk sits with
  camelBots as host, and links mode would let people add the art themselves.
- **Real people.** Public figures (athletes, streamers) by name is the sports-card case, with publicity-rights risk
  that grows with commerce, and there is none here. Private people (classmates, the server's own members) should stay
  a hard no either way. A rarity ranking of real people is a bullying tool.
- **My recommendation:** allow franchise and public-figure names on request, emoji only, with the fan-made line;
  never private people; never pictures of either.
