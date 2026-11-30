# Moderation

The server's rules in its own words. One list holds built-in checks (scam links, risky files, invites, links from
brand-new accounts, blocked words, mass mentions, flooding, repeats, and two off by default: links and all caps) and
AI rules in plain words (Be respectful, No hate speech, Keep it clean, Protect minors, No threats or doxxing, No spam
or scams, Check on people at risk). Each rule has its own response. By default the bot deletes what breaks a rule and
says why: a note in the channel (gone after 15 seconds) and a DM with an Appeal button. Strikes climb timeouts and fade
after 30 days; it never kicks or bans by itself unless the steps say so. Staff get one card per case in a private
#mod-alerts (made on the first card) with the message, why, how many times the person was flagged, and Undo, Right
call, History, Time out, Kick and Ban. It spots raids, and appeals can become tickets. The server log is the Logs
module's (`lib/logs/`): with it in the bot, moderation tells it deleted and edited messages.

## How a message goes (`automod.ts`)

1. The server's rows (one query, `server.ts`), and the member's recent messages (one query: flood, repeats, and
   whether this text was judged clean here today).
2. The built-in checks (`checks.ts`, no query). The first rule that catches it decides.
3. Raid signs, for a message with a link, an invite or a mention, or from a new account (`raid.ts`).
4. The AI (`ai.ts`): a first pass on the text alone, then a second look with the 4 messages before it (and what it
   replies to) for any rule near its line. Inline while the bot keeps up; behind (a message over 1.5 s old), the
   `ai:batch` timer judges up to 100 waiting messages at once and bundles the deletes per channel.
5. The message goes into the cache (one insert). A clean message costs these three queries after core's two.
6. On a hit: who is let be (the owner, staff roles, trusted and skipped roles, anyone with Discord's moderation
   permissions), then the response (`respond.ts`): delete, the case, strikes and their step, the note, the DM, the
   card (`cases.ts`), and `moderation:case` on the bus. A message deleted now returns `STOP`.

The first days follow `GENTLE` (founder decision 1, option C): AI rules give warnings, not strikes, for 3 days. A new
or reworded AI rule asks staff for 24 hours. Undo makes an AI rule a little less strict (`buttons.ts`, `learn`), never
past its bounds, never the safety rules, and staff see and remove what it learned in `/mod rules`.

## Commands (group `mod`)

`setup` and `rules` (Manage Server), `warn`, `timeout`, `history` (Timeout Members), `kick` (Kick Members), `ban`
(with how much to delete and how long: its end lifts that ban only, so one lifted early and given again stays),
`unban` (Ban Members), `purge` (Manage Messages). In a bot of moderation alone
they have no group (`/setup`, `/warn`). Copy that names one uses `slash(core, "setup")` (cases.ts).

## Where to change what

