# Stream alerts

A Twitch channel goes live: its alert posts in the server's alerts channel, with the title, game and a watch link,
pings the ping role if one is set, and ends as "was live" with the replay when the stream ends. A YouTube channel
posts a video: a plain message with the link, so Discord plays it. Members can link their own Twitch channel (off by
default) once they prove it with a code in their bio. No message handler: two commands, two forms, one table.

Nothing here needs an API key the bot keeps, and nothing polls: Twitch events come from camel's own Twitch app (the
`twitch` event), YouTube from the feeds camel already watches for the bot (`ctx.feeds`, the `feed` event). The one
optional key, `YOUTUBE_API`-style `YOUTUBE_KEY` in `ctx.secrets`, is only for typing `@name` instead of a channel ID.

## How it works

- **Twitch, live.** `twitch` events arrive with no server, so the handler finds the servers to post in from its own
  table (`streams_channels`): one query by login or Twitch id. Up to 10 servers run in the event's time and the rest
  get a `fan` timer due now, so a streamer followed in 80 servers doesn't hold the bot's other events up. Each
  server's part runs in its own transaction: an error undoes only that server's writes and shows on its /settings.
- **The alert** is a layout whose first text is the ping line (`liveMessage`, `{ping} **{name}** is live on
  {platform}!`), then a card with the name, title, game, preview picture, Watch on Twitch and 🔔 Notify me on the role
  Make a ping role made. The role it may ping goes in that message's `pingRoles` (not the manifest's `mentionRoles`), so
  it pings under a persona too; a role that isn't mentionable is said on /settings and the setup card, and the alert
  still posts.
- **One alert per stream.** The same stream id twice posts once. A stream back 10 minutes after its end edits the
  same alert to "Back live", with no ping. A channel that goes live again sooner than Ping again only after posts
  without a ping. A `refresh` timer 5 minutes in adds the first real preview picture and a title Twitch was slow to
  give. The offline event edits the alert to "was live", with how long it ran and the replay, or deletes it, or leaves
  it, as /settings says. The hourly sweep reads live rows not checked for an hour (≤ 30 logins), so a lost offline
  event leaves "LIVE" up an hour at most.
- **YouTube.** camel polls each feed once for every bot watching it, every 5 to 15 minutes, and sends each new item as
  one `feed` event (at most 10 a poll; the first poll of a new watch sends nothing). The module watches YouTube's
  public Atom feeds, one per channel for the whole bot: the uploads-only feed (`playlist_id=UULF…`, long videos, no
  Shorts), the Shorts feed (`UUSH…`) while a server following the channel has Shorts on, or the channel feed
  (`channel_id=UC…`) as the fallback when the uploads feed fails. Videos older than 2 days, or older than the
  server's own row, aren't posted; 3 from a channel in 10 minutes, then one "…and n more" line. A daily `read` of each
  feed is the failure check (camel says nothing when a feed fails). After two days failing, "YouTube hasn't answered
  about X for a day. I'll keep trying." goes to each server following the channel while the day's sweep has room
  (one with hundreds of servers can leave some without it, or keep it after the feed works again), and an
  uploads feed switches to the channel feed. camel's first poll of the new watch is silent, so nothing old posts.
- **Members' own channels** (Members link their own, off): from the posted panel a member types their channel, gets a
  `cb-XXXXX` code for their bio, and presses Check; camel's read of the channel's bio proves it. Then their go-lives
  post in the members' channel, ping nobody, and pass a few checks first: still in the server, their role if one is
  set, Twitch's mature flag unless allowed, and one `ctx.decide` on the title and channel name (held back as
  `unsafe`, or `topic` against the server's topic, and their card says why). A channel staff remove stays blocked for
  that member and that channel; blocked rows are deleted after 90 days.
- **Notify me** gives or takes one role: the one Make a ping role made (its id in `ctx.kv`), so one streamer's fans
  aren't pinged for all ten and a subscriber or moderator role is never handed out by a member's press. A role staff
  picked in Who gets pinged or Ping for these is pinged and carries no button; a role with permissions, or a bot's or
  an integration's, is refused and the setup card says why. It is 3 seconds apart per member; Discord saying "slow
  down" puts the role change in core's queue (lane `moderation`, 100 a minute).

