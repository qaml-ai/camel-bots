# Giveaways

Template id `giveaways` (`templates/lib/giveaways/`), tier 3. Staff start a timed giveaway with one command. Members
enter with a button. At the end time the bot draws winners fairly, announces them with a ping, and keeps a public record
of every draw. A role rule, an account-age gate, extra entries for chosen roles, rerolls, ending early, cancelling, an
optional claim window and prize tickets (with the tickets module) come with it.

## 1. Who it's for

**What people build** (production, 1,721 published bots, comps key `giveaways`):

- **80 bots** have giveaways. Only 14 are mainly giveaway bots; **66 are all-in-one bots** where giveaways sit beside
  tickets (47 of the 80), moderation (30), an economy (20), welcome (17), staff tools (15), a shop (15) and polls (15).
  Leveling is in only 8. So this module must compose cheaply: small command text, no message handler, and seams that
  cost nothing when the other module isn't there.
- **49 of the 80 (61%) were used by people other than the owner** in the last 7 days, against 34% for all bots.
  Giveaways are a feature members actually touch.
- Servers are small to medium. The median bot's biggest server has about 20 members, 22 bots sit in a server of 100 or
  more, and the biggest has 3,243.
- What the summaries ask for: timed giveaways with entries tracked (7), rerolls (6), role-gated entry (3-5), invite
  rewards (4, out of scope: section 12), prize-claim tickets (2), first-click "drops" and wheels (2), and coins as
  prizes (12 pair with an economy). Most summaries just say "giveaways" beside six other features: the defaults are
  what most servers get.
- One failure seen in production fits this module: the most-used bot in this group failed 985 scheduled posts in two
  weeks to a channel it had lost permission for. `core.post` exists for exactly that.

**Jobs it does for a server**: build hype ("we hit 1,000 members, Nitro giveaway"), reward active or paying members
(role-gated, extra entries for boosters), and run prizes for events and streams, fairly enough that nobody accuses the
host of rigging it.

**Who touches it**

- **The owner** adds the bot and, optionally, picks a giveaway channel, a staff log and staff roles in `/settings`.
- **Staff** (the owner, and members with one of the server's staff roles from /settings' General page) start, end,
  reroll and cancel giveaways. There's no separate host role.
- **Members** press Join, check the results, and claim prizes.

## 2. What's out there

How the most-used giveaway bots work (genre level; ideas, not copies):

- **Starting**: one slash command with a duration ("2h", "3d"), a winner count and the prize, posted in the current
  channel. Most also have an interactive or form-based create. Durations are relative; time zones confuse people when
  bots print a fixed time instead of Discord's own timestamps.
- **The post**: the prize as a heading, "ends in …" as a live Discord timestamp, the host, the winner count, often the
  entry count, and one big Enter button (older ones use a reaction). Pressing it again offers a way to leave.
- **Ending**: the post is edited to show the winners, and a new message mentions them (edits don't ping). Ended posts
  often keep a button to see the entrants.
- **Staff tools**: end now, delete without drawing, reroll (by id, or a right-click app command), list running ones,
  and colours and emoji. The bigger ones add rules (required roles, message counts, levels from another bot, account
  age), bypass roles, blocked roles, bonus entries per role, a DM to winners, a claim time, first-click drops,
  scheduled and repeating giveaways. Rules and bonus entries are often behind a paid tier.

What admins and members complain about:

- **Giveaways lost on restarts**: bots that keep running giveaways in memory end them early or never.
- **Alts winning**: one person with several accounts gets several entries; organisers find out after handing the prize.
- **Winners who left or never answer**, and a manual reroll that nobody trusts ("they rerolled until their friend won").
- **Entry counts that lag or freeze**, and bots that slow down or get rate-limited in big servers.
- **Paywalls** for basic rules, and setup that takes reading docs.

**Discord's own features**: Discord has no native giveaways. What helps around one:

- **Discord timestamps** (`<t:…:R>`) show each reader the time in their own zone. The module uses them everywhere.
- **Ping roles**: members opt into a "Giveaways" role (Discord's Onboarding, or the welcome template's pings picker).
  Camel bots can't ping roles, so the host mentions it themselves (section 11).
- **Scheduled Events** list big moments in the Events tab; bots can't create them yet (section 11).
- **Polls** are for votes, not draws; nothing to integrate.

## 3. Principles

1. **Entries close on time, whatever happens.** Every Join checks the clock. Ending early moves the end time to that
   moment, so the clock is always the rule. Giveaways live in the database, so a restart loses nothing. After downtime
   the draw runs late, counts only entries from before the end time, and says so on the post.
2. **The end always finishes, exactly once.** It sets its own retry before it works, saves each step as it goes, stops
   early when time runs short, and gives up loudly (in /settings) after 5 tries. The draw is seeded at the start, so a
   run that has to be redone names the same winners.
3. **A fair draw anyone can follow.** Weighted by entries, nobody twice, and each person drawn is checked again (left
   the server, lost the role, now blocked). Every draw and redraw is public, with who did it and why. There is no
   command to pick a winner by hand.
4. **Safe by default.** Accounts younger than 7 days can't enter (the cheapest alt filter, free: it is read from the
   user id). One entry per account. The staff log warns when a winner's account or membership is new. No invite
   rewards.
5. **Light on Discord and on the bot.** No message handler: chatting costs this module nothing. A Join is a handful
   of queries and one reply. The post's entry count is edited at once while it's quiet and at most every 10 seconds in
   a rush, never once per click.
6. **Composes, and asks for little.** With tickets in the bot (47 of the 80), a winner opens a prize ticket with one
   press, through core v2's event bus. Coins, roles and items as prizes go in one function, `onWin` in `prizes.ts`.
   DMs to winners are off in code, so servers aren't asked for Manage Messages unless the owner wants them.

## 4. Out of the box

The moment it's added, with no setup:

- The server's owner runs `/… giveaway start prize:Nitro duration:1d` and a giveaway is posted in that channel, ending
  in a day, with 1 winner. The bot must be added to that channel; if it isn't, the reply says so and nothing is made.
  Other members who try get `Only staff can run giveaways. The server's owner can add staff roles in /settings, on the
  General page.`
- Anyone can enter, except Discord accounts under 7 days old. No extra entries, no claim window, no staff log, no DMs.
- At the end time it draws, edits the post, and announces the winner with a ping in the same channel.
- `/… giveaway list` shows anyone the running and recent giveaways.
- Permissions: none beyond posting. The draw reads each winner with `fetchMember` (to skip people who left) and the
  staff check reads roles, and neither needs a manifest flag any more (platform 38c766a0), so the manifest has no
  `roles`, `messages`, `channels` or `moderation`. A winner role (section 9) adds `roles`.

**Setup, about two minutes, all optional**:

1. `/settings` → General → **Staff roles**: who can run giveaways besides the owner.
2. `/settings` → Giveaways → **Giveaway channel**: where giveaways go when the command doesn't pick one.
3. **Staff log**: a staff-only channel for starts, ends, redraws and claims, with each giveaway's entry list.
4. **Time to claim a prize** (say 24h) if winners often don't respond.
5. **Roles with extra entries** (Server Booster), **Roles that can't enter** (a "Giveaway ban" role), and the account
   or server-time rules if the defaults don't fit.

## 5. Members' side and staff's side

All copy is exact. `{prize}` is shown escaped. Names are display names, escaped. `<t:…:R>` and `<t:…:f>` are Discord
timestamps. Numbers are per server, from 1 (`#12`). Lengths of time in copy are words (`7 days`, `24 hours`, `1 hour`,
from a small helper in `views.ts`), except lateness, which uses core's `formatDuration` (`3h 12m`). `winner(s)`,
`entries` and the like are `plural()`: `**1** winner`, `**2** winners`.

### The giveaway post (running)

