# Owner notices: telling owners their bot went offline, or can't post

For operators. Code: src/ops/owner-notices.ts. Tables: migrations/036_owner_notices.sql, migrations/079_self_heal_capture.sql
(`permission_notices`), migrations/127_schedule_pauses.sql (`bot_schedule_pauses` and the notice kind/incident).

Discord resets an own app's bot token when it finds it posted somewhere it scans, or when someone clicks Reset Token
(docs/operations/byob-token-resets.md). The bot then stops, and until now its owner only found out on the site. Owner
notices tell them.

## What happens

Every 2 minutes, on whichever node holds the `ops:owner-notices` lease:

1. Every own app that runs a bot and is down is an **incident** (`app_incidents`, one open per app): `needs_token` (its
   token stopped working), `disabled`, or its gateway `offline` or `reconnecting`. A later reason replaces an earlier one
   (the gateway's 4004 first, then `needs_token`). An app `deleted` on Discord is not down: its owner deleted it, and
   its bot's page says to remove it, and camel-builder tells them when they next write to it (below); an incident
   opened while its token was refused closes quietly. Its gateway isn't connected, and Discord is asked whether it
   exists again only once a day (`DiscordApps.checkDue`).
2. Once an incident has lasted **10 minutes**, its owner is told, once per channel:
   - **A DM from the shared camel app.** Discord allows it only when they share a server with camel, or added camel to
     their apps. A 50007 ("Cannot send messages to this user") or 50278 ("no mutual guilds": they share no server with
     camel, the usual case for an own app's owner) is recorded as `unreachable` and not tried again. Until 2026-10-14
     a 50278 was tried three times as `failed`: 32 of 33 offline DMs in the week before failed so.
   - **An email** (SES, from `camel bots <camel-bots@mail.camelai.com>`), to their effective address: one they added
     and confirmed, else the verified address Discord gave us at sign-in. Sign-in asks for the `email` scope from 2026-10-10; people who signed in before have none until they sign
     in again. It has the DM's text, and HTML in the users' email look (src/api/user-email.ts; `scripts/email-preview.ts`
     renders each one).
3. When the app is ready and connected again with the same bot, each channel that was told hears it's back, once. An
   incident closed another way (the app removed, its bot moved) closes quietly.

Every attempt is a row in `owner_notices` (user, app, incident, kind, channel, result, detail, at): `sent`,
`unreachable`, `failed` (tried again next round, three times at most) or `skipped` (opted out, or told about this app's
going offline in the last 6 hours). A row that isn't `failed` settles that channel for that incident.

Owners turn the notices off in the account menu (click the avatar: "Tell me when a bot has a problem"; `PATCH /api/me`
`notifyOffline`, `users.notify_offline`: named from when it covered going offline only; one switch turns off every
notice about a problem here, the moderation breaker's and Missing Permissions' too). The message says so. The first
real users' tips (below) have a switch of their own, "Tips for getting my bots used".

The message links to the app's Bot page in the developer portal (to reset the token) and to the bot's page here with
the token card open (`/bots/<bot>?fix=token`). camel-builder's `list_apps` gives the same link (`tokenPage`).

## A bot stopped by the moderation breaker

The same round tells the owner of a bot whose moderation breaker tripped (docs/operations/moderation-breaker.md): one
DM and one email per trip, one try each, with what tripped it and until when. `moderation_breakers.notified_at` and
`notice` record it ("dm: sent; email: sent"). Owners who turned the notices off aren't told.

## Sends refused for Missing Permissions

Discord's 50013 Missing Permissions was about 61% of all failed events (Oct 12 to 14, 2026): the bot's role lacks
Send Messages (or View Channel) in a channel, which only someone who manages the server can fix. The same round tells
the owner of such a bot (`deliverPermissions`), for bots on the camel app and on their own app alike:

- **When**: 3 or more of its events failed with `(50013) Missing Permissions` in the last 60 minutes, and the first of
  them is 10 minutes old or more (it lasted, as an app down must). Paused and deleted bots are left out.
- **What it says**: which channels (up to 3, by name and server when `bot_channels` knows them, else by id), the
  permission the refused call needs (from Discord's route: a message is Send Messages, a reaction Add Reactions, a
  thread Create Public Threads), its role's name (its own app's name, or camelBot on the camel app), and how to allow
  it in the channel's settings. For a message (or a route that says nothing more), it asks for View Channel and Send
  Messages, plus Embed Links and Attach Files if the bot sends embeds or files, and Send Messages in Threads if it
  posts in threads: a refused message can lack any of them. Text and the email's look: `permissionNotice`; `scripts/email-preview.ts` renders it.
- **How often**: one DM and one email, one try each. An owner hears about at most one bot in 6 hours, and a
  channel named once isn't named again for 7 days: a bot still refused in the same channel says nothing more that week;
  a new channel is named once the 6 hours are past.
- Owners who turned the notices off ("Tell me when a bot has a problem") aren't told; a `skipped` row records it.

Every attempt is a row in `permission_notices` (bot, user, the channel ids it named, the permission, `via` dm or email,
result: `pending` while it sends, then `sent`, `unreachable` (50007, 50278), `failed` or `skipped`). The watcher's
`missing_permissions` finding is unchanged.

## A bot trying a channel it isn't added to

The same round tells the owner of a bot whose event failed because it isn't added to a channel (`deliverNotAdded`), from
the first such failure in the last 24 hours on its current release: it won't pass by itself, and a schedule that runs
hourly or daily never had 3 in an hour. It names up to 3 channels and links to adding the bot. A channel named once isn't
named again for 7 days, and an owner hears about at most one bot in 6 hours, as for Missing Permissions. Before
2026-10-30 it took 3 failures in 60 minutes, the first 10 minutes old.

## One-time alarms that never ran

The same round tells the owner of a bot with alarms dropped in the last 24 hours (`alarm_dropped` in `ops_events`;
`deliverDroppedAlarms`): one DM and one email covering all of them so far, then nothing until another is dropped, and at
most one notice an owner in 6 hours, as for the others. An alarm is dropped when it was taken but its event never finished
within an hour (a flood of the bot's events, or a node lost mid-run), was claimed 10 times without reaching its bot, or
failed 5 times on the platform's side (`Schedules.retry`). A
paused bot's alarms aren't dropped: they wait for it. Recorded in `permission_notices` (kind `alarm_dropped`).

## A schedule that keeps failing

Every round also checks released bots' repeating schedules (`pauseFailingSchedules`, src/ops/schedule-pauses.ts).
`SCHEDULE_PAUSE_LIMITS` holds the rule: at least **50 failures with the same signature in 24 hours**, and **zero
successful runs** of that schedule in that window. The window starts no earlier than the current release or the last
Resume. A success of another schedule does not count. Drafts, paused bots and one-time alarms are left out. Signatures
use the watcher's normalizer (src/ops/failure-signature.ts): table and column names stay distinct. Only failures the
healer classifies as fixable by bot code count; host, provider, Discord and unknown failures do not. A signature seen
on at least `THRESHOLDS.platformWide.bots` other bots in the same 24 hours is excluded too.

Only that schedule is paused. `bot_schedule_pauses`, keyed by bot and schedule name, keeps the reason, signature,
failure count, `paused_at` and `resumed_at`. The scheduler skips it, including already queued events checked by the
dispatcher. Replacing a dynamic schedule with another repeating schedule does not clear its pause. Cancelling it,
removing it from the manifest, or replacing it with an alarm clears the pause. One-time alarms ignore stale pauses.
Other schedules, commands and events keep working.
Every release clears all its schedule pauses. The bot page lists each pause with **Resume**, an authenticated
`PATCH /api/bots/<bot>` with `resumeSchedule` set to its name. The existing whole-bot Resume (`paused: false`) clears
all schedule pauses too. A resume keeps its time so the same old failures cannot immediately pause it again.

The owner gets the schedule name, number of matching failures, normalized signature, and a link to its page (`?fix=schedules`), where
Resume takes one click. They can also ask camel-builder to fix it. Each pause gets one DM and one email, one attempt
each, recorded in `permission_notices` with kind `schedule_paused` and an incident made from its name and pause time.
An opted-out owner gets a `skipped` row. A capped notice waits for a later round. The pause itself applies even with
notices opted out or `OWNER_NOTICES=off`.

## Add the bot to a channel it keeps trying to use

The same round finds the host's `placement/not_added` failures (`notAddedProblems`, using `notAddedChannel`): at least
**3 failures in 60 minutes**, with the first at least **10 minutes old**, as Missing Permissions. Only failures since
the current release count. A channel already added to the bot is left out. The notice names up to three channels,
using their names from the error or the channel cache, and links to `/bots/<bot>/add`. It asks the owner to add the bot
there or ask camel-builder to use one of its own channels.

The ledger is `permission_notices`, kind `not_added`. Missing Permissions, hidden-channel, schedule-pause and
not-added notices share **one notice per owner in 6 hours**, claimed under the owner's row lock; a notice may use
both DM and email. A channel named by this ledger is not named again for **7 days**. The same problem-notice opt-out
applies. A schedule-pause notice takes priority over not-added in a round, and a placement reminder waits if that
owner just got a problem notice. Thus a schedule can be paused without a second notice in the same round. Persistent
not-added failures, including ones still happening three days after a notice, meet the ordinary 50/24-hour pause rule;
there is no extra grace period before that rule applies. New notices also wait after a recent app-offline,
moderation-breaker or placement notice.

Both kinds use the existing sending flag, on by default. `scripts/ops.ts notices` lists due notices without sending
or changing pause state. The pause and resume write `schedule_paused` / `schedule_resumed` ops events and structured
logs. Existing failure findings stop once the paused schedule's last failures age out of the watcher's window.

## Bots added to channels their app can't view

A bot added to a private channel its app can't view (the gateway sends it obfuscated: src/discord/visibility.ts,
`discord_hidden_channels`; the watcher's `hidden_channels`) hears nothing there and can't post there, while its slash
commands still work. The same round tells its owner (`deliverHidden`), for bots on their own app (when ready) and on
the camel app alike:

- **When**: the channel has been hidden for 10 minutes or more, and the bot is added to it (`discord_bindings`). Paused
  bots, and bots whose own app isn't ready (it has its own notice), are left out.
- **What it says**: which channels (up to 3, by name and server when known, else by id), that its role (its own app's
  name, or camelBot) can't view them, and how someone who manages the server allows View Channel, Send Messages and
  Read Message History there; or to take the channel off on the bot's page. Text and look: `hiddenNotice`.
- **How often**, and the ledger: as Missing Permissions, in `permission_notices` with the permission `View Channel`. A
  bot heard about (for either) in the last 6 hours waits, and a channel named once isn't named again for 7 days.

## Published bots with nowhere to answer

The top drop-off of new people (2026-10-14: 27 of 135 live bots released in the 14 days before): they publish a bot,
never add it to a channel (or, under their own app, never invite the app to the server of its channels), talk to it and
hear nothing. The same round tells the owner (`deliverPlacement`), once per bot ever:

- **When**: its latest release is 60 minutes old or more (`PLACEMENT_LIMITS.liveMin`) and at most 14 days
  (`notifyDays`: older ones were left so on purpose, or forgotten), it isn't paused, and it is in no channel
  (`no_channel`), or under its own app (ready and connected, so `app_guilds` is known) in channels only of servers that
  app isn't in (`app_not_in_server`).
- **What it says**: that a bot only answers in the channels it's added to, and one link: `/bots/<bot>/add` (Discord's
  screen to pick a server and channel; an own app's goes to its page's picker, which invites the app), or, for
  `app_not_in_server`, the bot's page, whose Add to server button invites the app. Text and look: `placementNotice`.
- **A bot that chats in DMs** (`dmChat`: the shared rule, `DM_CHATS_SQL`, as `BotDirectory.dmChats` and the web's
  `chatsInDms`) still gets it, reworded: it isn't broken, as its owner can talk to it in their DMs with camelBot, but
  nobody else can use it until it's in a server (other people reach it only from its Chat in DMs button in a server, or
  when it DMs them), and bots other people use bring their owners back (below). "Your bot @aria is published. You can
  talk to it in your Discord DMs with camelBot. It isn't in a server channel yet, so nobody in a server can use it. To
  let others use it, add it to a channel in one click: …", under the subject "@aria works in your DMs, but not in a
  server yet" ("is live, but" read as broken). The same link and ledger (`no_channel`). camel-builder's line says so
  too, and calls request_install only if they want it in a server.
