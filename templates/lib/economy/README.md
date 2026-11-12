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
  lines when staff leave them empty (an AI that can't answer gets the plain line).
- Two forms, `economy-item` and `economy-job`. A bot has 25 in all, and the commonest all-in-one (core's two,
  moderation's eight, welcome's five, tickets' eight) leaves two, so an item's role, length, stock and who may buy it
  are picked on its Role and stock page, and role pay and boosts are picked from short lists.
- Timers: a temporary shop role's end (`role`, key `<user>:<role>`, moved when bought again) and a boost's end
  (`boost`). Core's queue: a role Discord was too busy to give, and the roles a reset takes back. The hourly sweep
  settles roles whose timer never fired, then prunes rows, in batches while time and platform calls allow.
- Bots, DMs and other bots' messages earn nothing; a person's message addressed to another camel bot still does.
- Nothing is stored about chat but a 32-bit hash of the last paid message. Notes on gifts and staff reasons are kept
  with their log lines (180 days).
