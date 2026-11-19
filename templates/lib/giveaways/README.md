# Giveaways

Staff start a timed giveaway with one command. Members press **Join**. At the end time the bot draws winners fairly,
announces them with a ping, and keeps a public record of every draw (Results). A role rule, an account-age gate,
extra entries for chosen roles, rerolls, ending early, cancelling, a claim window that redraws, prize tickets (with
the tickets module) and a staff log come with it, and a role ping when `ROLE_PINGS` is turned on. The spec is
docs/templates/giveaways.md.

## How it works

- **No message handler**: chatting costs this module nothing.
- **Join** (`enter.ts`) is one read (the giveaway with their entry), the rules (`rules.ts`; the member is read only
  when a role rule, time in the server, blocked roles or extra-entry roles need it; account age is read from the user
  id), one insert, one counter update and a private reply. The post's entry count is edited at once while it's quiet,
  else by one `refresh` timer at most every 10 seconds. When Discord refuses to edit a post (the bot can't see its
  channel, say), the channel is marked in kv for 10 minutes (`giveaways:refused:<guild>:<channel>`, the time): the
  count, the refresh, a round's post step (a reroll's too) and a cancel edit no post there and ask Discord nothing,
  as if refused again. Join and Leave still work; only the post waits. The mark only runs out.
- **The end** (`finish.ts`, `runRound`): every draw is a round (1 is the end; a reroll or an unclaimed prize starts
  the next), run in saved steps: draw, post, commit, announce, log. Each run sets its retry first (the `end` timer, 2
  minutes on), stops early when the event is short of time or has picked 100 people (`PICKS_PER_RUN`: a run may make
  only 1,000 platform calls, and a pick costs about 4), and goes on 2 s later. It also stops when Discord says wait
  while it reads someone drawn or edits the post (30 s later, nothing decided for them; after 10 minutes of waiting,
  /settings says so, and it keeps trying), and after 5 failed runs stops and shows `Giveaway #n couldn't finish…` in
  /settings (`/end giveaway:n` tries again). The draw is seeded (`draw.ts`), so a run that has to be redone, or goes on
  after a stop, names the same winners in the same order. A draw of hundreds of picks (most entrants can't win) takes a
  few runs, and the `/end` or `/reroll` that began it answers "ending" or "drawing a new winner". Entries made after
  the end time never count; a late draw says so on the post.
- **The draw** is weighted by entries, nobody twice, and each person drawn is checked again (left the server, lost
  the role, now blocked, too new, below the level): skipped ones are kept, so they're never drawn again and Results
  counts them. After 200 skips in a row (`MAX_SKIPS`; a win starts the count again) it stops, as a deleted role would
  skip everyone, and so it does after 2,000 skips in all in one round (`MAX_ROUND_SKIPS`), which keeps a rule few meet
  from reading thousands of members. A stopped draw says so on the post, in the announcement, in the staff log and in
  a `/reroll` that stops again (never "nobody could win"), and `/reroll` with no member draws for the empty places from
  the people never drawn. Another Discord error reading someone keeps them, and the log says so. A reroll that finds
  nobody else who can win leaves the old winner.
- **Claims** (`claim.ts`): with a claim window, winners press Claim in time or a new winner is drawn, 3 times at
  most. With tickets in the bot, the button opens a prize ticket through `tickets:open` (type `prize`).
- **Ping a role** (setting, off until `ROLE_PINGS = true` in `config.ts`): the start's post pings that role, as its
  first line. The bot can only ping roles the server lets anyone mention (manifest `mentionRoles`), and the Giveaways
  page of /settings says so when it can't tell or the role isn't mentionable. Since `mentionRoles` holds for the whole
  bot, every other message names roles in words (the staff log says "the giveaway's role"), and the post's first send
  leaves the rules' role mentions out: an edit, which never pings, adds them. While it is off (as shipped) the
  setting is hidden, nothing pings, and the server's first giveaway tells its host to mention the role themselves.
- **Copy that names a command** uses `core.command(...)`, so it reads `/end` in a bot of giveaways alone and
  `/giveaway end` once the bot has more.
- **Tidying**: each giveaway's entries go 30 days after its end (its `purge` timer, which ends rerolls). The daily
  sweep (`sweep` in index.ts) catches entries a lost purge left, and deletes giveaways and draws a year old, keeping
  each server's newest so numbers never start over.

## Commands (group `giveaway`, all private)

`start prize duration [winners] [channel] [role] [about]`, `end [giveaway]`, `reroll [giveaway] [member]`,
`cancel [giveaway]` (staff: the owner and General's staff roles, checked in code with `core.isStaff`; their
descriptions start "Staff:"), and `list` (anyone). With `LEVEL_RULE`, `start` has `level`.

## Settings (/settings, Giveaways page)

Giveaway channel, Ping a role (only with `ROLE_PINGS` on), Staff log, Account age to enter (7 days), Time in the
server to enter (0), Roles that can't enter, Roles with extra entries and how many (1), Time to claim a prize (0: no
claiming), Winner message (`{winners}`, `{prize}`, `{host}`).

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `config.ts`)

