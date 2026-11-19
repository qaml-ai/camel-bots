# Economy

A server's own coins. Members earn them (a daily with a streak, work shifts, chat), spend them in a shop of roles,
timed roles, request items and collectibles, send them to each other, and play coin flip and slots with stated odds.
Every coin that moves leaves a record, so anyone can see where their coins went. Coins are for fun only: never bought
with money, never cashed out (`config.ts`, founder decisions 5, 9 and 10).

## How it works

- **The ledger** (`ledger.ts`) is the only code that changes a balance. Routine earnings, prizes without a note and
  casino games go into the member's day row (`economy_days`); everything else is one line of `economy_log`. For every
  member, `balance = Σ day rows (daily + pay + work + chat + prizes + won − wagered) + Σ log deltas`, and every balance
  is at least 0: each change is recorded once, at the moment it is made. Debits say `balance >= ?`, so a bug can never
  take a balance below 0.
- **Chat coins** (`earn.ts`): a message of 4 characters or more pays 1 to 5 coins, once a minute, up to 200 a day, not
  for the same words twice. After core's two queries a message costs one statement; a paid one costs two. Bots, DMs,
  no-coin channels and every message while core's raid mode is on earn nothing. With moderation in the bot, it runs
  first and STOPs spam.
- **Clicks check again when they land.** Confirms are one-use rows (`economy_pending`); the buy confirm charges only
  the price the member saw. A role buy charges first, then gives the role; Discord refusing undoes the purchase in the
  same event, and "too busy" keeps the sale and queues the role in core's moderation lane (100 a minute).
- **Shop roles never sell staff rights** (`roleProblem` in `manage.ts`, `shopper` in `shop.ts`). Whoever sets an
  item's role can buy it, so the shop refuses a role with a staff power (`STAFF_POWERS` in `format.ts`, leveling's
  list), one of the bot's staff roles, verification's Verified role (it would skip the gate), a level reward, and one
  that isn't below the presser's highest role (the server's owner may pick any), as well as one the bot can't give.
  A buy reads the roles again before the charge: a role given a staff power or made a staff role since isn't sold,
  and staff see a problem in /settings. A buyer whose own roles give them a staff power can't buy a role above their
  highest one.
- **Alt rules** bind the sender only: new Discord accounts (14 days) and new members (3 days) can't send, and nobody
  gets more than 10,000 coins a day from other members. Earning, buying and playing are never limited.
- **The casino** is on in a new server and each server can turn it off. It keeps a stated edge (2.5% on the flip,
  4% on slots) and every card says what it pays. Payouts that aren't whole coins round up or down by chance (`payout()`
  in `casino/odds.ts`), so a game pays exactly its stated average at every bet.
- **Staff changes** (`/coins change`, the staff card) follow the same rule as moderation's actions: never the server's
  owner, and only members whose highest role is below the actor's (`core.mayActOn`). Staff buttons check the click's
  own Discord permissions (`event.permissions`: Administrator, Manage Server, Manage Messages) or the server's staff
  roles and owner (`core.isStaff`), never a role they no longer hold.
- **Nothing posts by itself** except what a member or staff started. Logs go to the log channel when one is set.

## Commands (group `coins`)