- **Ledger**: `placement_notices` (migrations/083), one row per bot and channel (dm or email), claimed `pending` first;
  a bot with any row is never told again. Opted-out owners get a `skipped` row.

## First real users: a bot's hello at its first go-live

Owners whose bot gets used by people other than themselves come back far more often (2026-10-20: 16% when nobody
does, 61% with 2 to 5 people, 94% with 6 or more), so a new bot is helped to its first users. Code:
src/api/first-users.ts (`FirstUsers`), src/discord/post-as.ts. Tables: migrations/118_first_users.sql.

- **Its go-live**: a bot's first channel (`Bots.bind`, whatever the path) is a `bot_go_lives` row: when, where (the
  channel picked; in every channel of a server, #general there, else its system channel, else the first it can view),
  its owner. Bots live before
  this release are `prior` (a channel then, an ops event bot_bound, or a day in use): never offered anything.
- **The A/B test**: an owner's first go-live puts them in it (`first_users_owners`), split in half by a salted hash of
  their id (`firstUsersArm`, its own salt): test, or control. Owners with a bot live before the release aren't in it.
  Each go-live row has its owner's arm (two bots live at the same moment both get it).
- **The hello** (test arm only, once per bot, within an hour of its go-live): the bot offers to say hi where it was
  added (docs/discord-ui.md says what each card says). Where camel-builder's add card was the path (request_install
  answered by the add, or its add_channel), camel-builder offers it in the chat (post_hello's card; `hello_via` builder).
  Otherwise (`elsewhere`) one place shows it: the web's success screen after an add on the web (or Discord's screen back
  to it signed in); `/camel add`'s private answer, which ends with camelBot's card; or, when nothing shows it (Discord's
  screen opened signed out), a DM card from camelBot, one a day per owner at most (`first_users_owners.hello_dm_at`; a
  second that day is `capped` and not sent). The card has Post it, Copy it and Not now (custom ids
  `fu:h:<p|c|n>:<bot>`) and Ask camel-builder (a link to the chat). A DM Discord refuses (50007, 50278) is
  `unreachable`, any other failure `failed`; neither is tried again, and there's no email for it. A DM reply to the card
  goes to camel-builder, with a `<hello-card>` note naming the bot and channel (`FirstUsers.cardNote`).