`page.tsx` is a bot's `ui/giveaways.tsx`. Everyone in a server opens it (`access="member"`, `refresh="off"`,
`order={22}`), including servers that added the bot through its public link. From the top: four tiles (Running now,
Giveaways you're in, Prizes to claim, Prizes won), a notice with Claim prize (or Get your prize) and the time left to
claim while a win waits, and six tabs. Members get the first three; Start, Manage and Settings, and the giveaway window, need Manage Server, and every
fixed word in them is bound to Manage Server's data, so a member's page has no trace of them.

- **Running**: a card for each running giveaway (`List columns={2}`): prize, about (Discord markdown), Ends, Winners,
  Entered, Hosted by, Only for (a role pill) and Level, "You're in" with an estimate of their chance ("about 1 in
  12"), or why they can't enter (`cant_line`: the account age, then the rules a Join checks with their member, through
  the same `ruleRefusal`: a role that can't enter, the giveaway's role missing, too new in the server, too low a
  level), Go to the post, Join giveaway (only when a Join would pass those) or Leave giveaway. Then the fold How entering
  works: the draw, and the server's rules (account age, time in the server, roles that can't enter, extra entries,
  time to claim).
- **Yours** (a red count of prizes to claim): their running entries and their wins, prizes to claim first, 10 a page,
  with Claim by (the exact date and time, as the giveaway window shows it) and Claim prize, or Leave giveaway. The
  notice at the top gives the time left, rounded down and said as "over 28 hours", so it never contradicts the date. A Leave on a card whose giveaway ended meanwhile (the page doesn't refresh) says
  it ended to someone who is in it, and "You're not in that giveaway." to anyone else.
- **Results**: settled giveaways, newest first, 10 a page, searched by prize (or number, which members never see). A
  row is three lines at most: the prize, who won ("you" for the person viewing, named first: "Won by you and Cy."), and
  one small line (when it ended, how many entered, and "You were in." when they were in and didn't win). A row opens Results, a window drawn from the row alone (no fetch): their own result first, the
  facts (Won by, Entered, Hosted by, Drawn), then claims, redraws, skips, late draws, early ends and "You didn't enter
  this one.", as the Results card says them.
- **Start**: the start form (prize, about, Runs for, winners, Post in, Only this role can enter) beside a live preview
  of the post, drawn by `runningPost`, the code that posts it.
- **Manage**: three tiles (Entered so far, Ended this week, Winners yet to claim) and every giveaway in a table
  (search, a Show filter; the columns Giveaway, Status, Ends or ended, Entered and Channel, so a phone shows Status
  beside the pinned first column): those with a winner waiting to claim first (Waiting to claim, the soonest deadline
  first), then the running ones by end time, then the rest, newest first. A row opens the giveaway window: its facts,
  End giveaway now (Finish the draw for a stuck one), Reroll a winner (a pick of the current winners who have no Reroll
  on their own row: those who claimed, or any winner when there's no time to claim; so each winner has one), Draw for the
  empty places, Cancel giveaway (its confirm says "Call it off", as the page's own Cancel sits beside it), Who was
  drawn (with why each was skipped, a warning for new accounts, and for a winner who hasn't claimed yet Waiting to
  claim, Claim by and Reroll, whose confirm says how long they still have to claim) and the entries (gone 30 days after the end, which `cleared_line` says).
- **Settings**: the module's settings, as /settings has them, beside a live preview of the winners' announcement
  (Winner message and Time to claim a prize as the form holds them). Bot-wide switches (`GIVEAWAYS_DM`, `ROLE_PINGS`)
  are not on it: `owner_line` says what is off, and that the bot's owner can ask camel-builder to turn it on.

Who sees what. A member sees a giveaway in Running and Results only in a channel Discord says they can view: the list
takes the distinct channels of the giveaways it would show (2 at most, `VIEW_CHANNELS`, by their newest giveaway: the
latest started, or the latest ended; giveaways in further channels are left out, and one staff just started or drew
always shows), asks Discord once per channel per call (`memberPermissions(guild, them, channel)`, which a page call
may read for its own caller with no `roles` flag), and keeps its SQL to those channels, so paging and totals stay
right. Each ask takes one of the bot's Discord actions, which all its servers share, so it stays this small. A read
that fails, a server that hasn't allowed the bot to read roles, or someone not in the server: not shown. Whether they
manage the server is camel's answer (`who.can("manageServer")`: no Discord read for a manager or a member, one read
of their server permissions for the bot's owner or an editor), never a channel's answer, which an overwrite could
raise: a manager sees every channel's giveaways, as Manage does, with no channel asks.
Yours needs no Discord read: they pressed Join, so they saw it. Members never see other entrants' names, who was
skipped, the draw key or cancelled giveaways; Results shows winners, claims, redraws and a skipped count, as the
Discord Results card does. Names are the stored ones, cleaned, never `format="user"`.

Discord reads, per call: Running and Results up to 2 each (one per channel; a manager's none; the bot's owner or an
editor one more, for who.can), and Running one more, their member (`core.member`), only when a card they could join
has a rule that needs their roles or join date (a failed read leaves Join on: the press checks again), so at most 3
for a member; Yours none, the admin reads none. A member's Join costs one read in all when it is refused on a free check (gone, cancelled, ended, being
drawn, already in, account too new: the gate's own member read, which core shares), and two when it gets further (that
read, then their view of the giveaway's channel; the rules use the member core already read). Leave and Claim make
only the gate's read. Start makes one more (the presser's permissions in the picked channel), and a settings save one
for each channel or role setting it changes (`core.checkSettingIn`).

Camel's app (`docs/operations/camel-app-rules.md`). With `GIVEAWAYS_DM` on, a winner's DM goes only to someone who
used the bot in the last 7 days. A press in Discord counts (Join on the post, Claim); a Join on this page doesn't, and
neither does a Join more than 7 days before the draw. The DM is queued after the draw (`dmJob` in `claim.ts`), so End
and Reroll can't know which DMs went. A refused DM is not tried again, changes nothing else, and the staff log names
the winner. The announcement in the channel, with the winners mentioned and the Claim button, is what tells them (a
Winner message without `{winners}` mentions nobody: the ended post names them, but an edit doesn't ping). The giveaway
window's Who was drawn says so in one line (`dm_line`). Giveaways sends no other DM, kick or ban.

Data (read-only, `guild_id = ?` first; a field that doesn't apply is left out, never null):

- `giveaways_board` (`needs: []`): `view` (home, mine, ended), `page` (5,000 at most), `limit` (25 at most), `q` (ended). Home (no
  view): `running_count mine to_claim wins`, `claim_giveaway claim_label claim_line` (the prize soonest to run out),
  `running` (cards: `id number prize about? ends_at? winners entries entered_line host channel_id message_id role_id?
  level? in can_join can_leave chance_line? closed_line? cant_line?`), and the rules `account_line? member_line?
  blocked_line? blocked_roles bonus_line? bonus_roles claim_rule_line?` (role lists as `{ id }` rows). Mine: `rows`
  (`id number prize tag tone state_line ends_at? claim_by? drawn_at? channel_id message_id can_leave can_claim
  claim_label?`) and `total`. Ended: `rows` (`id number prize ended_at drawn_at channel_id message_id host entered_fact
  won_line winner_names? nobody_line? entered_line? your_line? you_won_line? you_in_line? out_line? claimed_line?
  redraw_line? skipped_line? late_line? ended_line?`) and `total`.
- `giveaways_admin` (`needs: ["manageServer"]`): `view` (summary, list, one, drawn, entries), `giveaway`, `show`
  (all, running, ended, cancelled), `page`, `limit` (50 at most), `q`. Summary (no view): `running entries ended_week
  waiting who_line owner_line? settings` (`channel? log_channel? account_age member_age blocked_roles bonus_roles
  bonus_entries claim_time message`). List: `rows` (`id number title prize channel_id message_id tag tone at entries`)
  and `total`. One: the facts (`number prize tag tone channel_id message_id host starts_at ends_at? ended_at? about?
  role_id? level? winners entered_line`), the lines (`ended_line won_line redraws_line draw_line cleared_line
  dm_line`, each when it applies), `can_end_now can_finish can_reroll can_draw_empty can_cancel has_entries
  has_drawn`, the windows' titles and lines, and `reroll_choices` (`{ label, value }`, the current winners not waiting
  to claim) with
  `reroll_default` when there is one. Drawn: `rows` (`id user_id number name tag tone drawn_at claim_by? can_reroll
  reroll_title? reroll_line? reason_line? warn_line?`; `claim_by` for a winner waiting to claim, `can_reroll` while
  someone new can be drawn, `reroll_line` the time they still have).
  Entries: `rows` (`id user_id name tickets entered_at`) and `total`, searched by name or user ID.
- `giveaways_preview` (`needs: ["manageServer"]`): Start's fields as the form holds them (`prize about winners
  giveaways_runs_for giveaways_post_channel giveaways_only_role level`). `layout`: the post as `runningPost` draws it
  for a giveaway not saved yet (a blank prize shows "Your prize"; numbers not whole yet show their nearest). With
  `kind: "win"`, Settings' fields as the form holds them (and `was`): the winners' announcement as `announcement`
  draws it, for the newest giveaway that ended (else the newest not cancelled), won by the person viewing, with the form's Winner message
  and Time to claim a prize (an empty Winner message is the default).

Methods (each runs the same plain function as the button or command, which reads the giveaway again at the press; a
refusal is `who.refuse` with `PAGE` words; done answers `{ done }`):

- `giveaways_entry` (`needs: []`): `action` (join, leave, claim), `giveaway`. Only for the person pressing. Join is the
  Join button (`joinGiveaway`): the free checks, the account age, then their view of the channel, then the rules
  (`checkJoin`), then the entry, whose key makes a second impossible; the post's count is batched as the button's.
  A page Join doesn't heal a stuck giveaway (the button does). Leave is the Leave button (`leaveGiveaway`), Claim the
  Claim and Get your prize button (`claimPrize`: their own win, once, in time; then the prize ticket and the host's
  notice).
- `giveaways_run` (`needs: ["manageServer"]`, asked of Discord on every press, the owner too): `action` (start, end,
  reroll, cancel), `giveaway`, `member` (reroll), and Start's fields. `start` is `/start` (`startProblem`,
  `startGiveaway`; Runs for from 1 minute to 60 days; Post in, else the Giveaway channel, where the presser must view
  and send); `end` is `/end` (`endGiveaway`, which also finishes a stuck draw; when the draw finds the post deleted it
  cancels the giveaway, and End answers that in done words, so the cancel stays); `reroll` is `/reroll`
  (`rerollGiveaway`: Reroll a winner sends `member`, a current winner; Reroll on a waiting winner's row sends
  `member` and `waiting: true`, refused when that winner claimed since the window loaded or their time to claim ran
  out (Reroll a winner and `/reroll` can still replace a claimed winner, on purpose); Draw for the empty places sends
  `empty: true`
  instead, `drawEmptyPlaces`, which is refused when no place is empty any more and never replaces a winner);
  `cancel` is the confirm card's Cancel giveaway (`cancelNow`, which keeps who cancelled in `ended_by`).
- `giveaways_settings` (`needs: ["manageServer"]`): the fields `giveaways_channel giveaways_log_channel
  giveaways_ping_role giveaways_account_age giveaways_member_age giveaways_blocked_roles giveaways_bonus_roles
  bonus_entries giveaways_claim_time message`, all optional, and `was`: the settings the form loaded (summary's
  `settings`), which it must send. Only a field that differs from `was` is saved, so a tab opened before a change in
  /settings or another tab never puts the old value back. A `was` that isn't an object, or names a setting the form
  hasn't, is refused. What /settings does, for those fields: `core.checkSetting` for each, and for a channel or role
  that differs from what is saved now `core.checkSettingIn` (it must be this server's, of the setting's kinds, never
  @everyone: one read of the server's channels or roles each; a bot without `roles` or `moderation` reads each new
  role alone with `getRole`, and only `listRoles` refuses a managed role), then `core.setSetting` for each that
  differs. Every channel and role field is a picker Field, which the page checks too, but only where this bot's page
  offers the method: a bot can have the method without the page (an update never adds one), so the method checks every
  call itself. Keep each channel Field's `channelTypes` the setting's own kinds or fewer. A channel picker left empty
  clears it (the form always holds both); an empty Winner message is the default. Giveaways has no `settingsChanged`.
  Ping a role is refused while `ROLE_PINGS` is off.

Picker, duration and multiple Fields carry the module's id (`giveaways_post_channel`), as one bot's pages hold one type
per Field name. To turn on a switch, change the page with it:
- `ROLE_PINGS`: add `<Field name="giveaways_ping_role" label="Ping a role" type="role" default={bot.data("giveaways_admin").settings.ping_role} />`
  to the Settings form in the same change, or each save clears Ping a role.
- `LEVEL_RULE`: add `<Field name="level" label="Level to enter" type="number" min={1} max={1000} />` to the Start form.

Safe to change: the page's layout and fixed words (keep each true for every case it shows on), the tabs' order,
page sizes (`pageOf`'s `most`), `RUNNING_ROWS` in `dashboard.ts`, and the words in `PAGE`. `VIEW_CHANNELS` only
lower: each channel is a Discord action every member's reload costs the bot.

Not safe to change, as bots keep old copies of the page: a released handler's name, args and fields (add-only;
`released-ui.json` and `tests/templates-pages-copy.test.ts` guard it); `needs`; the per-viewer channel check on every
member list; `guild_id = ?` on every read; Join's order (free checks before any Discord read); data stays read-only.

## Tables (`store.ts`)

`giveaways_giveaways` (one row a giveaway: its post, rules, counters, the draw key, the round and its step),
`giveaways_entries` (who entered, with how many entries, deleted 30 days after the end) and `giveaways_winners`
(everyone drawn, with what happened to them). Add a column with a new migration at the end of `MIGRATIONS`.

## Where to change what

| To change | Edit |
|---|---|
| The words: the post, the replies, the announcement, the log | `TEXT` and `LOG` in `config.ts` (servers change the Winner message in /settings) |
| The look of the post, the announcement, Results, the list | `views.ts` |
| The Join button's label and emoji | `BUTTONS` in `config.ts` |
| Only Manage Server can run giveaways | `index.ts`, in three places. In `COMMANDS`, add `requires: ["manageServer"]` to all four staff commands (`start`, `end`, `reroll` and `cancel`); their descriptions can lose "Staff:" (Discord hides them from members). Drop the `core.isStaff` line in `command`, which guards all four at once. Then change the other `core.isStaff` check, in `interaction` for the Cancel it and Cancel giveaway buttons, to `(await ctx.discord.memberPermissions(guild, event.user.id))?.includes("manageServer")`: buttons have no `requires`, and anyone can send a button's id, so that check stays. It needs `roles: true` in the manifest (servers are then asked for Manage Roles) |
| DM the winners | `GIVEAWAYS_DM = true` in `config.ts` (adds `messages: true`, so servers are asked for Manage Messages). On Camel's app a DM goes only to someone who used the bot in the last 7 days, so some winners get none: the announcement in the channel is what tells them ("Dashboard") |
| Give winners a role, coins or an item | `onWin` in `prizes.ts` (it says how). A role needs `roles: true` in the manifest and the bot's role above it |
| Entries that cost coins | `joinClick` in `enter.ts`, before `addEntry`: emit `economy:charge` and enter only on `ok` |
| A prize ticket for every winner, without pressing | `onWin` in `prizes.ts`: emit `tickets:open` as `claim.ts` does, with `answer: false` |
| A level to enter | `LEVEL_RULE = true` in `config.ts` (needs leveling in the bot) |
| Different extra entries per role | A map of role to extra in `config.ts`, read in `ticketsFor` in `rules.ts`. Also add the map's roles to `needsMember` there (or a Join won't read the member when only they give extras), and show them in the post's Extra entries line (`runningPost` in `views.ts`) |
| Who may win (no repeat winners, no staff) | `eligible` in `rules.ts`: it has `ctx` (query `giveaways_winners` for recent wins) and `core` (`core.isStaff(guild, user, member.roles)`). Return `{ status: "skipped", reason: "<yours>" }`; the staff log gives an unknown reason a plain line (`skipLine` in `log.ts`) |
| Ping a role when one starts | `ROLE_PINGS = true` in `config.ts` (adds `mentionRoles` and the Ping a role setting), then pick the role in /settings. The role must let anyone mention it |
| Extend a giveaway or fix its prize | A new `edit` command reusing `readEnd` in `start.ts`; setting the `end` timer again moves it |
| Limits (winners, how long, how many at once, the refresh, redraws, tries, skips) | The constants at the top of `config.ts` |

## Typed times

`start`'s `duration` is read by core's typed-time parser (`parseWhen` in `lib/core/when.ts`, re-exported as
`readWhen` by `when.ts`) in the server's time zone: "30m", "2h", "3d", "1h 30m", "in 2 days", "tomorrow 6pm",
"fri 8pm", "2026-12-01 18:00". `readEnd` in `start.ts` turns what it answers into giveaways' words: a bare number asks
for a unit, a time that passed or one too far ahead gets its sentence, a month written as a number gets the parser's
own advice, a repeat ("every day") and anything else unreadable get "I can't read …". Change those there.

## For other modules

Giveaways emits `tickets:open` (a prize ticket, `from: "giveaways"`, `ref: "giveaway:<n>"`) and reads
`core.module("leveling")?.levelOf` (the level rule) and `core.module("tickets")` (whether to offer prize tickets).
It has no `api` and nothing listens to it.