1. **Add a rule for every server** ("no politics"): add it to `AI_RULES` in `config.ts` (an id, name, meaning,
   response, and the question's instructions and criteria). Staff add their own in `/mod rules` (Add a rule).
   A default AI rule takes one of the 12 slots (`MAX_AI_RULES`, the most AI rules one check can ask, counting those
   turned on), so staff then have one fewer for their own.
2. **Blocked words**: `BLOCKED_WORDS` in `config.ts` for every server; per server, /settings (This server's blocked
   words, Words never blocked).
3. **"Ban at 3 strikes"**: the default of `steps` in `settings.ts` ("2 = 10m, 3 = 1h, 4 = 1d, 5 = 7d"); ban at 3 is
   `3 = ban` there. Per server: /settings, or the Strikes page in `/mod rules`.
4. **No note in the channel, or no DM**: the defaults of `notice` and `dm` in `settings.ts`. With the note off, a
   warning (the first time of a rule that forgives it) or a rule that only deletes (repeats, files) tells the member
   nothing: a DM is only sent with a strike or a timeout.
5. **Turn off the AI, or make it stricter**: `ai` in `settings.ts`; the lines in `SENSITIVITY` (`config.ts`); per
   rule, How sure the AI must be in `/mod rules`.
6. **Allow links from a site, or for a role**: `allowedSites` in `settings.ts`; per rule, Roles this rule skips.
7. **A server log**: add the Logs module (`lib/logs/`). Moderation tells it what it needs.
8. **Lock channels in a raid**: not built. The raid card tells staff to lock by hand (`lockByHand` in `copy.ts`). A bot
   that locks them would need Manage Channels and Manage Roles in the manifest, which this module doesn't ask for. A
   ban step in a raid goes in `raid.ts`.
9. **What the bot says, or in another language**: `copy.ts` has every text; the AI rules' words in `config.ts` work in
   any language.
10. **Appeals as tickets**: on when the Tickets module is in the bot (`APPEALS_AS_TICKETS` in `config.ts`). A
    `/report` command for members would be a new command in `commands.ts` that makes an Unsure case.
11. **Ping a role on urgent cards**: set `ROLE_PINGS = true` in `config.ts`. The bot then asks to mention roles, and
    /settings shows Ping a role (`pingRole`). Off, urgent cards ping the people on the list only. To ping on every
    card, `postCard` in `cases.ts` adds `pingLine` to removal cards too.
12. **The founder's decisions**: `GENTLE`, `MINORS_DELETE_AT_ONCE` and `PINGS_START_WITH_OWNER` at the top of
    `config.ts`, one line each.
13. **A staff action from somewhere else** (another command, a page): call its plain function, listed at the top of
    `staff.ts`. Each takes the server, the person acting and ids, checks that person itself (staff, their own Discord
    permission, the roles, camel's cap) and returns done or the refusal a card gives. Don't write to the tables
    around them.

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `copy.ts`)

`page.tsx` is a bot's `ui/moderation.tsx`. Server managers open it (`access="guildAdmin"`, and every handler needs
`manageServer`). From the top: four tiles (Needs a look, Bot removals today, Undone of those, People with strikes), four
tabs, and a foot line (`help_line`, which names the commands to change rules and settings in Discord).

Who sees what: everyone with Manage Server in the server can open it and read the flagged messages, appeals and
notes. So can the bot's owner and its editors, in servers the bot reached without a public link. Each action also
needs that action's own Discord permission in the server, checked on every press: Ban Members to ban or lift a ban,
Kick Members to kick, Timeout Members to warn, time out or lift a timeout someone set. A moderator Discord timed out
can do nothing here or on the cards until it ends (Discord leaves them only reading, whatever their roles), and is
told so.

Where an action reaches past that, by design: Warn needs Timeout Members alone, and when the strike reaches a kick or
ban step the bot kicks or bans (the server's own steps). Warn also takes someone who isn't in the server: the strike
is kept for when they come back. Remove it gives the rule's own response (its timeout, its strike and that strike's
step) with no Timeout, Kick or Ban Members from the presser, only the role order: it is the server's rule acting. A
timeout the bot set (a rule's response or a strike's step) is lifted by whoever may undo the bot's case, as on the
cards: staff review the bot's own actions. Bans are the exception: letting someone back in always needs Ban Members.
The raid's Ban asks no role order of each account (a raid's accounts are new and have no roles).