- **The post** goes as the bot would post it (its own app, camelBot, or its webhook persona), mentioning no one, only in
  a channel the bot is added to (a thread under one, or any channel where it hears every channel: checked again right
  before sending, as other owners' bots' channels are camelBot's too), and only after checking its role may view and
  send there; recorded in `discord_sent` as the bot's. Claimed first (`posting_at`), so one node posts it; a claim 2
  minutes old is taken over. The post's nonce is its claim's, so a send of it repeated is the first message, while the
  same words posted again later are a new one (never a link to an earlier message that may be deleted). An offer's Post
  it posts only an open offer (test arm, offered, not copied or dismissed: else 409 `no_offer`).
- **Kept**: `offered_at` (first shown: the chat's card, the success screen, or the DM card sent), `posted_at` with
  `hello_channel` and `hello_message`, `copied_at`, `dismissed_at`; and ops events bot_went_live, hello_offered,
  hello_shown, hello_posted, hello_refused, hello_copied, hello_dismissed.

**The readout**: the ops connector's `first_users` tool (src/ops/queries.ts `firstUsers`; also `GET /api/ops/first_users`),
one row per arm, the team's owners left out: owners, bots, offers (by where), posted, copied, dismissed, and the deciding
metric: bots used by someone other than their owner within 7 days of going live, of the bots live 7 days or more, by
bot and by owner; and `deleted`, the bots deleted since. "Used by someone other than its owner" is the `used_by_others` tool's rule (a visible use, USAGE_SQL's
'used', with `bot_events.user_id` not the owner's); here the 7 days run from the go-live (its first channel), each
bot's events read by its 7 days' span of ids, as `used_by_others` reads them. A deleted bot's events go with it, so it
reads as not used by others. Then the tips below: follow-ups sent, Post it clicked on
them, first-user notices sent, and Stop these.

### Its tips: the day-3 follow-up and the first user besides you

Two more notices of this round, about getting a bot used (src/ops/first-user-notices.ts, `FirstUserNotices`, called by
`OwnerNotices`; migrations/119_first_user_notices.sql). They are tips, not problems: the account menu's own switch,
**Tips for getting my bots used** (`users.notify_tips`, `PATCH /api/me` `notifyTips`), turns them off, not "Tell me when
a bot has a problem". Each has **Stop these**, which turns it off too, always (on a card answered already as well).
Neither repeats; there is no digest.

- **One a day per owner** (`users.tips_at`): one tip by DM or email in 24 hours at most, the hello's DM card at a bot's
  go-live (`first_users_owners.hello_dm_at`) counted too. Claimed on the owner's row, so two bots' tips at once send
  one. A follow-up that meets it moves a day, at the same hour, twice at most, then it's `capped`; a first-user notice
  waits for the day to pass, and then says the bot was used "earlier".
- **The day-3 follow-up** (`follow_up`): the test arm only, once per bot, ever. Three days after its go-live, when
  nobody but its owner has used it (no visible use by anyone else: the `used_by_others` rule) and its hello was neither
  posted nor copied (not paused). It goes at the hour the owner is usually active (`usualHour`: the UTC hour most of
  their messages to camel-builder, sign-ins and their own uses of their bots in the last 30 days fall in, a tie the
  latest's; with none, the hour it went live), the first time that hour comes three days after the go-live: worked out
  once (`follow_up_due_at`). A day past that, it's `missed`. "About pip in Dice Goblins. pip's ready whenever your group
  is. Want it to say hi in #general?", its hello quoted under it, with **Post it** (posts the hello once, as the go-live
  offer does, even when that offer was dismissed), **Not now** and **Stop these** (custom ids `fu:f:<p|n>:<bot>`,
  `fu:s:f:<bot>`). A DM from camelBot, or, when Discord refuses it (50007, 50278: `unreachable`), an email, whose Post
  it opens camel-builder with "@pip say hi in #general" in the box (its post_hello card follows). A DM that failed
  otherwise (a timeout, say) may have gone, so it gets no email.
- **The first user besides you** (`first_user`): everyone (not part of the A/B), for bots that went live after this
  shipped (`bot_go_lives.notices`). Each round reads the last 30 minutes of `bot_events` by time; a bot's first 'used'
  event by someone else since its go-live is kept (`first_other_at`, `first_other_event`; for every go-live row not
  `prior`, notices or not; its events read from its go-live's event id on). When it may be told is worked out then
  (`first_user_due_at`): at once, but not in the owner's quiet hours (9 hours, those 8 or more from their usual hour),
  when it waits for them to end. One found more than 2 hours after the use (the round wasn't running) is `missed`.
  "Someone in Dice Goblins just used /pip roll. That's pip's first user besides you. Want to add something next, like
  custom welcome messages?" (held for quiet hours or the day's tip: "Someone in Dice Goblins used /pip roll earlier."),
  with **Add custom welcome messages**, **Something else** and **Stop these** (`fu:u:o:<bot>`, `fu:s:u:<bot>`). The idea
  is one small model call (`camelRunIdeas`: the bots' model, BOT_MODEL, on the server's own key, not anyone's budget,
  $0.01 at most, no tools; its costs are in the spend tool's other_usd), given the bot's description and live commands
  as data, and kept only as a 2-to-5-word noun phrase (`ideaOf`); 5 a round at most, the rest wait for the next round so
  the round's problem notices aren't held up. Without one, "Want to add something next?" with **Open camel-builder**.
  The idea's button is a link: the web chat with "@pip add custom welcome messages" in the box, not sent. Something else
  (and Open camel-builder) switch their DMs to camel-builder, which asks what to add next; nothing is sent to it for
  them, and no `/camel create` run is counted. By email, both open the web chat with the words in the box.
- **The win-back** (`win_back`): **off until Miguel approves its words** (`MCP_WIN_BACK=on` sends it). For someone
  who connected an MCP app (the ChatGPT app) and said on the consent page what their first bot should do: camel-builder
  starts on it as they press Allow (`mcp_first_builds`, migrations/120, src/api/mcp.ts `startFirstBuild`; once per
  account ever). When that bot is built (it has saved code), and since it started no tool call came from the app
  (`claimed_at` is null) and no message went to camel-builder anywhere (no `builder_send` a minute after), 30 minutes
  after it started and within 72 hours, once per account: "Your first bot, pip, is built. camel-builder made it from
  what you wrote when you connected camelBots. Try it, publish it and add it to your server from its page, or go back
  to the app you connected and pick up there.", with **Open pip** (its page) and **Stop these** (`fu:s:w:<bot>`). By
  email when the DM doesn't go, which is most of the time: a new account shares no server with camelBot yet.
  `scripts/ops.ts notices` lists the ones due either way.
- **Names are words**: a server's and a bot's name in a tip's DM are escaped (`escapeMarkdown`), so a server named
  "[Claim Nitro](https://…)" is never a masked link from camelBot; the email's HTML escapes them too.
- **The ledger**: `first_user_notices`, one row per bot, kind and channel (dm, email), claimed `pending` before it's
  sent: then sent, unreachable, failed, skipped (tips off, or no server to say hi in), missed or capped; `idea`, and
  `answer` (posted, dismissed, stopped, other) with when, kept by the click that claims it (a double click acts once).
  The DM is recorded as camel-builder's, so a Discord reply to it goes there.
- **An email's Stop these tips** links to `/auth/tips/stop?t=…` (signed with the session secret, no sign-in needed): it
  asks first ("tips about getting your bots used"), so a mail scanner opening the link changes nothing, and its button
  turns the tips off. The email's `List-Unsubscribe` header is the same link, with `List-Unsubscribe-Post` for a mail
  client's one-click unsubscribe (a POST to it, RFC 8058).
- **OWNER_TIPS=off** stops sending the tips and nothing else (`OwnerNotices` `sendTips`; set as OWNER_NOTICES is,
  below). `scripts/ops.ts notices` lists the tips due in the next day (the follow-up with its hour, a first-user notice
  held for quiet hours) with one message of each kind, and says when they're off; `scripts/email-preview.ts` renders
  both emails.

## A bot that used its free AI today (paid credits)

Only while paid credits are on (`CREDIT_SKUS` set: docs/paid-credits.md; `OwnerNotices` `paidCredits`). Off, there is no
such notice and `scripts/ops.ts notices` doesn't list them. Code: `deliverFreeAi`, `dueFreeAi`, `freeAiNotice`.

- **When**: the bot's AI spend today (`bot_ai_spend`: ctx.ai, its agents and voice calls, what camelRun billed from the
  bot's bucket) reached 99% of its free amount (`FREE_AI_LIMITS.usedShare`): `AI_DAILY_USD` ($1 at launch), or the
  owner's own (`users.ai_daily_usd`, `scripts/ops.ts budget`). camelRun refuses or cuts the bot's AI there unless its
  owner holds credits, so this is the day used up whichever way it showed: a `ctx.ai` error, an agent's turn stopped
  (`budget`), a voice call ending (`budget`). The spend record is one place for all of them; the failures aren't (a bot
  that catches its `ctx.ai` error records none). camelRun holds a call's input and some of its answer before making
  it, so a bot can be refused short of the line (at 95%, say): past half its free amount
  (`FREE_AI_LIMITS.refusedShare`), a record of a refusal today counts too (`REFUSED_TODAY_SQL`): a voice call ended
  for the budget (`voice_sessions_ended`), an agent turn that ended on the day's budget (`bot_agent_turns`, not its
  own turn's budget), or an event that failed with the day's words (`bot_events`).
- **Who isn't told**: an owner who holds credits (their bots go on with them; `PaidCredits.wallet`, read once a round
  per owner): a `skipped` row with `holds credits` settles the bot for the day. An owner whose credits can't be read
  waits for a later round. An owner who turned the notices off ("Tell me when a bot has a problem") gets a `skipped`
  row with `opted out`.
- **What it says**: "@dice used today's free AI. It comes back at midnight UTC. Credits keep it going: they're used
  after the free AI, by all your bots and camel-builder." The DM (from camelBot) has Discord's premium buttons for the
  three packs and the plan under it (`buyRow`); the email (subject "@dice used today's free AI") has Buy credits, the
  store's link (`https://discord.com/application-directory/<app>/store`). Both end with the opt-out. If Discord refuses
  the DM's buttons (a 4xx, as while a SKU is unpublished), the DM goes once more without them, in the email's words
  with the store's link (`buy_buttons_refused` in the logs).
- **How often**: once a bot a UTC day, one DM and one email, one try each: `permission_notices` with kind
  `free_ai_used` and the UTC day (`YYYY-MM-DD`) as its incident, claimed `pending` first. It waits on any notice to its
  owner in the last 6 hours (the problem notices, and another bot's free-AI notice), and after an app-offline,
  moderation-breaker or placement notice. It never holds up a problem notice: Missing Permissions, hidden channels,
  paused schedules, not-added channels and placement reminders don't count it in their 6 hours. It goes last in the
  round but for the tips.

## Credits running low (opt-in)

`notify_credits_low` (`notifyCreditsLow` in GET/PATCH `/api/me`) defaults off. With paid credits on, an opted-in
person gets a DM when their positive balance will run out before free AI resets. `deliverCreditsLow` uses the same
cached `CreditLedger.today` view as GET `/api/credits/today`: paid spend in the last two hours, rounded back to the
hour and clipped to UTC midnight, divided by the window's hours (at least ten minutes). Unread data sends nothing.

- Candidates are checked at most every ten minutes (`credit_low_checks`, claimed before the read), up to 100 per
  round, never-checked first and then oldest checked. Known balances at or below zero in `credit_holders` are
  skipped. `OWNER_NOTICES=off` stops the checks and delivery.
- One attempt per person per UTC day, and no further attempt until camelRun's ledger has a `grant` created after
  the last attempt: a purchase, plan renewal, reward, referral, code or any other grant. The ledger is read only
  when the person is low and has a previous attempt; an unread ledger waits until the next check.
  `credit_low_notices` records the day, balance in credits, channel, result, detail and time. It is
  claimed `pending` under the user's lock before sending, with the opt-in rechecked. Attempts are not retried,
  including unreachable DMs (Discord 50007/50278).
- DM only, with `buyRow` and the existing fallback to plain text with a store link if Discord refuses the buttons.
  It says how many credits remain, roughly how long they last, when free AI resets, and how to turn these DMs off
  in Settings > Notifications. It neither waits on nor starts an owner quiet period.

## camel-builder hears it too

DMs reach few own-app owners (camel shares no server with them) and many have no email, so camel-builder tells them
when they next write to it (web, DM or the ChatGPT app): `appNews` leads their next message with an `<app-news>` block
naming each problem that lasted 10 minutes and that it wasn't told of yet: an own app running one of their bots whose
token Discord refused (each token once), or that was deleted on Discord, a channel a bot can't view, a paused schedule
(with the reason and how to resume or release a fix), a not-added channel, and a bot live for
an hour with nowhere to answer (`unplaced:<bot>`: it calls request_install, or, for an own app missing from the server,
links the bot's page). Their message is answered first: request_install's card waits for them, so it comes last. Each is
told once (`builder_app_news`, by key). The web chat never shows the block (web/src/lib/preview-news.ts). The bot's page says the same all along (web/src/lib/bot-problem.ts, and its
channels' reach).

## Sending is on by default

Notices are sent unless `OWNER_NOTICES=off` (src/app/main.ts). Off, incidents are still kept, and nothing is sent or
recorded in `owner_notices`. Either way, to see who would be told now, and what:

```sh
scripts/ops.ts notices          # or --json
```

It lists each own app down now: owner, bot, app, why, since when, whether it's due, and per channel what would happen
(for a DM, whether camel can likely DM them: they have DMed camel, or they're in one of camel's servers, asked of
Discord server by server; for an email, the address masked). Then the text of each kind of message. Then the bots due a
Missing Permissions notice now, with the channels and permission it would name, and one notice's text; the same for
channels a bot can't view, paused schedules, not-added channels, the published bots with nowhere to answer, and (paid
credits on) the bots that used their free AI today, with their owner's credits. It sends nothing and writes nothing.

To turn sending off: a PR adding `OWNER_NOTICES = "off"` to `app_env`'s default in infra/terraform/variables.tf
(not prod.tfvars: a map there replaces the whole default), then `infra/apply.sh` and a roll
([README.md](README.md#changing-production-settings-infraapplysh)). Turning it back on tells everyone whose app is
down and due at that moment. (`scripts/ops.ts notices` then prints `off (OWNER_NOTICES=off)`.) To turn off only the
first-real-users tips ("Its tips", above), the same with `OWNER_TIPS = "off"`: the problem notices go on.

## If someone asks why they got one

`select * from owner_notices where user_id = '<id>' order by at` shows every attempt; `app_incidents` shows the
incident it was for.