`balance [member]`, `daily`, `work`, `give member amount [note]`, `shop`, `items`, `coin-history [member]`
(another's: staff), `richest`, `flip amount [call]`, `slots amount`; and for Manage Server, `change action [member]
[amount] [reason]` (Give, Take, Set, Reset, Freeze, Unfreeze; Undo once for 15 minutes) and `manage [name] [emoji]`
(the staff card: shop items, Starter shop, jobs, role pay, coin boost, post the shop, export, reset everyone).

## Settings (/settings)

`currencyName` and `currencyEmoji` (default `coins` 🪙), the daily's pay and streak bonus and its cap, Odd jobs' least
and most pay and the time between shifts, chat coins (on/off, least and most a message, cooldown, daily cap, no-coin
channels), the coin multiplier, the casino (on/off and its channels), the biggest bet, the account age and member wait
to send, the most one member can receive a day, the log and request channels, and whether staff may change their own
coins. The boost and two done-once flags are hidden settings (`settings.ts`), read free with the rest. Amounts, waits
and limits that stay in code are listed under "Where to change what".

## Where to change what

1. **The money's name and emoji**: `/coins manage name: emoji:` per server; the defaults in `settings.ts`. The command
   group: `GROUP` in `format.ts` (copy names commands with `cmd(h, "daily")`, which follows it).
2. **Amounts, waits and limits**: `/settings` per server, defaults in `settings.ts`. In code: the daily's 20-hour wait
   and 48-hour streak window (`daily.ts`), the give confirm (🪙 1,000 or half their balance) and the big-send log
   (🪙 5,000) in `give.ts`, the least bet, 3 s between games and the paytables in `casino/odds.ts`, how long rows are
   kept in `sweep.ts`, the biggest balance and amount in `ledger.ts`.
3. **Roleplay jobs and salaries** (police, medic, mayor): Jobs and Role pay on the staff card. A member's job comes
   from their roles, so the applications template's "hired" role is the job. Choosing a job, or promotions after N
   shifts: `work.ts`. Odd jobs' lines: `ODD_JOB_LINES` in `work.ts`.
4. **Coins for levels, game wins or another module's event**: the listeners and their rates in `listen.ts`. Another
   module pays through the bus: `core.emit("economy:reward", { guild, user, name, amount, from, note })`; a module that
   emits nothing of its own gets a listener in the bot's `custom` module.
5. **A new casino game** (dice, roulette, higher or lower): a file in `casino/` like `flip.ts`, using `payout()` and
   `random()` from `rng.ts`, added to `GAMES` in `casino/play.ts` and to `COMMANDS` in `index.ts`. Each states its pay
   and keeps an edge between 1% and 5%. Blackjack's rules and copy are ready in docs/templates/economy.md section 14.
6. **Rob, steal, a bank, interest**: not in the template. If asked, a new `rob.ts` with a protection for members who
   joined in the last 7 days, a cap per rob, a fine on failure that goes nowhere, and a log line for both sides.
7. **Coin drops**: a 1-in-N chance in `earn.ts` that posts a Grab button (first click wins, through `core.post`).
   **Redeem codes**: a new table and a staff form. **Give everyone with a role**: needs the member list (`members`).
8. **A weekly or monthly claim**: a copy of `daily.ts` with its own wait and amount, and a command in `index.ts`.
9. **The shop**: the day-one items `DEFAULT_ITEMS` and Starter shop's `STARTER_ITEMS` and role in `shop.ts`.
   Categories, timed sales, selling back: `shop.ts` and a new column on `economy_items`. Request items that open a
   ticket: `REQUEST_TICKET_TYPE` in `items.ts`, and a `request` type in tickets' `TICKET_TYPES`.
10. **Giving or trading items**: later (the spec's section 14). Pets, cards and other collections are the collecting
    template's, which prices things with `economy:charge` and `economy:reward`.
11. **Coins for voice time**: a `voice` handler (`voice: true` in the manifest) that pays per minute between join and
    leave, capped a day like chat.
12. **Real money** (buying coins, cashing out, Robux or gift-card prizes, crypto): refuse and say why. The shop's
    real-money check is `realMoney` in `shop.ts` (`REAL_MONEY_LINE` and `REAL_MONEY_WORDS`); in-game items are allowed
    by `IN_GAME_ITEMS_OK` in `config.ts`. The casino is on by default (`CASINO_ON`); each server can turn it off.

The words of the history are `LOG_TEXT` in `views.ts`; the balance card, boards and history are `views.ts`; the staff
card and its forms are `manage.ts`; staff changes, reset everyone and the export are `admin.ts`.

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `copy.ts`)

`page.tsx` is a bot's `ui/economy.tsx`. Everyone in the server can open it (`access="member"`), including people in a
server that added the bot through its public link. A member sees their own wallet and what any member already sees in
Discord: the shop (`/coins shop`), the boards (`/coins richest`) and the casino's odds. The staff tabs and the three
windows need Manage Server and are left out of the page for everyone else. `refresh="off"`: every paid chat message is
a write, so a live page would read again every 2 seconds; a press reads the presser's page again, others reload.

From the top: four tiles (Your coins, Your place, Daily streak, Earned in all), a line when staff froze the viewer's
coins and one while a coin boost is on, then the tabs:

- **Wallet**: when the next daily and shift are ready (both are claimed in Discord), what chat pays, Your items (Use
  on a request item, whose window says where staff see it and that the member tells them what they want in Discord),
  Roles from the shop, the last 7 days, History (paged), and How the casino pays while it is on.
- **Shop**: the items for sale, 24 a page, each with what it gives (a request item: that staff do it when it's used),
  a timed role the viewer has already (and that buying again adds time), why the viewer can't buy it yet, or, short
  of coins, a bar of how far they've saved (its Buy button gives the price); Buy opens a confirm window with what
  they'll have left. Below, for staff only, **Manage
  the shop**: every item, hidden ones too, with an In the shop switch; a row opens the **item** window (change it, or
  Delete item in a fold under Save); Add an item (What it gives first, with the role and how long right under it for a
  role). A line says when the shop has only the default items. Every part of
  it reads staff data, so for members the section and its heading are left out of the page.
- **Leaderboard**: Richest, or Top earners this week (daily, role pay, work, chat and prizes of the last 7 days), the
  viewer marked "(you)".
- **Members** (staff): Across the server (coins held, members with coins, earned and spent in the shop this week), a
  14-day chart of coins in and out, and the members table (search, Frozen coins; a frozen member's name says so),
  whose rows open the **member** window: their coins, items and roles, Give, Take, Set, Undo last change (saying
  what they'll have after), Freeze, Unfreeze, Reset their coins, and their history.
- **Requests** (staff, its count the open ones): Requests from the shop, the request items members used, Open or
  Done, each with the item's description, a link to the post or ticket and Mark done.
- **Earning** (staff): Coin boost (saying what's on), Daily, Work, Jobs (a row opens the **job** window, Delete job
  in a fold under Save), Add a job, Chat, Role pay, and Normal rate (the coin multiplier).
- **Settings** (staff): Money, Casino, Sending coins, Channels, Staff. Each value is a `/settings` value.

Kept in Discord, by design: daily, work, give and the casino (they bring people into the server, the give line and
the games are public, and the casino's channels would be skipped on the web), reset everyone, export, Starter shop,
posting the shop and announcing a boost (they post where they're used).

Data (read-only, `guild_id = ?` first; a field that doesn't apply is left out, never null):

- `economy_me` (`needs: []`): no args, the viewer's own. `balance_line earned_line place_line streak_line
  daily_line work_line chat_line frozen_line? boost_line? request_line? has_roles`, `days` (`id label total_line tone
  line`, the last 7), `items` (`id item_id name can_use use_label use_line? qty_line? about_line? reply_line?`: collectibles and
  request items they hold, an item's message only to them; `use_line` says how Use reaches staff, from
  `REQUEST_TICKET_TYPE` and the request and log channels), `roles` (`id role_id until_line reply_line?`), `casino`
  (`flip_line slots_line here_line where_line`, only while it is on). No Discord read.
- `economy_lists` (`needs: []`): `view` (shop, history, board), `page`, `limit` (25 at most), `board` (rich, week).
  `rows` and `total`. Shop: `id item_id name price price_line about_line? why_line? have_line? saved? saved_line? needs_role?
  cannot buy_label buy_line` (`saved` and `saved_line` in place of `why_line` when they're short of coins), with hidden and deleted items left out and no item's message; at most one Discord read (the viewer's
  member, when an item needs or gives a role). The server's roles aren't read: what a role itself keeps from being
  sold (deleted, staff powers, a staff role, above a buyer with staff powers) is said when they press Buy, and the role
  an item is only for shows by its id (`needs_role`, a role pill). History: the viewer's own (`id at line tone delta_line?`;
  `line` in `PAGE.log`'s words, which leave the amount to `delta_line`). Board: `id user_id place name amount_line`,
  the viewer's own name followed by "(you)", frozen coins left off.
- `economy_overview` (Manage Server): `view` (server, member), `member`. Server: `held_line members earned_line
  spent_line days (id day earned spent lost) open_requests boost_on boost_line? casino_line start_line? items_help
  discord_line work_line settings jobs (id job_id name pay_line role_id?) can_add_job pay (id role_id amount_line)`; `settings`
  holds each shown setting under its Field's name (pickers and durations as `economy_<key>`); `boost_line` says the
  boost that's on, or that none is. Member: the member window's `name balance_line
  earned_line spent_line streak_line place_line frozen can_change frozen_line? items_list? roles_list? cant_line? give_line take_line set_line freeze_line reset_line undo_id? undo_line?` (`cant_line`: the
  role order, a bot, or the self rule, as `/coins change` asks them, two to four Discord reads).
- `economy_records` (Manage Server): `view` (members, history, requests, items, item, job), `page`, `limit` (50 at
  most), `q`, `show` (all, frozen), `status` (open, done), `member`, `item`, `job`. Members: `id user_id name
  name_line balance_line earned_line streak last_at?` (`name_line`: the name, with "(frozen)" after a frozen member's). History: a member's, as the viewer's own. Requests: `id request_id
  user_id name at item_line about_line? can_done channel_id? message_id? ticket_id? done_line?`. Items: `id item_id name
  price_line gives_line stock_line sold in_shop role_line?`. Item and job: the window's form defaults. `role_line` says
  what keeps an item's role from being sold or given now (`roleProblem`), read once for the whole list (three Discord
  reads).

Methods. Done answers `{ done }`, the words shown after the press; a refusal is one sentence saying what to do next.

- `economy_item` (`needs: []`, for the presser alone): `item`, `what` (buy, use), `price` (what the confirm showed).
  Discord's Buy and Use it. Free checks first, from this server's rows: 3 seconds since the presser's last press on
  the page (`BUY_GAP_MS`, core's `item` cooldown, taken first and kept by every answer but a refusal), the item still
  for sale at that price, frozen coins, stock, the each-member limit, the balance; then a member Discord timed out is
  refused (camel's member read, already made). Then `shopper` (the server's roles, the one Discord read, for an item
  that gives one) and the card's `buyItem`, which checks it all again with every shop-role check of the card (staff
  powers, one of the bot's staff roles, a role above a buyer with staff powers, a deleted role) before the charge. Use
  is the card's `useItem`: staff are told first (the request post or a ticket), then the item is used up. What Discord
  refuses after those checks is answered with done words, never refused, as the cards answer it: a role it won't give
  (not charged, and the `shop-roles` problem stays for /settings), and a request post it won't take (the item stays;
  core.post keeps its count and stops after three, and staff are told only where it kept the problem). A refusal would
  undo the gap, the problem and that count, so the next press would ask Discord again at once. A role Discord won't
  give is also marked in kv (`economy:refused:<guild>:<role>`, the time, in `buyItem`, so the card's confirm shares
  it): for 10 minutes (`REFUSED_MS`), a buy of an item with that role gets the same done words before the server's
  roles are read and before any charge, so several members pressing Buy ask Discord once. The mark only runs out:
  nothing clears it sooner, not even staff setting an item's role again (the card's picker, or the page's item form).
  Every other no found once the server's roles were read for a role item (a deleted role, staff powers, a staff role,
  a role above a buyer with staff powers, one the buyer has, or a role the item is only for) is answered with done
  words too, nothing charged: "Not for sale right now." for what only staff can fix (staff see why in the item's
  window and in /settings), the buyer's own reason for the rest. The gap then holds the next press.
- `economy_change` (Manage Server): `member`, `what` (give, take, set, reset, freeze, unfreeze, undo), `amount`,
  `reason`, `undo`. `/coins change` and its Undo, through `changeCoins` and `undoChange`: never a bot or the server's
  owner, only a member below the presser (`core.mayActOn`), their own coins only with Staff can change their own coins
  or as the owner, Undo only the presser's own and only once, for 15 minutes.
- `economy_shop` (Manage Server): `item` (0 for a new one), `what` (save, show, delete), `on`, `name`, `price`,
  `description`, `reply`, `limit`, `kind` (collectible, role, request), `economy_role`, `length`, `stock`,
  `stock_was`, `economy_only_for`. The staff card's item form and Role and stock page, through `saveItem` and
  `changeProblem`/`applyChange` (`changeItem`'s two halves): a role picked now goes through `roleProblem` with the
  presser's own roles, and a request item needs a request or log channel, both before the real-money check, whose AI
  use counts for the day; an item with real money is answered `Not saved.` with the card's words (a refusal would
  undo that count). A role kept as it was isn't checked again. `stock_was` is the stock the item's window loaded
  (none: no limit): Stock is written only when the field differs from it, so what members bought while the window was
  open stays bought (`sold` is never written by a save). Delete keeps the row, so members keep what they bought. The
  default items are added first, as the staff card adds them.
- `economy_staff` (Manage Server): `what` (done, job, delete_job, pay, unpay, boost, end_boost), `request`, `job`,
  `name`, `economy_role`, `low`, `high`, `lines`, `pay`, `coins`, `times`, `length`. A request's Done (its post is
  edited as Done edits it; a post someone deleted is named in the done words), the staff card's Jobs (25 at most;
  empty lines are written for you, or the plain line once the day's AI for staff saves is used, as the done words
  say), Role pay and Coin boost, with the card's own choices.
- `economy_settings` (Manage Server): any shown setting, by its Field's name, `form` (channels: an empty channel
  Field clears it) and `was`, the overview's `settings` the caller loaded (every Form and Switch sends it; a call
  without it is refused, and the schema keeps it to the shown settings' Field names). Only a value that differs from
  `was` is checked and saved, so a form left open in another tab never puts back what someone changed since in
  `/settings` or on the page; "Nothing changed." when none differs. What `/settings` does with each: `core.checkSetting`
  (and the money's name and emoji as `/coins manage` checks them; a channel with `core.checkSettingIn`, one read that
  it is this server's and of the setting's kind, for each channel setting that changed), then `core.setSetting`. The
  picker Fields (`economy_logChannel`, `economy_requestChannel`, `economy_noCoinChannels`, `economy_casinoChannels`)
  check their ids too, but only where this bot's page offers the method: a bot can have the method without the page
  (an update never adds one), so the method checks every call itself. Keep each Field's `channelTypes` the setting's
  kinds or fewer (the log and request channels: text). Economy has no `settingsChanged`. The boost and the done-once
  flags aren't settable here.

Economy sends no DMs, here or in Discord, and kicks or bans no one: every message goes to a channel (`core.post`) or
answers the press.

Safe to change: the page's layout and its fixed words (keep each true for every case it shows on), which tabs show
and their order, page sizes (`most` in `pageOf` keeps each list under 64,000 characters), the words in `PAGE`, and
`BUY_GAP_MS`.

Not safe to change, as bots keep old copies of the page: a released handler's name, args and fields (add-only: new
names, optional args and fields are free; `released-ui.json` and `tests/templates-pages-copy.test.ts` guard it);
`needs` (only grows); the member handlers taking no member id (they read `who.user.id` alone); and the checks inside
each method, which are the cards' own functions (a page that skipped one would sell what Discord refuses).

## For other modules

- On the bus: `economy:reward` `{ guild, user, name, amount, from, note? }` → `{ balance }` (a prize, never
  multiplied); `economy:charge` (same data) → `{ ok: true, balance }` or `{ ok: false, text }`. With no economy in the
  bot nobody answers: treat a charge as refused ("Coins aren't on in this server.").
- Economy listens to `trivia:points` (a coin for 10 points; rounds need 2 players), `leveling:level-up` (level × 100)
  and `tickets:closed` (a request item's ticket). It emits `tickets:open` when `REQUEST_TICKET_TYPE` is set.
- `core.module("economy")?.balanceOf(guild, user)`: their coins, or 0.

## Tables

`economy_members` (balance, earned, spent, streak, the times of their last daily, work, chat and game, frozen),
`economy_days` (a member's day totals), `economy_log` (every other change), `economy_items`, `economy_inventory`,
`economy_roles` (shop roles given, with their end), `economy_requests`, `economy_jobs`, `economy_pay`,
`economy_pending` (one-use confirms), `economy_counters` (short ids per server). Add a column with a new migration at
the end of `MIGRATIONS` in `store.ts`.

## Limits

- The manifest asks for Manage Roles and nothing else: no message capability (`core.post` sends to the channels staff
  pick), no DMs, no moderation. Its role has to be above every shop role; adding one above it is refused when staff add
  the item, and a later change shows on the Economy page of /settings ("shop-roles").
- A message costs one economy statement after core's two, and a paid one a second; no Discord call and no AI. Chat
  coins stop while core's raid mode is on.
- AI is used twice, once each: `ctx.decide` checks a new or renamed shop item for real money (the word list decides when
  the day's AI budget is out; camel saying wait undoes the event rather than answering), and `ctx.ai` writes a new job's
  lines when staff leave them empty (an AI that can't answer gets the plain line). Staff saves get `AI_A_DAY` (30) of
  these a server a day, the card's and the page's together (`takeAi` in `store.ts`, kv `economy:ai:<guild>:<day>`);
  past them, the word list and the plain line, and the card and the page say so.
- Two forms, `economy-item` and `economy-job`. A bot has 25 in all, and the commonest all-in-one (core's two,
  moderation's eight, welcome's five, tickets' eight) leaves two, so an item's role, length, stock and who may buy it
  are picked on its Role and stock page, and role pay and boosts are picked from short lists.
- Timers: a temporary shop role's end (`role`, key `<user>:<role>`, moved when bought again) and a boost's end
  (`boost`). Core's queue: a role Discord was too busy to give, and the roles a reset takes back. The hourly sweep
  settles roles whose timer never fired, then prunes rows, in batches while time and platform calls allow.
- A take-back (a timed role's end, the sweep's, a reset's, in `takeBack` in `shop.ts`) is asked once. Discord saying
  wait queues it again; any other refusal is final at once, marks the role as a refused grant does (the same
  `economy:refused:<guild>:<role>` key, 10 minutes), and shows "I can't take back" in /settings. While the role is
  marked, no take-back asks Discord: its row stays for the sweep, and the problem is written only if none shows. So
  a reset of 50 shop roles Discord won't take asks Discord once.
- A queued grant (`roleJob` in `shop.ts`) is asked once too. Discord saying wait leaves it queued; any other refusal
  is final on that try (a retry's throw would undo the mark): the role is marked, every purchase it waited for is
  given back, and "I can't give" shows in /settings. A grant of a marked role isn't asked for, so 100 queued grants of
  a role Discord won't give ask Discord once.
- The `/coins give` confirm's public line is the click's own answer (`ctx.reply`), which needs no permission in the
  channel. If it still can't go, the gift stands and the confirm says so: a confirm is never pressed twice.
- Bots, DMs and other bots' messages earn nothing; a person's message addressed to another camel bot still does.
- Nothing is stored about chat but a 32-bit hash of the last paid message. Notes on gifts and staff reasons are kept
  with their log lines (180 days).