## Commands (group `stream`)

- `setup` (Manage Server, private): the setup card, in the channel alerts should go to. Add channels (one link a line,
  10 at most, each with its own channel and ping role), Remove a channel, Where alerts go, Who gets pinged, Make a
  ping role, Test alert, and Members link their own / Post the panel.
- `list` (anyone, 10 seconds apart): who is live now and the channels followed, from the table alone.

Forms: `streams-add` (Add channels) and `streams-link` (a member's channel), 2 of the bot's 25.

Every press on the setup card and its form is checked again against the presser's Manage Server or Administrator
(`event.permissions`), besides the card being a private reply.

## Settings (/settings → Stream alerts)

Alerts channel, Ping role, Live message, New video message, When a stream ends (edit, delete, keep), Ping again only
after (2 hours), YouTube Shorts, Members link their own, Who may link their own, Members' alerts channel, Only
members' streams about, Members' 18+ streams. The four members' settings hide while Members link their own is off.

## Switches in config.ts

- `TWITCH` (on): the manifest's `twitch` and its handler. Off: YouTube only, and Twitch answers say it isn't available.
- `FEATURED` (empty): channels followed in the bot's only server and in any server that opened setup, and Twitch ones
  go in the manifest's `twitch.channels` (one `twitch` event per bot, never polled).
- `NOTIFY_ME` (on): adds `roles` (Notify me, Make a ping role, the mentionable check).
- `PING_EVERYONE` (off): adds `mentionEveryone`; with no ping role, `{ping}` is @everyone, and Make a ping role makes
  a role only the bot pings.
- `MEMBERS_START_ON`, `MATURE_START_ON`, `TITLE_CHECK` (off, off, on), `LIMITS` (25 server channels, 25 members'
  channels, 10 links a form), `TWITCH_TYPES` (`["live"]`), the timings (`REFRESH_AFTER`, `REUSE_MS`, `YT_FRESH`,
  `YT_MAX_POSTS`, `CODE_MS`, `CODES_PER_HOUR`, the cooldowns, `SWEEP_LOGINS`, `BLOCK_MS`) and `COLORS`.

## Keys, requests and limits

- **Twitch needs no key, per server or per bot**: camel's one Twitch app holds the EventSub subscriptions
  (stream.online and stream.offline per channel, shared by every bot that hears it) and its reads are cached. A bot's
  reads are capped at **60 calls to Twitch a minute** (`TWITCH_LIMITS.readsPerMinute`); cached answers are free
  (stream 30 s, channel 60 s, user 10 min, videos 5 min). Twitch's own budget is 800 calls a minute for the app, 100
  of them kept for subscriptions and alerts. Channels: **100 a bot, 300 an owner** (shared by all its bots).
  Other people's servers share at most half of each, 50 a bot and 150 an owner, so the owner's servers have room.
- **How a go-live is learned: pushed, not polled.** Twitch posts to camel's `/webhooks/twitch`, signed with the
  EventSub secret; camel turns it into one inbox row per bot that hears the channel, a few seconds after Twitch saw
  it. **Requests per hour per stream: none.** The module's own reads are 1 per go-live at most (only when Twitch was
  slow about the title or the row is a member's), 1 for the refresh, 1 for the end's replay, and at most 30 an hour in
  the safety net.
- **A bot that polled instead** would be limited by `ctx.fetch`: **60 requests and 200 MiB a minute**, 10 seconds each,
  1 MiB of text. One read per channel a minute already spends a whole minute's budget at 60 channels, and Twitch's app
  token would have to be the owner's key. This module doesn't. (`ctx.fetch` is used only for YouTube @names: at most
  10 a form.)
- **YouTube needs no key**: the public feeds need none, and camel's poller does the fetching. Limits: **20 feeds a bot,
  100 an owner** (shared with any other module's feeds; a channel is 1 feed, or 2 while a server wants its Shorts).
  Other people's servers share at most half of each, 10 a bot and 50 an owner, so the owner's servers have room.
  camel polls every **5 to 15 minutes**, up to **10 new items a poll**, with seen items kept 30 days, failures
  backed off to 6 hours, and `ctx.feeds.read` cached **5 minutes** at **30 reads an owner a minute**.
- **The optional `YOUTUBE_KEY`** (a free YouTube Data API key, the bot owner's, in `ctx.secrets`, so the bot only ever
  holds a stand-in) resolves `@name` and `youtube.com/@name`: `channels.list?forHandle`, 1 unit of the key's 10,000 a
  day. Without it, Add channels asks for the channel's ID (YouTube's Share channel → Copy channel ID). A key YouTube
  refuses (400/401/403) answers "The YouTube API key on this bot's page was refused"; the owner replaces it, and the
  channel ID works meanwhile. A 403 for the day's quota (`quotaExceeded`) says the key's lookups for today are used up
  instead, since the key is fine. Each of the owner's servers may look up 100 @names a day, and servers the owner
  doesn't run 20 a day all together (`HANDLES`): "Servers the bot's owner doesn't run have used today's YouTube @name
  lookups." there.
- **Add channels' lookups** (a Twitch name, a YouTube channel's feed read, an @name) spend the bot's Twitch reads and
  the owner's feed reads, shared by every server. Each of the owner's servers may make 20 a minute
  (`streams:lookups:<guild>` in shared kv); servers the owner doesn't run share 5 a minute all together
  (`streams:lookups:others`, `LOOKUPS`), so more of them don't add up to more. A new YouTube id is one lookup, or two
  when its uploads feed 404s and the channel feed is read too. A member's Check in an others' server counts its Twitch
  read in the same shared count ("Lots of channels are being added right now. Try again in a minute."). Each is
  counted and checked before it's made, card and page: "Wait a minute before adding more channels." An @name is
  checked against a full list and others' half before its lookup. The page's Add answers in done words once a lookup
  ran (a refusal would undo the count).
