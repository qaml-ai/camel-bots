# Economy

A server's own coins. Members earn them (a daily with a streak, work shifts, chat), spend them in a shop of roles,
timed roles, request items and collectibles, send them to each other, and play coin flip and slots with stated odds.
Every coin that moves leaves a record, so anyone can see where their coins went. Coins are for fun only: never bought
with money, never cashed out (`config.ts`, founder decisions 5, 9 and 10).

## How it works

- **The ledger** (`ledger.ts`) is the only code that changes a balance. Routine earnings, prizes without a note and
  casino games go into the member's day row (`economy_days`); everything else is one line of `economy_log`. For every
  member, `balance = Σ day rows (daily + pay + work + chat + prizes + won − wagered) + Σ log deltas`, and a test checks
  it after random runs. Debits say `balance >= ?`, so a balance never goes below 0.
- **Chat coins** (`earn.ts`): a message of 4 characters or more pays 1 to 5 coins, once a minute, up to 200 a day, not
  for the same words twice. After core's two queries a message costs one statement; a paid one costs two. Bots, DMs
  and no-coin channels earn nothing. With moderation in the bot, it runs first and STOPs spam.
- **Clicks check again when they land.** Confirms are one-use rows (`economy_pending`); the buy confirm charges only
  the price the member saw. A role buy charges first, then gives the role; Discord refusing undoes the purchase in the
  same event, and a rate limit keeps the sale and queues the role.
- **Alt rules** bind the sender only: new Discord accounts (14 days) and new members (3 days) can't send, and nobody
  gets more than 10,000 coins a day from other members. Earning, buying and playing are never limited.
- **The casino** keeps a stated edge (2.5% on the flip, 4% on slots). Payouts that aren't whole coins round up or down
  by chance (`payout()` in `casino/odds.ts`), so every game pays exactly what it says on average.
- **Nothing posts by itself** except what a member or staff started. Logs go to the log channel when one is set.

## Commands (group `coins`)

`balance [member]`, `daily`, `work`, `give member amount [note]`, `shop`, `items`, `coin-history [member]`
(another's: staff), `richest`, `flip amount [call]`, `slots amount`; and for Manage Server, `change action [member]
[amount] [reason]` (Give, Take, Set, Reset, Freeze, Unfreeze; Undo once for 15 minutes) and `manage [name] [emoji]`
(the staff card: shop items, Starter shop, jobs, role pay, coin boost, post the shop, export, reset everyone).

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
`economy_pending` (one-use confirms), `economy_counters` (short ids per server). The boost and two done-once flags are
hidden settings (`settings.ts`), read free with the rest. Add a column with a new migration at the end of `MIGRATIONS`
in `store.ts`.

The bot needs Manage Roles, and its role above every shop role: a refusal shows on the Economy page of /settings
("shop-roles").