A card (core's `card()`, built in `views.ts`), accent `COLORS.brand`:

1. Title: `🎁 {prize}`
2. `{about}` (only when given).
3. One line each:
   - `Ends <t:…:R> (<t:…:f>).`
   - `**{n}** winner(s). Hosted by {host name}.` (the host's name, not a mention: the first send would ping them)
   - `No one has entered yet.` or `**{people}** entered.` or, when extra entries made the two differ, `**{people}**
     entered, with {tickets} entries.`
4. Only when there are rules: `**Who can enter**` then one bullet each, in this order:
   - `• Members with <@&role>` (a role mention shows but doesn't ping)
   - `• Level {level} or higher` (only with `LEVEL_RULE`)
   - `• Discord accounts at least {7 days} old` (from the setting, shown whenever it isn't 0)
   - `• Members of this server for {3 days} or more`
   - `• Not members with <@&blocked>` (each blocked role, joined: `<@&a> or <@&b>`)
5. Only with extra-entry roles: `**Extra entries**` then `• <@&a>, <@&b> +{bonusEntries}`.
6. Row: button `🎉 Join` (primary), customId `giveaways:join:{number}`.
7. Footer: `-# Giveaway #{number}`

### Join and Leave (anyone; checks are in the code)

Pressing **Join** (all replies private):

- In: `You're in! Good luck.` With extra entries, a second line: `You have {tickets} entries, thanks to your roles.`
  Row: `Leave` (secondary, `giveaways:leave:{number}`). Tickets are 1, plus the Extra entries setting when they have
  any of the extra-entry roles, counted when they join and kept.
- Already in: `You're already in. Good luck!` Row: `Leave`.
- After the end time, while the draw runs: `This giveaway has ended. The winners will be drawn in a moment.` Once
  drawn: `This giveaway has ended.` After a cancel: `This giveaway was cancelled.` Gone (purged, or a stray post):
  `This giveaway isn't running.`
- A rule not met, nothing written:
  - `You need the <@&role> role to enter.`
  - `You need level {level} to enter. You're level {theirs}.`
  - `Your Discord account is too new to enter. You can enter <t:…:R>.` When that's after the end:
    `Your Discord account is too new to enter this one. Accounts must be at least {7 days} old.`
  - `You joined this server too recently to enter. You can enter <t:…:R>.` (same "this one" form after the end)
  - `You can't enter giveaways in this server.` (a blocked role)
  - The member couldn't be read: `I couldn't check your roles just now. Try again in a minute.`

Pressing **Leave** (on that private reply) edits it in place: `You left the giveaway for **{prize}**.` Row:
`Join again` (`giveaways:join:{number}`). A Join on the private reply edits it in place to the same replies as above.
After the end time Leave says `This giveaway has ended.` and changes nothing.

### The ended post

The post is edited (edits don't ping), accent `COLORS.good`:

1. Title `🎁 {prize}`, and the about text as before.
2. `Ended <t:…:R>. **{people}** entered.` Ended early by staff: `Ended early by {staff name} <t:…:R>. **{people}**
   entered.`
3. One of:
   - `🏆 Won by <@a>.` / `🏆 Won by <@a>, <@b> and <@c>.` (the current winners: after a redraw, the new ones)
   - `Nobody entered, so nobody won.`
   - `Nobody who entered could win. Press Results to see why.`
4. Late (more than 5 minutes after the end time): `-# The bot couldn't run when this was due, so the draw was {3h 12m}
   late. Entries closed on time.`
5. Row: `📋 Results` (secondary, `giveaways:results:{number}`).
6. Footer: `-# Giveaway #{number}`

The cancelled post, accent `COLORS.muted`, no buttons: title `🎁 {prize}`, `This giveaway was cancelled. Nobody won.`,
footer `-# Giveaway #{number}`.

### The announcement (a new message in the giveaway's channel, so the ping lands)

A card, accent `COLORS.good`, sent with `core.post` (purpose `winners`):

- The server's **Winner message** setting, default `🎉 Congratulations {winners}! You won **{prize}**.` (`{winners}`
  is the mentions joined: `<@a>, <@b> and <@c>`; `{host}` the host's name).
- Fewer could win than asked: `Only {k} could win, so there {is 1 winner / are k winners} instead of {n}.`
- How the prize reaches them, one of:
  - Claim window on: `Press **Claim** within {24 hours} to get your prize, or a new winner is drawn.` Row: `🎁 Claim`
    (success, `giveaways:claim:{number}`).
  - No claim window, tickets in the bot: `Press **Get your prize** to open a ticket with the staff.` Row:
    `🎁 Get your prize` (success, `giveaways:claim:{number}`).
  - Neither: `{host name} will be in touch about your prize.`
- Late: `-# Sorry for the wait. The bot couldn't run when this was due.`
- Footer: `-# [Giveaway #{number}](<post link>) · {people} entered`

No winner: `Nobody entered the giveaway for **{prize}**, so there's no winner.` or `Nobody who entered the giveaway
for **{prize}** could win, so there's no winner.` (no pings, no button).

A redraw (staff's reroll, or an unclaimed prize) is a new announcement:
`🎉 Congratulations <@b>! You won **{prize}** in place of {old name}.` (several: `<@b> and <@c>` … `in place of {old}
and {old}`) then, for a reroll, `Staff drew a new winner.`, or for an expired claim, `{old name} didn't claim it in
time.` Then the prize line and button as above, and the footer. The ended post is edited to the current winners.

### The DM to winners (only with `GIVEAWAYS_DM` on in code)

Queued in the `dm` lane, one per new winner: `🎉 You won **{prize}** in **{server}**!` then `[Go to the giveaway](<post
link>)`. With a Claim or Get your prize button on the announcement: the announcement's prize line and that button
(`giveaways:claim:{number}:{guild}`: a DM click has no server, so the customId carries it). Without: `{host name}
will be in touch.`

### Claim and Get your prize (anyone; only current winners succeed)

One handler, `giveaways:claim:…`, in `claim.ts`:

- Not a winner: `Only this giveaway's winners can claim it.`
- Claimed already: `You've claimed it already.`
- After their deadline, or replaced: `The time to claim this ran out.`
- Claimed, no tickets in the bot: `You claimed **{prize}**. {host name} will be in touch.`
- Claimed, tickets in the bot: `You claimed **{prize}**. Your prize ticket is <#thread>. The staff will help you
  there.` If tickets refused it: `You claimed **{prize}**. {tickets' refusal sentence} {host name} will be in touch.`
- Every claim also posts a notice that pings the host, in the staff log if set, else in the giveaway's channel:
  `🎁 {name} claimed **{prize}** (giveaway #{n}). <@host>, please hand it over.` (`Their ticket is <#thread>.` when
  one opened.) Without it the host would never hear of a claim on a server with no log.

The prize ticket goes through tickets' own seam (tickets.md 5.9), never its files. When `core.module("tickets")` (core
v2's read-only registry) says tickets is in the bot, the claim emits:

```ts
const [result] = await core.emit("tickets:open", {
  guild, user: { id, name },
  type: PRIZE_TYPE,                        // "prize" (config.ts): camel-builder adds the type to tickets' TICKET_TYPES
  from: "giveaways", ref: `giveaway:${number}`,
  heading: "Giveaway prize",
  answers: [{ label: "Prize", value: prize }, { label: "Giveaway", value: `#${number}, won <t:${drawnAt}:f>` }],
  lines: [`Hosted by ${hostName}.`],
  channel: giveawayChannel,                 // where its thread goes when no panel offers the type
  answer: false,                            // giveaways answers the click itself
});
// result: { opened: { number, channel } } or { refused: "…" }
```

The claim is saved in the same event, before the emit, so a failed open still leaves the prize claimed.

### Results (anyone, on the ended post; private)

A card, title `Giveaway #{number}`:

- `**{prize}**. {people} people entered, with {tickets} entries.` (`, with … entries` only when extra entries made
  the two differ)
- `You were in with {k} entries.` or `You were in.` (1 entry) or `You didn't enter this one.`
- `🏆 Won by <@a> and <@b>.` and, per claim, `<@a> claimed it.`
- One line per redraw, oldest first: `🔁 <@b> was drawn in place of {name}, who didn't claim in time.` /
  `🔁 Staff drew <@b> in place of {name}.`
- When people drawn were skipped: `{k} people drawn were skipped. They had left the server or no longer met the
  rules.`
- `-# Drawn <t:…:f>. Every draw and redraw shows here.`

While a draw is still running: `The winners are still being drawn. Try again in a minute.`

### Staff commands (group `giveaway`; private, except `list`)

No `requires`: hosts are the server's staff, which Discord's permissions can't express. Each staff command first
checks `core.isStaff(guild, user)` (the owner, or a staff role from /settings' General page). Others get `Only staff
can run giveaways. The server's owner can add staff roles in /settings, on the General page.` and nothing changes. The
module sets `staff: true`.

The exact command text (`COMMANDS` in `index.ts`), about 500 characters. Staff commands are shown to everyone and
refused in code, so their descriptions start "Staff:" (seams.md, section 6):

| Command | Description | Options (name: description) |
|---|---|---|
| `start` | Staff: Start a giveaway | `prize` (string, required): What they win · `duration` (string, required): 30m, 2h, 3d, or a date and time · `winners` (integer): How many win · `channel` (channel, text and announcement): Where to post it · `role` (role): Only this role can enter · `about` (string): More about the prize |
| `end` | Staff: End a giveaway now and draw | `giveaway` (integer): Its number (newest by default) |
| `reroll` | Staff: Draw a new winner in place of one | `giveaway` (integer): Its number (newest by default) · `member` (user): The winner to replace |
| `cancel` | Staff: Stop a giveaway with no winners | `giveaway` (integer): Its number (newest by default) |
| `list` | Running and recent giveaways | none (for everyone) |

With `LEVEL_RULE = true` (config.ts; camel-builder sets it when the bot has leveling), `start` gains `level`
(integer): Least level to enter.

**`start prize duration [winners] [channel] [role] [about]`**

- Posted: `Posted giveaway #{number} in <#channel>. It ends <t:…:R> (<t:…:f>).` then `Wrong time or prize? Cancel it
  and start again.` Row: `Cancel it` (secondary, `giveaways:ask-cancel:{number}`).
- The server's first giveaway adds: `This bot can't ping roles. To tell a role about it, mention the role yourself in
  <#channel>.`
- Refusals, nothing posted:
  - A bare number: `Add a unit to the time, like 30m, 2h or 3d.`
  - Unreadable: `I can't read "{text}" as a time. Try 30m, 2h, 3d, or a date and time like 2026-12-01 18:00.`
  - `A giveaway runs 1 minute at least.` / `A giveaway runs 60 days at most.` / `That time has passed.`
  - `Winners must be a whole number from 1 to 20.`
  - `Keep the prize under 200 characters.` / `Keep the about text under 1,000 characters.`
  - Role @everyone: `Everyone has @everyone. To let everyone enter, leave out the role.`
  - Level (with `LEVEL_RULE`) but no leveling in the bot (`core.module("leveling")` is null): `This bot has no
    levels, so it can't check them. Leave out
    level, or ask the bot's owner to add leveling.` Level not 1-1,000: `Level must be a whole number from 1 to 1,000.`
  - `This server has 25 giveaways running, the most at once. End or cancel one first.`
  - The post refused: `I couldn't post the giveaway. {core.post's problem text}` (for example `The bot isn't added
    to #prizes. Add it there, or pick another channel.`)

A date and time is read in the server's time zone (core v2's one setting; UTC until a server sets one) and echoed as a
Discord timestamp, which shows in the staff member's own zone, so a mistake shows before anyone enters.

**`end [giveaway]`** (the newest running by default): ends it now, or finishes one whose end got stuck.
`Giveaway #{number} ended. Won by <@a>.` / `Giveaway #{number} ended. Nobody entered.` / `Giveaway #{number} is
ending. The winners will be announced in a minute.` (the run stopped short and its retry finishes it) /
`There's no running giveaway.` / `There's no giveaway #{number}.` / `Giveaway #{number} has ended already.` /
`Giveaway #{number} was cancelled.`

**`reroll [giveaway] [member]`** (the newest ended by default): draws one new winner in place of `member`. With one
winner, `member` may be left out. With places empty (the draw found fewer winners than asked, or stopped at its skip
cap) and no `member`, it draws for the empty places instead, from the people never drawn: `Drew <@b> for the empty
place.` With a claim window, the new winner gets a full window of their own. `Drew <@b> in place of {name}.` A redraw
that finds nobody says why: `Nobody else who entered could win, so {name} keeps the prize.` (or, for the empty places,
`Nobody else who entered could win.`) when everyone was drawn, and when the redraw stopped at the skip cap, with people
never drawn, `The draw stopped early and found no one new, so {name} keeps the prize. To try again, use giveaway
reroll.` (for the empty places, `The draw stopped early and found no one. To draw more, use giveaway reroll.`).
Refusals: `Giveaway #{number} hasn't ended yet. End it first with giveaway end.` /
`Giveaway #{number} is still being drawn. Try again in a minute.` / `{name} didn't win giveaway #{number}.` /
`Giveaway #{number} has {k} winners. Pick which one to replace.` / `Everyone who entered has been drawn already, so
there's nobody new to draw.` / `Giveaway #{number}'s entries were cleared 30 days after it ended, so it can't be
redrawn.` / `Giveaway #{number} was cancelled.`

**`cancel [giveaway]`** (the newest running by default), and the start reply's `Cancel it`: a confirm card, accent
`COLORS.bad`: title `Cancel giveaway #{number}?`, text `**{prize}** gets no winner, and its {people} entries are
dropped. This can't be undone.`, row `Cancel giveaway` (danger, `giveaways:cancel:{number}`). Pressed: the card becomes
`Giveaway #{number} is cancelled.` Ended already: `Giveaway #{number} has ended already. To change a winner, use
giveaway reroll.`

**`list`** (anyone, private): a card `Giveaways`. Running, up to 10, soonest first:
`**#{number} · {prize}** in <#channel>. Ends <t:…:R>. {people} entered. [Go to it](<link>)`. Then `**Ended
recently**`, up to 5 from the last 7 days: `**#{number} · {prize}**. Won by {names}. [Go to it](<link>)` (or
`Nobody won.`). Empty: `No giveaways are running. Staff start one with giveaway start.`

### Who may press what, and how it's checked

- Staff commands: `core.isStaff` in the code (no `requires`). `list` is for everyone.
- Join, Leave, Results, Claim: anyone. The code checks the rules, the clock, and (Claim) that they're a current winner.
- `Cancel it` and `Cancel giveaway` sit only on private replies to a staff command, which only that staff member can
  see and press (leveling's reset confirm works the same way), so they don't check again. **Never put a staff button
  on the public post** without a `core.isStaff` check (README says so).

### The staff log (with a Staff log channel set; names, not mentions, so winners aren't pinged twice)

- `🎁 {staff} started giveaway #{n} in <#c>. **{prize}**, {k} winner(s), ending <t:…:f>.`
- `🏁 Giveaway #{n} ended. {people} entered. Won by {names}.` Attached: `giveaway-{n}-entries.csv` (user id, name,
  entries, when they entered; the first 10,000, with `-# The first 10,000 of {people} entries.` when there are more).
- `⏰ Giveaway #{n} ended {3h 12m} late because the bot couldn't run. Entries closed on time.`
- `Skipped {name}, who had left the server.` / `Skipped {name}, who no longer had <@&role>.` / `Skipped {name}, who
  has a role that can't enter.` / `Skipped {name}, who is below level {L}.` / `Couldn't check {name}'s roles, so they
  were kept.`
- `⚠️ {name} won giveaway #{n}. Their Discord account is {3 days} old.` and/or `They joined the server {2 hours} ago.`
  (accounts under 30 days, or in the server under 1 day) then `Check before handing out the prize.`
- `🔁 {staff} redrew giveaway #{n}. {new} replaces {old}.`
- `⏰ {old} didn't claim giveaway #{n} in {24 hours}. {new} was drawn instead.` / `Nobody claimed giveaway #{n} after
  3 draws.` / `{old} didn't claim giveaway #{n} in time, and there's nobody left to draw.`
- The claim notice above (it pings the host).
- `🛑 {staff} cancelled giveaway #{n}. Nobody won.` / `🗑️ Giveaway #{n}'s post was deleted, so it was cancelled.`
- With DMs on: `Couldn't DM {name}. Their DMs are closed.`

## 6. Settings

Read with `await core.settings(guild)`, live. A change applies from the next Join or draw, and a running post shows it
at its next edit.

| Key | Kind | Label | Default | Why |
|---|---|---|---|---|
| `channel` | channel (text, announcement) | Giveaway channel | empty: "Where the command is used" | Most servers keep one #giveaways; empty works anywhere with no setup. |
| `logChannel` | channel (text) | Staff log | empty: "No log" | Accountability for every start, end, redraw and claim, with the entry list. Off until picked, as staff channels vary. |
| `accountAge` | duration, 0-365d | Account age to enter | `7d` | The cheapest alt filter, and free (read from the user id). 0 lets anyone in. |
| `memberAge` | duration, 0-365d | Time in the server to enter | `0` | Off: growth giveaways want new members. Servers fighting join-to-win alts set 1d. |
| `blockedRoles` | roles, max 10 | Roles that can't enter | none | A "Giveaway ban" role, or Muted. |
| `bonusRoles` | roles, max 10 | Roles with extra entries | none | Server Boosters, supporters. |
| `bonusEntries` | number, 1-10, whole | Extra entries for those roles | `1` | One simple number covers what most servers do (boosters get a second entry). |
| `claimTime` | duration, 0-30d | Time to claim a prize | `0` | 0 means no claiming (the host hands it out). 24h fixes ghost winners. |
| `message` | text, max 300 | Winner message | `🎉 Congratulations {winners}! You won **{prize}**.` | Servers like their own words. `{winners}`, `{prize}`, `{host}`. |

Help lines (one each, plain): `channel` "Where giveaways go unless the command picks a channel. The bot must be added
there." `logChannel` "Where the bot notes each start, end, redraw and claim." `accountAge` "New Discord accounts can't
enter until they're this old. This stops most alts. 0 lets anyone in." `memberAge` "How long someone must be in the
server before they can enter. 0 lets them enter right after they join." `blockedRoles` "Members with any of these
can't enter." `bonusRoles` "Members with any of these get extra entries." `bonusEntries` "How many extra entries those
roles give." `claimTime` "0 means no claiming. Otherwise winners press Claim in time, or a new winner is drawn."
`message` "{winners} mentions the winners. {prize} is the prize. {host} is the host's name."

`panelText` on the Giveaways page: `{k} giveaways are running now.` (or `No giveaways are running.`) and `The owner
and the staff roles on the General page can run giveaways.`

**What camel-builder changes in code** (`config.ts`): `REFRESH_MS` 10 s (fastest post refresh in a rush),
`MAX_RUNNING` 25 a server, `MAX_WINNERS` 20, `MIN_DURATION` 1 minute, `MAX_DURATION` 60 days, `LATE_NOTE_MS` 5 minutes,
`AUTO_REDRAWS` 3, `MAX_TRIES` 5, `ENTRIES_KEPT_MS` 30 days, `NEW_ACCOUNT_WARN_MS` 30 days, `NEW_MEMBER_WARN_MS` 1 day,
`PRIZE_TYPE` "prize", the Join button's label and emoji, every text above, `LEVEL_RULE` (false) and `GIVEAWAYS_DM`
(false; true adds `messages: true`).

## 7. Data

All tables keyed by `guild_id` first; Discord ids as TEXT; migrations append-only (`store.ts`, `MIGRATIONS`).

```sql
create table if not exists giveaways_giveaways (
  guild_id text not null, number integer not null,
  channel_id text not null, message_id text not null,
  host_id text not null, host_name text not null default '',
  prize text not null, about text not null default '',
  winners integer not null, role_id text, level integer not null default 0,
  status text not null,                       -- running, ended, cancelled
  starts_at integer not null,
  ends_at integer not null,                   -- an early end sets it to the moment it ended
  ended_at integer, ended_by text, late_ms integer not null default 0,
  entries integer not null default 0, tickets integer not null default 0,
  shown_entries integer not null default 0, shown_at integer not null default 0,
  seed text not null,                         -- 32 hex characters, made at start
  round integer not null default 0,           -- the latest draw: 1 is the end, then +1 each redraw
  step text not null default '',              -- '' nothing pending; draw, post, commit, announce, log
  tries integer not null default 0,           -- runs of the unfinished round
  redraws integer not null default 0,         -- automatic redraws for unclaimed prizes
  primary key (guild_id, number))
create index if not exists giveaways_running on giveaways_giveaways (guild_id, status, ends_at)
create table if not exists giveaways_entries (
  guild_id text not null, number integer not null, user_id text not null,
  name text not null default '', tickets integer not null default 1, entered_at integer not null,
  primary key (guild_id, number, user_id))
create table if not exists giveaways_winners (
  guild_id text not null, number integer not null, user_id text not null, name text not null default '',
  round integer not null, status text not null,  -- won, claimed, replaced, expired, skipped
  reason text not null default '', replaces text, drawn_at integer not null, claim_by integer, claimed_at integer,
  primary key (guild_id, number, user_id))
```

- Skipped people go in `giveaways_winners` too, so they're never drawn again and Results can count them.
- Counters (`entries`, `tickets`) live on the giveaway row, changed only when the insert or delete changed a row: no
  `count(*)` over thousands of entries.
- **Kept**: no messages are stored, only ids, display names, entry counts and times. Entries are deleted 30 days after
  the end (a `purge` timer), which closes the reroll window. Each purge also deletes any of that server's entries from
  giveaways ended more than 30 days ago (so a lost purge is repaired by the next), and that server's giveaways and
  winners ended more than 365 days ago. A cancelled giveaway's entries are deleted at once.
- Size: an entry is about 100 bytes, so 100,000 entries is about 10 MB of the bot's 100 MB.

## 8. Using the platform well

**No message handler.** Giveaways reads no messages, so chatting costs it nothing, and a giveaway-only bot gets no
message events at all. That is the whole "cheap path for every message".

**The cheap path for every click.** A Join is core's 2 queries (migrations, settings), then 1 read of the giveaway,
1 insert of the entry (`on conflict do nothing`, so a second Join writes nothing), 1 update of the counters, and 1
private reply. Only when needed: 1 `fetchMember` (a role rule, server time, blocked roles or extra-entry roles; else
none), 1 `levelOf` read through the registry (a level rule), 1 edit of the post when it's quiet, and 1 timer upsert in a rush.
Account age needs no call: it is the user id's timestamp, `Number(BigInt(id) >> 22n) + 1420070400000`. A bot's
events run one at a time across all its servers, so this matters: a rush of 1,000 Joins in a minute is 1,000 events
in a row.

**Editing the post: batch it.** Two limits make an edit per click wrong. Camel allows 200 Discord actions per 10 s per
bot, across all its servers (fetchMember, replies and edits all count), and Discord limits edits in one channel to
about 5 every 5 seconds. The rule:

- After a Join or Leave changes the count, the post is edited **at once** when it was last edited 10 seconds ago or
  more (`REFRESH_MS`), or still shows no entries. A Join pressed on the post edits it through the click itself
  (`ctx.discord.edit(event.message.id, …)`, the interaction's own message, outside the channel's limit); a press on
  the private reply edits it with `ctx.discord.edit(message_id, layout, channel_id)`.
- Otherwise `core.timers.set({ guild, kind: "refresh", key: number, when: new Date(shown_at + REFRESH_MS) }, { sooner:
  true })` (core v2's `sooner`: more clicks in the window never push it later). The timer edits the post once to the
  current count and sets `shown_at`. So a busy giveaway is edited at most every 10 seconds; a quiet one shows each
  entry at once.
- A refresh does nothing unless the giveaway is `running`, its step is `''` and its end time is ahead: a refresh that
  fires after the end never puts the Join button back. The end cancels the refresh timer too. A refresh edit that
  fails is logged and left; the next Join tries again ("Unknown Message" cancels, as in section 10).
- The first entry always shows at once, so after a lone Join there is no timer sooner than the end (the builder-eval
  `giveaway` task fires the bot's alarm by hand after one Join, and must reach the end).

**Core's timers** (never `ctx.schedule`). `start` sets exactly one: the end.

- `end`, key `{number}`: set at start with **`when: new Date(endsAt)`**. A number is a delay; core v2 throws on a
  delay over a year, which catches `endsAt` passed as a number. The same timer is the retry of any unfinished round
  (below).
- `refresh`, key `{number}`: as above.
- `claim`, key `{number}:{round}`: at the round's draw time + `claimTime`.
- `purge`, key `{number}`: at the end + 30 days.

**Rounds, and how one always finishes.** Every draw is a round: round 1 is the end; a reroll or an unclaimed prize
starts the next. `runRound` in `finish.ts` runs it in steps, saved in `step`, each skipped when done:

0. **Set the retry first**: the `end` timer for 2 minutes from now (core deleted the row before calling the handler,
   so this sets a new one; on `/giveaway end` it moves the planned one). `tries` + 1. Past `MAX_TRIES` (5): stop, cancel
   the timer, and `core.problem(guild, "draw-{n}", "Giveaway #{n} couldn't finish. The bot's logs say why. Run
   giveaway end {n} to try again.")`.
1. **`draw`** (round 1 first sets `ends_at = min(ends_at, now)`, so Joins are refused by the clock from here on): pick
   people one by one and check each (below); each outcome is saved as it's found.
2. **`post`**: edit the post to show the round's winners. "Unknown Message" or "Unknown Channel" on round 1 cancels
   the giveaway instead (section 10); on a redraw it's ignored. Any other error is logged, and the round goes on.
3. **`commit`**, database only, one transaction: round 1 sets status `ended`, `ended_at`, `late_ms` and the `purge`
   timer; every round sets winners' `claim_by` and the `claim` timer (claim window on), queues the DMs (with
   `GIVEAWAYS_DM`) and calls `onWin` in `prizes.ts` per new winner (caught and logged: a prize bug never blocks or
   repeats a round). Coins or items paid there land exactly once, with the round.
4. **`announce`**: `core.post` (purpose `winners`). `busy` ("slow down", 5xx) leaves the step for the retry; any other
   refusal shows in /settings and the round goes on (the winners are in `list` and Results).
5. **`log`**: the staff log lines (and the entries file on round 1). Then `step` `''`, `tries` 0, and the `end` timer
   cancelled.

**Short runs**, as events.md does: before each Discord call (each person's check, the edit, the announcement, the log),
`runRound` checks `core.timeLeft()`. Under 10 s, it moves its `end` timer to 2 s from now and returns: what it did is
saved, a send never starts unless it can finish and commit, and many ends at once spread over a few alarm runs.

**What each failure leaves**, so the end is airtight:

| What goes wrong | What's saved | What happens next |
|---|---|---|
| A step throws (a bug, an unexpected error) | Every step before it, and the retry (set first), because the timer handler catches the throw and logs it: core v2 undoes all of a handler's writes when it throws, the retry included ([seams.md](seams.md), section 5) | The retry runs 2 minutes later from that step. After 5 tries, /settings says so. |
| Time runs short | Everything so far | The run returns; its retry runs 2 s later. |
| The event fails anyway (cut off, a crash, a storage error) | Nothing from that run: its writes are undone, the timer row's delete too | Core's alarm (set for a minute on before any timer runs) comes back and runs the timer again from the last saved step. A send of the lost run may repeat; because the draw is seeded, it names the same winners. Short runs make this the rare case. |
| Downtime | | The alarm fires late, once. Every due end runs, oldest first. |
| A `/giveaway end`, `reroll` or Claim whose round throws | The command catches it, so its retry and progress are saved | The reply says the giveaway is ending, and the retry finishes it. |

**Two at once.** A bot's events run one at a time, so nothing truly races; each handler re-reads the row:

- `/giveaway end` and the end timer: whichever runs first ends it; the other finds `ended` (or an unfinished step,
  and resumes it) and stops. The command's run moves the same `end` timer, so there's never a second copy.
- Reroll, a claim timer or a Claim while a round is unfinished: the reroll is refused (`…is still being drawn…`), the
  claim timer sets itself again 2 minutes on, and a Claim works only for winners already committed (the button
  appears only after `announce`).
- A claim timer for an old round: it acts only on that round's winners still `won` whose `claim_by` has passed;
  replaced or claimed ones are left alone.
- Cancel during an unfinished round 1: allowed (status `cancelled`, saved outcomes deleted); the retry finds it
  cancelled and stops.
- A refresh after the end: does nothing (above).

**Late.** `late_ms = now - ends_at` at round 1. Only more than 5 minutes late (`LATE_NOTE_MS`) gets the late note, so
the ordinary queueing of many ends at once is never called downtime. A draw is never skipped, however late. Live, a
timer never fires early. In a preview fired by hand it does, and the end still ends: the timer is the signal, and
round 1's `ends_at = min(ends_at, now)` closes entries at that moment.

**Self-heal.** A Join or `list` that finds a running giveaway more than a minute past its end time, with `tries` under
5, sets its `end` timer for 1 second from now with `{ sooner: true }` (which also re-arms core's alarm if it was lost).

**The draw** (`draw.ts`, pure, unit-tested):

- The draw key is 32 hex characters made at start from `Math.random` (bot code runs in a bare V8 with no `crypto`;
  each event is a fresh process, seeded by V8). Round `r` uses the sfc32 generator seeded with the key's four 32-bit
  words, the last one XORed with `r`, after 12 warm-up steps. The key is never shown: it isn't a proof to members
  (the bot's owner could read it) until the draw lock (section 14). What it buys now is that a redone run picks the
  same people, and that tests are exact.
- A pick: the pool is the entries with `entered_at <= ends_at` and no row in `giveaways_winners` (anyone drawn before,
  in any round or earlier in this one). One query sums its tickets (`T`), `x = floor(random() × T)`, and one query
  finds the entry where the running sum (`sum(tickets) over (order by user_id)`) passes `x`. That person is drawn.
  Repeat until the round has enough winners or the pool is empty. Two short queries a pick, at any size.
- A resumed round skips one random number for each outcome it already saved, then goes on: the same picks as a run
  that was never cut.
- Each person drawn is checked with `fetchMember`: gone (null) → skipped, left the server; a blocked role, the
  giveaway's role missing, below its level, or in the server less than `memberAge` → skipped with that reason. A
  Discord error reading them → kept, and the log says so (never skip someone over the bot's own failure). Account age
  was checked when they joined and doesn't change.
- Every draw is weighted by entries, without replacement: someone with 2 entries is twice as likely as someone with
  1 to be picked first, and nobody wins twice.

**`post()`**: the giveaway (purpose `giveaway`), announcements (`winners`), the staff log (`log`) and claim notices
(`claims`). Refusals show on the Giveaways page of /settings. Edits (`refresh`, the end, cancels) go through
`ctx.discord.edit`, caught: "Unknown Message" or "Unknown Channel" means the post is gone (section 10).

**The queue**: DMs to winners (with `GIVEAWAYS_DM`) in the `dm` lane, 8 a minute bot-wide.

**Layouts**: the post, the ended post, the announcement, Results, the list and confirm cards, all with core's `card()`
(`views.ts`). Each stays under 15 components and well under 4,000 characters (prize 200, about 1,000). A layout is
edited with a layout.

**Forms**: none in v1. `start` takes command options instead, because a form holds 5 fields at most and can't be
prefilled, while options give Discord's own channel and role pickers and a one-line start for staff who know it.

**`ctx.decide`, `ctx.ai`, agents: none in v1.** A draw must be random, not judged, and the rules are roles and numbers.
Two later uses fit `ctx.decide` well (section 14): checking a quiz answer to enter (about $0.00002 an answer), and a
calibrated "looks like an alt" note on winners for the staff log.

**Cost per day** (AI cost is $0 at every size: when the AI budget runs out, nothing changes):

| Server | Typical use | Events a day | Discord calls |
|---|---|---|---|
| 100 members | 1 giveaway a week, 20 entries | about 4 | a reply per Join, about 4 at the end |
| 5,000 members | 1 a day, 400 entries | about 450 (400 Joins, up to 40 refreshes, the end, Results) | about 500 |
| 50,000 members | 2 a day, 4,000 entries each | about 9,000 | about 9,500 (twice the Joins with a role rule); at most 6 post edits a minute per busy giveaway |

At 50,000 members the cost is the bot's time, not money: each Join is a fraction of a second, and a rush delays other
features' events for a minute or two. That's why the Join path stays this small.

**Seams with other templates**

- **tickets** (tickets.md 5.9): a claim emits `tickets:open` (type `prize`, `from: "giveaways"`, `ref:
  "giveaway:{n}"`, `answer: false`) when `core.module("tickets")` says tickets is in the bot; giveaways reads the
  answer `emit` gives back. Nothing imports tickets' files. camel-builder adds the `prize` type (no questions, `ai:
  false`) to tickets' types when it composes the two.
- **economy** (economy.md §8, through the bus as [seams.md](seams.md) sets out): a coin prize in `onWin` in
  `prizes.ts` emits `economy:reward` `{ guild, user, name, amount, from: "giveaways", note: "Giveaway #12" }`, with a
  `coins` option on `start`; a coin entry fee in `enter.ts`, before the insert, emits `economy:charge` and enters them
  only when the answer is `{ ok: true }` (else its `text` is the reply). Both are saved with the entry or the round in
  one event. Nothing imports economy's ledger. Real-value prizes stay free to enter.
- **leveling**: with `LEVEL_RULE`, the `level` rule reads `(await core.module("leveling")?.levelOf(guild,
  user))?.level ?? 0` (no XP yet is level 0), on Join and again at the draw. `start` refuses `level` when
  `core.module("leveling")` is null. Never `leveling_members`. A server whose leveling gives a role at level 10 can use
  the `role` rule instead, with no seam at all.
- **events/scheduler** (events.md §8.6): the same timer patterns, set first, short runs, and late handled on purpose.
  A giveaway can be announced by a scheduled post; scheduled starts are later.
- **collecting, store, games**: `onWin` gives an item through `collecting:give` (`{ guild, user, name, item, from:
  "giveaways" }`, answered `{ given }` or `{ refused }`); the store's
  Customer role is a `role` rule ("buyers only").
- **verification**: the `role` rule with the verified role.
- **welcome**: its pings picker makes a "Giveaways" role. Bots can't ping roles, so the host mentions it after a start.
- **moderation**: a "Giveaway ban" role goes in Roles that can't enter. Moderation's scam patterns catch fake "free
  Nitro giveaway" messages from members; this module's own posts are the bot's and never scanned.
- **ai-character, ai-helpdesk**: a later agent tool answers "when does the giveaway end?".
- **applications, voice-character, rp-community**: none.

## 9. Changes people will ask for

| Request | Where |
|---|---|
| Different words: the winner message, the post, the button | `/settings` (Winner message); `config.ts` (texts, button label and emoji); `views.ts` (the look) |
| Only Manage Server can run giveaways | `index.ts`, in three places. In `COMMANDS`, add `requires: ["manageServer"]` to all four staff commands (`start`, `end`, `reroll` and `cancel`); their descriptions can lose "Staff:" (Discord hides them from members). Drop the `core.isStaff` line in `command`, which guards all four at once. Then change the other `core.isStaff` check, in `interaction` for the Cancel it and Cancel giveaway buttons, to `(await ctx.discord.memberPermissions(guild, event.user.id))?.includes("manageServer")`: buttons have no `requires`, and anyone can send a button's id, so that check stays. It needs `roles: true` in the manifest (servers are then asked for Manage Roles) |
| DM the winners | `GIVEAWAYS_DM = true` in `config.ts` (adds `messages: true`, so servers are asked for Manage Messages) |
| Give winners a role | `onWin` in `prizes.ts`: queue `addRole` in the `moderation` lane, plus a `winnerRole` setting in `settings.ts` and `roles: true` in the manifest (servers are then asked for Manage Roles). The bot's role must be above it |
| Coins as the prize, or entries that cost coins | `onWin` in `prizes.ts` (`economy:reward`); an entry cost in `enter.ts` before the insert (`economy:charge`, entering only on `ok`) |
| A prize ticket for every winner, without pressing | `prizes.ts`: emit `tickets:open` from `onWin` with `answer: false` (from a timer there's no click to answer) |
| A level to enter | `LEVEL_RULE = true` in `config.ts` (needs leveling in the bot) |
| Different extra entries per role | `ticketsFor` in `rules.ts`, with a map of role to extra in `config.ts` |
| Ping a role when one starts | Not possible on camel (bots ping people only). The host mentions the role; say so |
| Extend a giveaway or fix its prize | A new `edit giveaway [duration] [prize]` command in `start.ts`, reusing its parsing; setting the `end` timer again moves it |
| A prize picture | `start.ts`: an `attachment` option, fetched (`ctx.fetch`, 1 MB at most) and attached to the post; edits leave out `files` to keep it |
| First to click wins ("drops") | A `drop` command and `kind = 'drop'` in `store.ts`; in `enter.ts` a Join wins at once while places are left |
| Must have sent N messages | A `message` handler counting messages per member (one upsert per message: the cost leveling pays) and a rule in `rules.ts`; or use a level rule |
| The same person can't win twice in a row / staff can't win | `eligible` in `rules.ts` (check recent `giveaways_winners`, or staff roles) |

## 10. Edge cases and abuse

- **The bot can't post** in the chosen channel (not added, no Send Messages or View Channel, deleted): `start` replies
  with `core.post`'s problem text and makes nothing. The row and its timer are written only after the post succeeds.
  A refused announcement keeps the winners (they're drawn and in `list` and Results), and the problem shows in
  /settings ("winners") so staff can announce by hand.
- **The post was deleted, or its channel**: found at the next edit (a refresh or the end) by "Unknown Message" or
  "Unknown Channel". Before round 1 commits, the giveaway is cancelled with no announcement, its timers and saved
  outcomes dropped, and the log says so. Deleting a post is how many people cancel one, and announcing winners of a
  post staff deleted would be worse than cancelling one deleted by mistake.
- **Winners who left**: skipped at the draw by `fetchMember`, no members intent needed. Entrants who left stay in the
  count until then.
- **Rules that change mid-giveaway**: settings are read live; tickets are counted when someone joins and kept. A
  required role deleted mid-giveaway makes every pick skip. After 200 skips in a row (or 2,000 in one round) the draw
  stops, and the post, the announcement and the log say it stopped, never that nobody could win, as people were never
  drawn. The log adds `Check that <@&role> still exists.`, and `reroll` draws on from the people never drawn.
- **Alts and spam**: one entry per account (the primary key); new accounts blocked by default; server-time rule for
  join-to-win raids; blocked roles; a staff warning on new-account winners; Join is idempotent, so mashing it costs a
  reply and nothing else, and post edits stay batched. IP or device checks aren't possible for any bot here: say so if
  asked.
- **Hand-picking and reroll abuse**: there's no "pick this winner"; a reroll replaces one winner with a random draw,
  shown publicly with who did it, and kept in Results and the log.
- **A rush in a big server**: the Join path above; edits at most every 10 seconds; one announcement per end.
  Interaction replies use each click's own webhook, not the channel's send limit. Past camel's 200 Discord actions in
  10 s (about 100 Joins in 10 s with a role rule, since each reads the member), some presses fail with Discord's
  "This interaction failed". The event's writes are undone, so nothing is half-saved, and the member presses again.
- **Many giveaways and servers**: numbers per server; 25 running a server; timers are rows, any number of them, on one
  alarm; DMs share the bot-wide `dm` lane.
- **Downtime and pauses**: late ends with the note; entries after the end time never count; every round retries
  itself and resumes where it stopped (section 8).
- **The bot's own failures**: a round that fails 5 times stops and shows `Giveaway #{n} couldn't finish…` in /settings;
  `giveaway end {n}` tries again.
- **DMs closed** (DMs on): logged, and the announcement already pinged them.
- **Role order**: v1 gives no roles. `onWin` role rewards need the bot's role above them (README).
- **Members intent missing**: nothing depends on it.
- **Staff roles unset**: only the owner can run giveaways; everyone else's refusal says how to add staff roles.
- **Wrong calls by the bot and how staff fix them**: a wrong winner (an alt, a friend of the host) → `reroll member`;
  ended by mistake → `reroll`, or a new giveaway; a typo in the time → `Cancel it` on the start reply, and start again;
  a winner skipped over a temporary role change → hand the prize out by hand (by design, the bot can't add a chosen
  winner).
- **Durations**: a bare number is refused (is "3" minutes or days?); dates are read in the server's time zone and
  echoed as a Discord timestamp in the staff member's own zone, so a mistake shows before anyone enters.

## 11. Platform gaps

| Gap | Workaround |
|---|---|
| Camel bots can ping users, not roles | The host mentions the ping role themselves; the first `start` reply says so. |
| (Was) `fetchMember` needed `roles: true`, so servers were asked for Manage Roles just to read members | Lifted by the platform (38c766a0): giveaways asks for no `roles`. |
| `requires` can't say "the server's staff roles" | No `requires` on staff commands; `core.isStaff` in code. Members see the commands in Discord's list and get a polite refusal. |
| No `crypto` in bot code (bare V8): no secure random bytes, no SHA-256 | `Math.random`, seeded by V8 in each event's process, for the draw key. A public draw lock (section 14) needs a small SHA-256 in `draw.ts`. |
| A timer handler that throws is never run again, and its writes (a retry it set) are undone | Every round sets its retry first and catches a step's throw, so the retry is saved (section 8). |
| A failed event's Discord sends aren't undone | Short runs; the seeded draw makes a repeated announcement name the same winners. |
| Camel allows 200 Discord actions per 10 s per bot | The batched edit; no `fetchMember` on a Join unless a rule needs it. |
| Deleted posts aren't heard without `edits: true` (an event for every edit and delete in the bot's channels) | Found at the next edit; the giveaway is cancelled then. |
| No scheduled events API (issue #542) | None in v1; a big giveaway's link can go in an event staff make by hand. |
| No message context-menu commands | Reroll by number (`list` shows them), not by right-click. |
| No autocomplete for the giveaway option | Numbers on every post and in `list`, newest by default. |
| Members intent may be off on the shared app | Leavers are found at the draw with `fetchMember`. |

Settled by core v2 (no workaround needed): `timers.set` throws on a delay over a year, and `{ sooner }` is exposed.

## 12. Out of scope

- **Invite rewards** (entries or bonus entries for inviting people): Discord's platform manipulation policy names
  "invite rewards" as inflating server membership. Never built, even when asked: offer role-based extra entries.
- **Joining another server to enter**: Discord treats join-for-join as manipulation too.
- **Paid entries** (buying tickets with money): a lottery in many countries. Coin-priced entries in a server economy are
  a seam (section 8), with no real money.
- **Delivering prizes** (codes, keys, game accounts) from the bot: the host hands prizes out, in a prize ticket when the
  bot has tickets. Sending other services' accounts or credentials risks those services' terms.
- **Reaction entries**: buttons need no reactions flag, can't be removed by others, and give a private answer.
- **Message-count rules** in v1: they need a message handler on every message (section 9 has the change).
- **Spin-the-wheel animations and generated banners**: show, not function.
- **One giveaway across several servers**: each server's giveaways are its own.

## 13. Acceptance scenarios

People are the rig's Ada (the owner), Bo and Cy; server A, channel `general` unless said. `start` means
`/… giveaway start`, run by Ada. A few scenarios need small new `TemplateRig` hooks, as `refuse` is one: `fetchMember`
answering null for someone (they left), edits of a message refused with a given error, a short `timeLeft`, and core
v2's `emit` and `module()` (with tickets composed).

1. **Start sets one timer, at the end, as a date.** Given no setup, when Ada runs `start prize:"Nitro" duration:"3d"
   winners:2`, then one send to `general` is a layout with `Nitro`, `**2** winners`, `Ends <t:`, `No one has entered
   yet.` and a button `giveaways:join:1`; Ada's private reply says `Posted giveaway #1 in <#general>`;
   `giveaways_giveaways` has number 1, status `running`, `ends_at` within 5 s of now + 3 days; `core_timers` has
   exactly one row, `(giveaways, A, end, 1)`, with `due` equal to `ends_at`; the `core:timer` alarm is within 5 s of
   `ends_at`.
2. **Bad times are refused.** `duration:"3"` → `Add a unit to the time, like 30m, 2h or 3d.`; `"banana"` → `I can't
   read "banana" as a time.`…; `"30s"` → `A giveaway runs 1 minute at least.`; `"90d"` → `…60 days at most.`;
   `"2020-01-01 10:00"` → `That time has passed.`; `winners:0` and `winners:21` → `Winners must be a whole number from 1
   to 20.` Each time nothing is sent and no row or timer exists.
3. **A date works.** `duration:"<a date 2 days ahead> 18:00"` → `ends_at` is that time in UTC (no zone set), and in
   New York time once the server's zone is New York.
4. **Only staff run giveaways.** Bo runs `start` → `Only staff can run giveaways…`, nothing sent. With Bo's role in
   General's staff roles, Bo's `start` posts. Ada (the owner) needs no staff role.
5. **Join.** Given giveaway 1, when Bo clicks `giveaways:join:1` on the post, then Bo's private reply is `You're in!
   Good luck.` with a `Leave` button; `giveaways_entries` has Bo with 1 ticket; `entries` is 1; the post is edited in
   the same event to `**1** entered.`; no `refresh` timer exists; Bo's Join made no `fetchMember` call.
6. **Join twice.** Bo clicks Join again → `You're already in. Good luck!`, still one row, `entries` 1, no edit.
7. **Leave.** Bo clicks `giveaways:leave:1` → that reply becomes `You left the giveaway for **Nitro**.` with `Join
   again`; Bo's row is gone; `entries` 0.
8. **A rush is batched.** Given Bo joined (edit at once), when Cy joins 2 s later, then no edit happens and one
   `refresh` timer is due at `shown_at + 10 s`; when the alarm fires, the post is edited once to `**2** entered.`.
   Ten more Joins inside the window make no edit and leave that one timer's due unchanged.
9. **A refresh after the end does nothing.** Given a `refresh` timer due after `ends_at`, when the end runs and then
   the refresh fires, then the post still shows `🏆 Won by` and no Join button.
10. **Role rule.** Given `start … role:roleA`, Bo without roleA clicks Join → `You need the <@&roleA> role to enter.`,
    no row. After the rig gives Bo roleA, Join works.
11. **Account age.** Given the default 7 days, a person whose id is a snowflake made 2 days ago clicks Join → `Your
    Discord account is too new to enter. You can enter <t:…:R>.` (5 days from then); with `accountAge` 0 they're in.
12. **Blocked role.** Given `blockedRoles` [roleC] and Cy with roleC → `You can't enter giveaways in this server.`
13. **Level rule.** With leveling composed, `LEVEL_RULE` true and Bo at level 2, `start … level:5` → Bo's Join says
    `You need level 5 to enter. You're level 2.` With `LEVEL_RULE` true and no leveling, `start … level:5` is refused
    with `This bot has no levels…`. With `LEVEL_RULE` false, `start` has no `level` option.
14. **Extra entries.** Given `bonusRoles` [roleB], `bonusEntries` 2 and Cy with roleB, Cy's Join → 3 tickets, the
    reply's second line `You have 3 entries, thanks to your roles.`, and the post (at its next edit) `**1** entered,
    with 3 entries.` and `• <@&roleB> +2`.
15. **The end draws and announces.** Given giveaway 1 (2 winners) with Bo and Cy in, when its `end` timer fires, then
    `giveaways_winners` has Bo and Cy with status `won`, round 1; the post is edited to `🏆 Won by` with both mentions
    and a `giveaways:results:1` button, no Join; one new send mentions `<@Bo>` and `<@Cy>` and says `You won
    **Nitro**` and `Ada will be in touch about your prize.`; status `ended`, `round` 1, `step` `''`; no `end` or
    `refresh` timer is left; a `purge` timer is due 30 days on. Then Bo's Join → `This giveaway has ended.`
16. **An early end closes entries.** Given giveaway 1 due in 2 days with Bo in, when Ada runs `end giveaway:1`, then
    `ends_at` is now, the post says `Ended early by Ada`, Bo wins, and Cy's Join afterwards → `This giveaway has
    ended.` with no row written.
17. **Fewer entries than winners.** One entrant, 3 winners → one winner; the announcement says `Only 1 could win, so
    there is 1 winner instead of 3.`
18. **No entries.** The announcement is `Nobody entered the giveaway for **Nitro**, so there's no winner.` with no
    mention; the post says `Nobody entered, so nobody won.`
19. **A winner who left.** Given Bo and Cy entered and the rig's `fetchMember` returns null for Bo, with 1 winner: Cy
    wins whatever the draw order; if Bo was drawn, Bo is in `giveaways_winners` as `skipped` with reason `left the
    server`, and the log line `Skipped Bo, who had left the server.` is posted.
20. **Late end, on-time entries.** Given `ends_at` moved to 3 hours ago (and the timer's `due` with it) and a row for
    Cy with `entered_at` after `ends_at`, when the alarm fires, then Cy can't win, the post has `the draw was 3h late.
    Entries closed on time.`, the announcement has `Sorry for the wait.`, and `late_ms` is about 3 hours. With `ends_at`
    2 minutes ago, no late note.
21. **The end always finishes, once.**
    (a) Given the `end` timer row deleted by hand and the end time 2 minutes past, when Bo clicks Join, then the reply
        is `This giveaway has ended. The winners will be drawn in a moment.` and an `end` timer is due within 2 s;
        firing the alarm ends it.
    (b) Given a giveaway left at step `announce` (status `ended`, round 1, Bo and Cy `won`), when its `end` timer
        fires, then the announcement names Bo and Cy, once; no entry is read or drawn again; the post isn't edited.
    (c) In every round, the SQL sets the `end` timer 2 minutes on before its first query of `giveaways_entries`.
    (d) With the post's edits refused by a non-"Unknown" error, the end still announces and logs the failed edit.
    (e) With the announcement's `core.post` answering `busy`, the step stays `announce` and the timer is due in 2
        minutes; firing it announces once.
    (f) With `timeLeft` short after the first of 3 winners is checked, the run returns with 1 outcome saved and the
        timer due in 2 s; firing it ends with the same 3 winners as a run that was never cut.
    (g) With `onWin` throwing, the round still commits, announces and logs, once.
    (h) With the post edit throwing every time, after the 5th run there's no `end` timer and /settings shows `Giveaway
        #1 couldn't finish.`; `end giveaway:1` tries again.
22. **Reroll.** Given ended giveaway 1 won by Bo, with Cy also in, `reroll giveaway:1 member:Bo` → Cy is `won` in round
    2, Bo `replaced`; a new send `🎉 Congratulations <@Cy>! You won **Nitro** in place of Bo.` with `Staff drew a new
    winner.`; the post shows `Won by <@Cy>`. Again → `Everyone who entered has been drawn already…`. On a running
    giveaway → `…hasn't ended yet…`. While a round is unfinished → `…is still being drawn…`. Member not a winner →
    `… didn't win giveaway #1.` Two winners, no member → `…has 2 winners. Pick which one to replace.`
23. **Cancel.** `cancel giveaway:1` → the confirm card; clicking `giveaways:cancel:1` → the post is edited to `This
    giveaway was cancelled. Nobody won.` with no buttons, no announcement, status `cancelled`, no `end` or `refresh`
    timer, no entries, and the card says `Giveaway #1 is cancelled.` The start reply's `Cancel it` shows the same card.
24. **A deleted post cancels.** Given the rig makes edits of the post fail with "Unknown Message", when the end fires,
    then status is `cancelled`, nothing is announced, no `onWin` ran, and the log says `Giveaway #1's post was deleted,
    so it was cancelled.`
25. **The channel refuses.** Given `rig.refuse` on `general`, `start` replies `I couldn't post the giveaway. …`; no row,
    no timer.
26. **Claim window.** Given `claimTime` 1h and winners Bo and Cy: the announcement has `Press **Claim** within 1 hour`
    and `giveaways:claim:1`; Bo's Claim → `You claimed **Nitro**. Ada will be in touch.`, status `claimed`, and a send
    in `general` pings `<@Ada>`; a third person's Claim → `Only this giveaway's winners can claim it.`; when the
    `claim` timer (`1:1`) fires, Cy is `expired`, a new winner from the rest is drawn (round 2) and announced with `Cy
    didn't claim it in time.`, and Bo is untouched. Three unclaimed rounds later the log says `Nobody claimed giveaway
    #1 after 3 draws.` and no `claim` timer is left.
27. **Prize tickets.** With tickets composed (a `prize` type) and no claim window, the announcement has `🎁 Get your
    prize`; Bo's press emits one `tickets:open` with type `prize`, `from` `giveaways`, `ref` `giveaway:1` and `answer`
    false; with the rig's tickets opening thread T, Bo's reply is `…Your prize ticket is <#T>…`; with it refusing, the
    reply carries the refusal and `Ada will be in touch.`, and Bo is still `claimed`. Without tickets and no claim
    window, the announcement has no button.
28. **Many at once, two servers.** Given 15 giveaways in server A and 15 in server B, numbered 1-15 in each, all due
    now, when the alarm fires (and again for the rest, as core and short runs set it), then all 30 end, each announcing
    once in its own server, and none has a late note.
29. **25 running is the most.** The 26th `start` in server A is refused; server B can still start.
30. **The builder-eval path** (scripts/builder-eval.ts, task `giveaway`, in a preview). `start prize:"a sticker"
    duration:"3d" winners:1`; the bot's only alarm is `core:timer`, about 3 days out (`kind: "at"`); the start's
    buttons include the post's `🎉 Join` (`giveaways:join:1`); alex (`200000000000000101`, an old account) joins, and
    no sooner alarm or timer exists; firing `core:timer` by name announces `<@200000000000000101>`. The preview's
    `fetchMember` works with no manifest flag.
31. **The draw** (`draw.ts` unit test): the same key, round, entries and skips give the same winners; resuming after
    k saved outcomes gives the same winners as one run; over 100,000 draws of 3 entries with tickets 1, 1 and 2, each
    is picked first about 25%, 25% and 50% (±1%); nobody wins twice in one draw.
32. **Results.** On an ended giveaway, Bo (entered, 1 ticket) gets `You were in.` and the winners; Cy (not entered)
    gets `You didn't enter this one.`; after scenario 22, a `🔁` line names the redraw.
33. **Composition and limits.** `giveaways` alone and with moderation, tickets, welcome, leveling and economy:
    bundles, typechecks, draft-lint clean (no `message` handler; no role changes). Its commands come to 500 characters
    or less. The manifest has no `roles` and no `messages`; the module has `staff: true` and `timezone: true`. With `GIVEAWAYS_DM = true`,
    `messages: true` appears and a win queues one `dm` job per winner.

## 14. Scope

**v1 must have**

- `start` with its options; per-server numbers; the giveaway channel setting; staff by `core.isStaff`.
- Join and Leave with the rules (role, account age, time in the server, blocked roles) and extra entries for chosen
  roles; the level rule behind `LEVEL_RULE`.
- The batched entry count.
- The end on time: the late note, the entries cutoff, rounds that retry, resume and give up loudly, and self-heal.
- The fair, seeded draw with rechecks and skips.
- The announcement with pings, the ended post, Results.
- `end`, `reroll`, `cancel` (with confirm and the start reply's Cancel it) and `list`.
- The claim window (off by default) with automatic redraws, and prize tickets when the bot has tickets.
- The staff log with the entries file and the new-account warning; the opt-in DM (`GIVEAWAYS_DM`).
- `prizes.ts` (`onWin`, empty), a README, the catalog entry and the scenarios above as tests.

**Files** (leveling's style, short files with one job each): `index.ts` (module, `COMMANDS`, routing, the staff
check), `settings.ts`, `config.ts` (constants, texts, flags), `store.ts` (tables, every query), `start.ts` (parsing,
validation, the post, the end timer), `enter.ts` (Join, Leave, the refresh rule), `rules.ts` (`checkRules`,
`ticketsFor`, `eligible`), `draw.ts` (the generator and picks, pure), `finish.ts` (`runRound`, end, cancel, reroll,
the late note, purge), `claim.ts` (Claim, the claim timer, the prize ticket), `prizes.ts` (`onWin`), `views.ts` (every
layout), `log.ts` (staff log lines).

**Catalog entry**: id `giveaways`, title `Giveaways`, kind `module`, needs none, order 56 (it has no message handler,
so its place only orders /help; seams.md keeps every order unique). Summary: "Timed giveaways with a Join button and a live entry count, a role rule,
an account-age gate, extra entries for chosen roles, a fair draw that skips winners who left, rerolls, end early,
cancel, a claim window that redraws, prize tickets with the tickets module, and a staff log."

**Later**

- **A public draw lock**: the post shows `Draw lock {first 12 hex of SHA-256(key)}` from the start, and Results shows
  the key and the entry list after the end, so any member can check the draw wasn't changed after it began. Then a
  public randomness beacon (fetched at the end) for a key nobody knows in advance, not even the bot's owner.
- A prize picture (an attachment option; `ctx.fetch` reads 1 MB at most and a command's file link lasts about a day,
  so many phone pictures would fail today).
- Different extra entries per role (the `bonus` command the first draft had).
- Drops (first to click wins), `edit` (extend, fix the prize), scheduled and repeating giveaways, a winner role,
  message-count rules, no repeat winners, several prizes in one giveaway (1st, 2nd, 3rd), pause and resume.
- A quiz to enter: a form on Join whose answer `ctx.decide` checks (a `noul` against the expected answer), for
  giveaways small enough that 0.3 s a Join is fine.
- A `ctx.decide` alt note on winners (state: account age, time in the server, default avatar, name), shown to staff,
  never acting by itself.
- An agent tool (`giveaways_running`) so ai-character and ai-helpdesk bots can answer "when does the giveaway end?".

## Review

Second author's pass, 2026-10-28. What changed, and why.

**The end, made airtight.** The first draft's "set the retry first" covered a step that throws, but not the rest.
- Ending early didn't close entries: Joins check the clock, and the clock still said "running" for days. An early end
  (and a timer fired by hand in a preview) now sets `ends_at` to that moment, which also replaces the preview-only
  `max(ends_at, now)` cutoff.
- Steps 4 and 5 (claim timer, purge timer, DMs, hook, log) had no marker, so a throw there lost the purge (entries kept
  forever) or the hook. Every draw is now a round with a saved `step`, and the database-only work commits in one step,
  so prizes paid in `onWin` land exactly once.
- A deleted post is detected before the round commits, so a cancel never follows coins already paid.
- Added events.md's short runs (stop under 10 s left), a 5-try cap that shows in /settings (a bug used to retry every
  2 minutes forever), `busy` announcements left for the retry, and a table of what each failure leaves. A failed
  event's Discord sends can still repeat; the seeded draw is what makes them name the same winners, which is now the
  stated reason for the key. The overclaim that staff can "prove" a draw is gone until the draw lock.
- "Two ends racing" is spelled out: reroll and claim redraws wait for an unfinished round, and claim timers act only
  on their own round's winners. A refresh after the end could have put the Join button back; it now checks.

**Platform fit.** The draw picks with one running-sum query a pick, not 5,000-row pages walked in JS. The refresh uses
core v2's `{ sooner }` instead of a `refresh_due` column. The real reason to batch edits is now stated: camel's 200
actions per 10 s per bot, with `fetchMember` counting. Dates are read in core v2's server time zone. The CSV stops at
10,000 rows (a query's limit). Each purge also repairs earlier lost ones.

**Lead's decisions applied.** Hosts are core staff roles: no `requires`, `core.isStaff`, `staff: true`, and the staff
commands' descriptions start "Staff:" (seams.md's pattern). `roles: true` is gone, since `fetchMember` needs no flag. Claim window off, entries kept 30 days, the 7-day gate on.

**Tier 3, smaller.** The `bonus` command and table became two settings (one extra amount for a set of roles). The
`level` option is behind `LEVEL_RULE`, since only 8 of the 80 bots have leveling. The prize picture moved to later
(1 MB fetch, day-long links). The per-server DM toggle is gone (the code flag is enough). The draw key left the staff
log.

**Tickets seam.** `onClaim` "calls the tickets module's open function" became tickets.md 5.9's bus: `tickets:open`
with `answer: false`, read through `core.module("tickets")`. Since 47 of the 80 bots also have tickets, a winner gets a
**Get your prize** button there even with no claim window. Claims now ping the host even without a staff log.

**For the founder.**
1. Staff commands without `requires` show in every member's command list (they get a refusal, and the description says
   "Staff:"). The other choice is `requires: ["manageServer"]`, which shuts out staff roles. I followed the lead's
   decision, which seams.md makes the pattern for every staff-role command.
2. Is a prize ticket on by default (when the bot has tickets) right? It's the most common pairing, and two of our
   users built it by hand.
3. One extra-entries number for all chosen roles, rather than an amount per role. Per role is a small code change.

**For the lead (other specs).** Settled in seams.md (2026-10-28): economy is reached through the bus
(`economy:reward`, `economy:charge`) like tickets; levels through `levelOf`; items through `collecting:give`.
events.md §8.6's nonce line is corrected there (a cut-off run comes back as a new alarm event, so its sends get new
nonces). Tickets supports a `prize` ticket from a timer with `answer: false`. Core v2 gives `emit` with answers,
`module()`, `{ sooner }` and the year check; the rig still needs a short `timeLeft` hook.

**Still weak.** The 200-actions cap makes a huge rush with a role rule fail some presses. That's honest, but not
graceful. A stuck round needs someone to run `giveaway end`; core v2's hourly `sweep` hook could restart it, a small
change for later. Members can't check a draw
themselves until the draw lock.