- **Servers the owner doesn't run** (`ctx.othersServer === true`: a public link's server, or a stranger's on the owner's
  own app) all together may use at most half of the bot's lists: 10 YouTube feeds (a channel is 1, or 2 with Shorts)
  and 50 Twitch channels (`OTHERS_SHARE`). The owner's servers are the ones noted (`streams:own:<guild>` in shared kv,
  when camel says a server is the owner's on a streams command or button, the page's Add or its settings); the
  note is taken back at those same moments when camel says the server is someone else's now (handed over, or an
  editor removed from the bot) and the bot's app can read the server (after a move, camel says so before the new app
  is added; any other failed read stops the command, button or page save, which saves nothing), and the page's Add
  answers in words so that stays. Every other server's rows are counted, and in an
  others' server always its own, so a stranger's server from before this release counts at once, and a server not seen
  since the update counts as others' until it is (it fails closed). A FEATURED channel (the manifest's own) isn't
  counted for its uploads feed or its Twitch follow, which the manifest holds, but its Shorts feed, watched from
  code, is. One query counts them, each channel once.
  In one of the owner's servers, Add re-watches the feed of a YouTube channel the bot already watches, even when the
  server already lists the channel. Add also re-watches its existing Shorts feed if the row wants Shorts. Turning
  Shorts on re-watches the Shorts feeds the bot already watches for this server's channels. camel counts those feeds
  as the owner's, outside other people's half. These claims skip a FEATURED channel's uploads feed because the
  manifest holds it.
  A new follow past that half (Add channels, card and page; a member's link and its Check; a blocked member's row
  taken over), and turning Shorts on past it, say "The bot's owner has set
  how many channels other servers can follow, and that's reached." (Shorts: refused on the page; through /settings the
  rows stay without Shorts and a `shorts` problem says why.) camel's own limits are said there without the owner's
  counts: "The bot can't follow more channels right now. Ask its owner." The owner's own adds are never counted or
  refused by it. The page's Shorts switch waits 30 seconds a presser between changes, as each one watches or lets go
  of a feed per YouTube channel: "You just changed YouTube Shorts. Try again in half a minute."