- **Needs a look**: the raid block (only while a raid runs), then the open flags of the last 30 days (as long as a
  message's words are kept; older ones are History's, and their case window offers no flag buttons), urgent first. A
  raid's removals are the raid block's, not listed there (History has them). A
  sexual content, Protect minors or self-harm message's words are a spoiler there and in its case window
  (`spoiler_text`, kit 3), as on its card. **People**: members with strikes, or anyone with
  a record. **Appeals**: waiting appeals whose case still stands (one undone since has nothing left to answer, and
  is refused), and one whose ticket closed unanswered. For a viewer with Timeout Members, each listed appeal of a
  staff timeout still on reads the bot's role and the server's roles once (whether the bot can lift it), so a page of
  25 rows makes at most 25 such reads. A kick's Accept line says they stay banned while a ban of theirs stands, as
  their answer does (one read for the page's kicks). **History**: every case, with filters. Staff's bans, kicks, unbans and timeouts
  in Discord itself are cases too, except an entry with a camel bot's own mark (camel's prefix, then ` [case N]` of
  that member's case) or this bot's id in brackets. A moderator who types that into a Discord reason hides that action
  from History. Only staff can, as it takes the permission itself, and Discord's audit log keeps the action.
- **Member** window (a click on a person): dates, strikes, their record, Add a note, and Allow appeals, Warn, Time out,
  Kick, Ban. **Case** window (a click on a case or appeal): the message, rule, why, appeal, and the answers. Each says
  in one line why a button is missing (`missing_line`).

Data (read-only, `guild_id = ?` first; a field that doesn't apply is left out, never null):

- `moderation_overview`: no args. `open removed undone people`, `help_line`, `raid` (`raid_id started_line done_line
  accounts ban_title ban_line can_ban can_not`, only while it runs; `ban_line` names up to five of the accounts;
  `can_not`: It's not a raid, which takes Timeout Members). The tiles,
  foot line and raid block.
- `moderation_cases`: `view` (open, appeals, all, member), `page` (1,000 at most), `limit`, `q`, `what`, `by`, `when`
  (all), `member` (member). `rows` and `total`. Needs a look is `open`, Appeals `appeals`, History `all`, a member's
  record `member`. Each row has `id case_id at`, and by view (`caseRow` in `dashboard.ts` is the whole list; each
  `can_*` is true only for staff and only when it applies; a field marked ? only when it does):
  - `open`: `user_id name avatar username tag tone`, the message (`text`, or `spoiler_text` for a safety rule's, or
    `gone_line`), `rule channel_id channel_name message_id? ai_line? times_line? note_line?`, `can_right can_undo
    can_remove can_fine can_onit can_joke can_delete`, and their lines `undo_line? undo_cases? remove_line?
    gives_strike? delete_line?`.
  - `appeals`: `user_id name avatar headline case_line appeal_at appeal what rule?`, `can_answer can_accept`,
    `accept_line? keep_line?`, `ticket_id? ticket_name?` while it waits in a ticket.
  - `all`: `user_id name avatar what headline by case_line tag? tone? gives_strike?`.
  - `member`: `what by case_line tag? tone? rule? reason? counts unstrike_line?`.

  A removal whose card holds others says so in its `note_line` and `undo_line`, as Undo undoes them all
  (`undo_cases`: how many its card holds, which Undo sends). A scam link's `undo_line` and `accept_line` also count
  the member's other messages its cleanup deleted, while their words are kept.
- `moderation_people`: `page`, `limit`, `q`, `who` (strikes, all). `rows` (`strikes next last_at cases`) and `total`.
  People tab.
- `moderation_person`: `member`. Dates, `strikes`, `next`, `warn_line`, `told_line`, `now_line`, `missing_line`, and
  `can_warn can_timeout can_kick can_ban` (also the roles and the bot's; no Warn or Ban for someone banned) and
  `can_allow`. Member window.
- `moderation_case`: `case`. The whole text (`text`, or `spoiler_text` for a safety rule's), `rule`, `channel_*`,
  `stands_line` (while an appeal waits, when it was appealed; a ban's, once they were unbanned since, says that),
  `why_line`, `reason`, `report_line`, the appeal and its answer (or `ticket_id ticket_name` while it
  waits in a ticket), `undo_line`, `accept_line`, `keep_line`, `missing_line`, and `can_right can_undo can_answer
  can_accept can_stop`; for a flag still open (within the 30 days), its row's `can_remove can_fine can_onit can_joke
  can_delete` with `remove_line gives_strike delete_line`. Case window. Keep it shows on
  `can_answer` and Accept on `can_accept` (an appeal's row has both): the same, but false on a ban's case (a ban, or a
  strike whose step banned) when the viewer lacks Ban Members or a newer ban or unban replaced that ban (Accept also on
  a strike whose step's ban had its own appeal kept, as that ban stays), or when it
  would lift a timeout and they lack Timeout Members or the bot's role isn't above the member's (it can't lift one
  any more than set one: the press says so). `can_undo` is false on the same
  terms, and while an appeal the page can answer waits (Accept is the undo there). Undo, Accept, Remove strike,
  Allow appeals, Stop appeals, Right call, It's fine, Remove it, Delete it, I'm on it and It was a joke never show on
  the viewer's own case.

Methods (all `needs` Manage Server; each plain function checks staff and the action's own permission again, fresh).
Taking something back (Undo, Accept, Remove strike, Allow appeals) and Stop appeals are also refused on the person's
own case and on a member at or above their highest role, as giving it is. Done answers `{ done }`, the words to show
after the press; a part that didn't go is named after "Done.":

- `moderation_answer`: `case`, `answer` (right, fine, remove, onit, joke, delete), `strike`. Staff; Remove it only on a
  member below the presser; none of them on the person's own message (a Check on them flag about them included). The card's
  Right call, It's fine, Remove it (with or without the strike), I'm on it, It was a joke, Delete it. Remove it's
  removal is the presser's right call as it is made, so nothing new waits in Needs a look.
- `moderation_undo`: `case`, `cases` (how many cases its window counted on the removal's card, `undo_cases`: it
  takes back at most those, oldest first, and says how many were removed since and stay; an old tab sends none and
  takes back all, as the card does). Staff; a ban's case (a ban, or a strike whose step banned them) needs Ban Members, a
  staff timeout Timeout Members (it is lifted only while it is still the case's, read first: when Discord doesn't
  answer that read, nothing is done). A ban stands while it is the member's newest ban or unban: Undo and Accept on
  one a newer case replaced (a timed ban that ran out too, as its end is a case) are refused before anything changes,
  so the member is never told their appeal was accepted while they stay banned. The refusal follows what replaced it:
  after an unban (its time's end, or anyone's) there is no ban to lift, and staff aren't told to unban (Accept on that
  ban's own appeal closes it instead: `moderation_appeal`). Accept on a strike whose step's ban had its own appeal kept
  is refused the same way. The module knows a ban by its case: the
  raid's bans, and bans this bot makes outside the module, write none, so for someone banned that way "no ban to lift"
  and "join again" can be untrue. A ban or unban made in Discord itself is known from its audit log entry (the bot
  asks for View Audit Log): without one, a timed ban's end can lift a newer ban given in Discord. The card's Undo: on
  a removal card, every removal on it still open.
- `moderation_unstrike`: `case`. Staff. The `/mod history` card's Remove a strike.
- `moderation_act`: `member`, `what` (warn, timeout, kick, ban, note), `reason`, `note`, `length`, `delete`. Staff,
  and the action's own: Timeout Members (warn, timeout), Kick Members, Ban Members; a note needs staff only; a bot gets
  no strike. `/mod warn`,
  `timeout`, `kick`, `ban`, the card's forms, the `/mod history` card's Add a note.
- `moderation_appeal`: `case`, `answer` (accept, keep, stop), `note`. Staff; accepting a ban's case needs Ban
  Members, a timeout's appeal Timeout Members. The card's Accept, Keep it, Stop their appeals. Every appeal's DM has
  Check my appeal, and its reply says the answer is read there. Someone still in the server is told by DM too when the
  bot can reach them, and the done words say which ("Couldn't DM them" otherwise): a page opened by staff DMs only
  members of its server, so a kicked or banned member, or one who left, reads it with Check my appeal. While a ban of theirs
  stands (another one, or one since), an accepted appeal's answer (its DM, or Check my appeal, read at the press) says
  what staff took back and that they stay banned: never "accepted", "Good news", "You're unbanned" or "join again".
  Only what was taken back: a kick can't be, and a timeout that wasn't lifted wasn't (it ended, changed since, or
  Discord lifted nothing: a banned member isn't in the server), so those say staff took it back on their record.
  Someone in the server isn't banned: a timed ban that ended before version 20 wrote no case, so that read checks the
  member once, only to clear it (a read that fails keeps it). Three rare gaps, none of which lets anyone do more: a
  member out of the server (kicked, or left) with such an old ended ban isn't found by that read, so is told "still
  banned"; Keep it on that ban's own appeal still answers, as its end wrote no unban; and a builder's test server,
  where everyone is a member, can say "Good news" after a test ban. Accept on a timed ban ends its timer, as Undo
  does. Keep it on a ban's appeal once they were unbanned (anyone's unban, or its time's end) is refused before
  anything changes: there's nothing to keep, so they're never told staff kept their decision. Accept closes that
  appeal: it lifts nothing, staff read that they were unbanned since, and Check my appeal tells them they're unbanned
  (it still takes Ban Members, as every ban's Accept does). So no appeal waits for good.
- `moderation_allow_appeals`: `member`. Staff. New, and it has no card: it clears what Stop their appeals set, and is
  recorded as a case (`allowappeals`, "Appeals allowed again by").
- `moderation_raid`: `raid`, `what` (end, not, ban), `accounts` (Ban's window's count: it bans at most that many, the
  first caught first, and says how many were caught since). Staff; ban needs Ban Members, not a raid Timeout Members.
  The raid card's End raid mode, It's not a raid, Ban.

Safe to change: the page's layout and its fixed words (keep each true for every case it shows on), which tabs show
and their order, page sizes (`most` in `pageOf` bounds each list so a result stays under 64,000 characters), and the
words in `PAGE`.

Not safe to change, as bots keep old copies of the page: a released handler's name, args and fields (add-only: new
names, optional args and fields are free; `released-ui.json` and `tests/templates-pages-copy.test.ts` guard it);
`needs` (only grows; it holds Manage Server alone, and Ban, Kick and Timeout Members are checked inside each method,
which no record guards); the checks inside each method (staff, the action's own permission, the role order, the case's
state read fresh); `guild_id = ?` on every read; `pageOf` as the one place page and limit are read; data stays
read-only (no write, no send). A refusal goes through `who.refuse` with page words (`PAGE`), never a card's text, which
can hold mentions and slash commands. A safety fix never touches a handler.

## camel's limits

camel stops a bot's deletes, bans and kicks for 30 minutes past 500 deleted messages or 20 kicks and bans in 10
minutes. `act.ts` is the only file that deletes others' messages, kicks or bans, and it counts them (`BREAKER` in
`config.ts`): past 300 deletes a raid's messages are left to Ban, past 400 automod asks staff instead, past 480 nothing
is deleted. Code of the bot's own that deletes others' messages should call `deleteMessages` there. When the owner
raises the bot's Safety limits on its page, raise `CAMEL` in `config.ts` to match. A refusal by camel's rate or
breaker says so on the card and where the owner raises it.

On Camel's app a bot can also kick or ban only so many people an hour and a day, in all its servers (raised safety
limits don't raise it). Past that, every kick and ban answers core's `kickBanLimit` words: the page, a card's forms,
`/mod`, a strike's step (on its card), and the raid's Ban (its card and the page's raid block say how many went and
how many are left; those left can be banned again). Such a refusal isn't counted against the breaker. Unbans have no
limit. A bot on its own app has none of this.

## Tables (`store.ts`)

`moderation_server` (rules, counters, the ping list, bot-wide AI pause and spend), `moderation_messages` (the message
cache, 24 hours by default), `moderation_members` (new accounts, appeal blocks), `moderation_cases`,
`moderation_raids`, `moderation_joins`, `moderation_join_days`. Each has one `create table` in `MIGRATIONS`. Once a
bot made from the module has shipped, add a column with a new migration at the end, and never edit one that shipped.

With server storage, DM appeal submissions use a shared inbox; the case and staff records stay in
the server's database. The server checks the inbox every five minutes while cases remain open to
appeals. New cases do not postpone that check, and a failed DM cannot undo a submitted appeal.
Answered DM receipts remain available for 30 days after the answer; expired receipts are removed
by the daily sweep.

## For other modules

- Bus: `moderation:case` after each case; `moderation:deleted` and `moderation:edited` for the server log. It asks
  `tickets:open` and `tickets:close` for appeals and `logs:use-channel` from setup. It listens to `raid:started` and
  `raid:ended`.
- `core.module("moderation")`: `activeStrikes(guild, user)`.

## Not built in this version

Lockdown, saving mode near the AI budget (cut for size: a bot that runs out of AI just pauses its AI check, and tries
again every hour; the pause card and the `ai-budget` problem give camel's own words for when AI is back), and the
3-hour raid question. Images, stickers and voice aren't checked.