- **Per event**: 30 seconds and 1,000 platform calls (core keeps 100 back). The fan-out posts in 10 servers in the
  event; the sweep's loops stop with 50 to 450 calls left and go on in the next hour's or next day's sweep.
- **What a member's link costs**: 1 Twitch read at Check (capped at 20 codes a server an hour, 60 seconds a member),
  and one `ctx.decide` call per members' go-live (about 0.3 s and about $0.00001; it has its own $0.25 a day first,
  then the bot's AI budget). Out of budget, busy, or no answer: the alert posts without the title, the topic check
  passes, and the log says which. Alerts never wait for the AI.
- **Size**: the module's own code is **144.5 KB** (147,956 bytes, the dashboard and its log among it) bundled with every
  core helper, against the tier-3 target of 120 KB and the 300 KB ceiling (streams.md section 14 says what to cut
  first: the topic check, `YOUTUBE_KEY` @names, Shorts, members' channels).

## What a server owner has to do

1. Invite the bot with **Manage Roles** (Notify me, Make a ping role) and the usual send permissions. Its role must sit
   above the ping role, or Notify me refuses and says so.
2. `/stream setup` in the channel alerts should go to, then **Make a ping role** (the only way members get the role
   with 🔔 Notify me; a role picked by hand is pinged only. Either must allow anyone to @mention it), and **Test
   alert**.
3. **Add channels**: `twitch.tv/sam`, `youtube.com/channel/UC…`, `@samplays` with a key, one a line, 10 a form. Each
   may post somewhere else and ping its own role.
4. In an announcement channel, press **Publish** on an alert: bots can't crosspost.
5. For members' own channels: turn on **Members link their own**, pick who may (a Streamer role), their channel and
   topic, then **Post the panel**.
6. Nothing to host, no webhooks to add, no keys unless the owner wants YouTube `@name`s.

## Where to change what

- **Text, numbers, switches**: `config.ts` (switches and timings), `settings.ts` (the /settings labels and defaults),
  `views.ts` (the alert, ended card, video post, setup card, list, panel, member cards).
- **Twitch**: `live.ts` (`onTwitch`, the fan-out's per-server part, `goLive`, `goOffline`, `refreshAlert`,
  `liveSafetyNet`, `dailyTwitch`), `deliver.ts` (fan-out, timers, FEATURED's rows, `systemChannel`).
- **YouTube**: `youtube.ts` (`onFeed`, `postVideo`, the watch and its fallback, the daily check, `channelOfHandle`).
- **Servers that removed the bot** (`youtube.ts`). A refused alert clears the server's channels only if camel no
  longer lists it for the bot. The daily sweep checks up to 10 servers with non-blocked channels, due servers first.
  It clears a server at once if camel no longer lists it. If Discord says the app is missing, the bot keeps the
  setup for servers noted as the owner's. It clears any other server only if Discord still says the app is missing
  at least 14 days later. A successful read clears the date. A slow or down Discord never clears a server's channels.
- **Members**: `members.ts` (the panel, the code, Check, the checks, Remove). **Pings**: `pings.ts` (`pingFor`,
  `checkPingRole`, Notify me and its queue job). **Reading what people paste**: `links.ts`.
- **The table**: `store.ts` (`MIGRATIONS`, every query). **Commands and customIds**: `index.ts`.

## Tables

`streams_channels`, one row per server and channel: its platform and key (Twitch login, YouTube `UC…` id), name, url,
avatar, source (`staff`, `member`, `config`), member, its own channel and ping role and message, state (`on`, `gone`,
`blocked`), the current or last stream (id, start, end, title, game, checked at), the alert (id, channel, its first
line, so edits never ping), `last_ping_at`, the YouTube burst counters, and why a members' last stream was held back.
Two indexes: `(platform, key)` for the fan-out and `(guild_id, member_id)`.

`ctx.kv`: `streams:yt:<id>` (which feed is watched, Shorts, failed daily reads), `streams:join:<guild>` (the role Make
a ping role made, the only one Notify me gives), `streams:proof:<guild>:<user>` (a bio code, 30 minutes),
`streams:proofs:<guild>` (codes started this hour), `streams:seeded:<guild>` (FEATURED's rows made),
`streams:left-checks` (each server's last check), `streams:unreachable-since` (when Discord first reported the app
missing in a server not noted as the owner's), and `streams:log:<guild>:…` (the dashboard's history).
The daily sweep deletes old codes, blocked rows and log entries past a server's newest 500 or 30 days. It unwatches
a feed no row wants any more (a removal or switch whose unwatch failed) and forgets its state only once camel
watches none of its URLs. A feed state's `since` is when its daily reads started failing.

## Dashboard (`page.tsx`, `dashboard.ts`, `history.ts`, words in `PAGE` at the end of `views.ts`)

`page.tsx` is a bot's `ui/streams.tsx`. Server managers open it (`access="guildAdmin"`, and every handler needs
`manageServer`, asked of Discord fresh on each press; an Administrator has it). Members keep the Discord panel; there
is no member page. From the top: four tiles (Following, Live now, Members' channels, Channels with a problem), a Needs
a look list while something does, the channels live now (each "Live for 2 hours"), and four tabs. Each Needs a look
line says what's wrong, which streamers (channels whose last alert didn't post in one channel for one reason share a
line: "The last alerts for Nova, Ari and 2 more didn't post."), and where to fix it in Discord ("In Discord, open that
channel's settings, then Permissions, and let the bot's role Send Messages and Embed Links."), with the channel under
it and Test alert beside a line a test can prove fixed. The words are fixed, by purpose and kind, never a problem's
stored text (Discord's or a host's words): for kind other the module's own two sentences are known (`NO_ALERTS_CHANNEL`,
`ALERT_FAILED`), and anything else reads as Discord refusing it. Each channel's test has its own core purpose (`test`,
`member-test`), so one's success never clears the other's refusals.

- **Channels**: Add channels (the card's form: links one a line, Post their alerts in, Ping for these; greyed, with a
  line saying so, while the server follows 25, and "There's room for 3 more." while fewer than a form's 10 fit), and a
  table of the server's own channels (status, last alert, where each posts, whom it pings, platform), what needs a look
  first, then who is live, then by name (Twitch and YouTube together); paged, searched and filtered. A row opens its
  window: what needs a look, where it posts and whom it pings, its own channel, own ping role and message (the field
  starts with the line its alerts use, the server's when it has none; saved unchanged, it keeps following the server's)
  with a live preview of the next alert, the last alert as Discord shows it, and a Remove channel section at the end.
  The kit pins a window's trailing Buttons as its footer (window.tsx) and never a Form's Save, so Remove sits in a
  titled Section: pinned, it would be the window's one fixed action. (Not a fold: the screenshot spec can't press a
  Button inside one.)
- **Members**: how members link theirs (or that they can't, while Members link their own is off), and their linked
  channels (posting, held back and why: "Held back: not about the topic", blocked), held ones first. No Posts in: a
  member's always post in the Members' alerts channel. A row opens its window: why it was held back and what to change
  in Settings, the held stream's title (only one the AI checked: a topic hold; a role or 18+ hold says "Title not
  shown. The bot didn't check it."), who it is, and Remove and block. A
  blocked one says when they can link it again (90 days after, `BLOCK_MS`, when the daily sweep deletes the row) and
  that Add channels posts it sooner, as one of the server's.
- **History**: each go-live, end, video, held-back stream (with its game, and its title only for a topic hold),
  failed post, rename and Twitch "can't find it", newest first, from the log below.
- **Settings**: every server setting of the module (two forms: alerts, and members' channels with the member
  settings shown only while Members link their own is on), a live preview of the Live message, Make a ping role and
  Test alert. Who may link their own is shown, not changed (the page's role picker never offers a role Discord
  manages, and Twitch Subscriber or Server Booster is a right pick there): it changes with /settings in Discord, and
  `streams_settings`' closed input has no such field, so a call carrying it is refused. Who gets pinged is A role or
  No role (the Ping role picker shows for A role; `pingMode`, not a setting), with a line saying how many channels
  have their own ping role, which it doesn't change. Bot-wide switches (config.ts) aren't here: the owner changes them
  through camel-builder.

Everything is read from the shared store (`ctx.shared`), filtered by the page's server: `streams_channels` holds every
server's rows, so a handler never uses `rowsFor`, `anyFollow`, `followedKeys`, `staleLive` or `knownName`. A row id is
`platform:key` (`twitch:sam_plays`, `youtube:UC…`); one that isn't this server's reads "That channel isn't on the list
any more.", as one that never existed. Data handlers make no Discord call (`core.problems` gives each problem's channel
as an id, which the page names; without an alerts channel only a line about the members' own channel offers Test
alert, as only a read could name the system channel the test posts in). Names, titles and games are Twitch's and
YouTube's words: cleaned of control and bidi characters, Discord markup and long ids, and cut. Avatars aren't sent (a
page shows only Discord's pictures).

Camel's app rules (`docs/operations/camel-app-rules.md`) don't touch this module: it sends no DM and kicks or bans
nobody (alerts, the test and the panel are channel posts, and Notify me and Make a ping role are role changes).

**The log** (`history.ts`): one shared kv entry per thing that happened in a server, `streams:log:<guild>:<inverted
time>:<kind>:<platform>:<key>`, so a list by prefix is newest first. Kinds: `live` (the alert posted), `ended` (with its
length), `video`, `held` (a member's stream, why, its game, and its title only when the AI checked it and held it for
the topic: a role or 18+ hold comes before that check), `failed` (a post
refused, with core.post's problem; a server's part that threw logs nothing, as it may have thrown after the post, and
its writes are undone: its core problem says it), `gone` and `back` (the daily Twitch check: one SQL statement writes
every server's entry), `renamed`. Written beside the code that does each, inside that server's transaction. The shared
daily sweep (a one-database bot's only sweep; never each server's, and neither is the rest of the daily work, which is
all bot-wide: the Twitch and YouTube checks, blocked rows, old codes) keeps each server's newest 500 and nothing older
than 30 days (two SQL statements on the kv table), last in the sweep and in its own savepoint, so a failure there
undoes only the cut. A failed post's entry is also how a channel's own trouble is known: core keeps one problem per
purpose, and a success anywhere clears it. That trouble ends with the channel's next alert, when it no longer posts in
the channel that refused (its own or the alerts channel was changed), or when a Test alert posted in that channel after
it: `streams:tested:<guild>` (history.ts) keeps when a test last posted in each channel, written by runTest for the card
and the page.

Data (read-only; a field that doesn't apply is left out, never null):

- `streams_overview`: no args. `own own_max own_hint members members_max members_hint live held`, `own_trouble` (the
  server's own channels with a problem: the Channels tab's count and the "Channels with a problem" tile's; channels that
  share a notice line count apart, as their rows do),
  `notices` (`id line channel_id? can_test?`: core's problems by purpose first, then the channels', six of those at
  most and then "And n more in Channels."; `can_test` where a test posts in that line's channel and clears it),
  `twitch_on member_adds can_make_role full`, `ping_mode` (role, none), `role_line`, `own_ping_line`, `panel_line`
  (while members link their own), `room_line`, `members_line`, `live_now` (`id name detail title? game? started_at
  live_line alert_channel? alert_id?`), and `settings` (each setting's value under its key; the forms' defaults).
- `streams_channels`: `scope` (server, members), `q`, `show` (server: all, twitch, youtube, trouble; members: all,
  held, blocked), `page`, `limit` (50 at most). `rows` and `total`. Each row: `id key name platform platform_name
  handle_line status status_tone`, and as they apply `post_channel ping_role last_at trouble_line live alert_channel
  alert_id title game last_title message_hint`; a member's also `member member_id held_line held_title blocked_line
  blocked` (`member` is the id the table names with `format="user"`; `member_id` stays the id).
- `streams_history`: `q`, `show` (all, lives, videos, held, problems), `page`, `limit`. Rows `id at kind tag tone name
  detail line title? channel_id? alert_channel? alert_id?`.
- `streams_preview`: `id`, and the forms' fields. With `id`: `found`, the row's own `post_channel ping_role` and
  `message` (its own, else the server's line: the window form's defaults), `message_hint trouble_line`, `preview` (the
  next alert, built by `liveAlert` or `videoPost` with the form's values: with any of them, a field the form left out
  is cleared), `last` (a Twitch row's alert as it stands) and `last_line`. Without `id`:
  the Settings form's sample live alert (`pingMode` none pings nobody). A foreign id is `{ found: false }`.

Methods (all `needs` Manage Server; done words in `{ done }`, refusals in `PAGE`'s words):

- `streams_add`: `links`, `streams_where`, `streams_ping`. The card's Add channels (`addMany` in setup.ts). Nothing
  added is refused with each line's reason, as the card says them, except once an outside lookup was counted: then
  it's the done words, as a refusal would undo the count (Add channels' lookups, above).
- `streams_edit`: `id`, `streams_where`, `streams_ping`, `message`. New, with no card: one channel's own place,
  ping role and message (300 characters; `{ping} {name} {platform} {title} {game}`, or for YouTube `{title} {url}`). A
  field left out is cleared (the alerts channel, the server's ping role, the server's message), and a message that is
  the server's line is saved as none. Not on a member's channel.
- `streams_remove`: `id`. The card's Remove a channel: a member's channel stays blocked for them.
- `streams_run`: `action` test (the card's Test alert, 10 seconds apart a person) or make_role (Make a ping role;
  refused while the role it made is still in the server, and when the server's roles can't be read, so it never makes
  a second one; a role Discord or camel won't make is refused by cause: busy, the server not allowing roles, the bot's
  role limit, Manage Roles. The card's Make a ping role does the same, in its own voice, never with Discord's or
  camel's words). A test that didn't post is
  answered in done words (what failed, where to fix it), never refused: a refusal would undo the wait, core.post's
  count of refusals and the test's problem, and what a good members' post cleared. Only the wait is refused. A good
  test clears what it proved: the live problem (and the members', when they post in the alerts channel), when it's
  about that channel or none, and each channel's trouble in it; its words count the Needs a look lines it cleared.
- `streams_settings`: `part` (alerts, members) and that form's fields. What /settings does: each value checked as
  /settings checks it (`core.checkSetting`, and `core.checkSettingIn` for a channel or role), `core.setSetting` for each
  one that changed, then `onSettingsChanged` (the
  module's `settingsChanged`). An emptied text is its default, an emptied channel or role none. `pingMode` none saves
  no ping role, and role without one is refused. Shorts on in an others' server past others' half is refused. The
  member settings stay as they are while Members link their own is off.

Every channel and role a method takes is checked by the method to be this server's (rulings, A as changed for
character's security finding): the page API checks a picker's value only where the bot's page declares that Field, and
a bot can have these methods without the page (an update never adds one; an owner can delete it). Settings use
`core.checkSettingIn`; Add and Edit check `streams_where` against the Alerts channel setting and `streams_ping` against
the Ping role (`core.checkSettingIn`: an id the setting holds, or the row already had, costs no read; a new one, one
listing). So @everyone, a role a bot or app manages, and another server's channel or role are refused.

Picker, duration and other checked field names start with `streams_` (one type per field name across a bot's pages).
With `NOTIFY_ME` off the bot asks for no Manage Roles and the page still works (core 6 reads the presser's own
permissions with no flag), and Make a ping role says to pick a Ping role instead.

Safe to change: the page's layout and fixed words (keep each true for every row it shows on), which tabs show,
page sizes, and the words in `PAGE`. Not safe to change, as bots keep old copies of the page: a released handler's name,
args and fields (add-only), `needs` (only grows), `guild_id = ?` / the page's server on every read and write, data
handlers making no write and no Discord call, the log's key shape (readers list by its prefix).

## Not offered yet

The catalog entry is `"offered": false`: the builder doesn't offer it, and `create_bot` and `use_template` refuse it.
Its suite is `tests/templates-streams.test.ts`, with Twitch and camel's feeds answered by the fakes in
`tests/templates-streams-rig.ts` (nothing reaches the network). Remove the flag when it is reviewed.
