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
  feed is the failure check (camel says nothing when a feed fails): after two days failing, each server following the
  channel sees "YouTube hasn't answered about X for a day. I'll keep trying.", and an uploads feed switches to the
  channel feed. camel's first poll of the new watch is silent, so nothing old posts.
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
  100 an owner** (shared with any other module's feeds; a channel is 1 feed, or 2 while a server wants its Shorts), a
  poll every **5 to 15 minutes**, up to **10 new items a poll**, seen items kept 30 days, failures backed off to 6
  hours, and `ctx.feeds.read` cached **5 minutes** at **30 reads an owner a minute**.
- **The optional `YOUTUBE_KEY`** (a free YouTube Data API key, the bot owner's, in `ctx.secrets`, so the bot only ever
  holds a stand-in) resolves `@name` and `youtube.com/@name`: `channels.list?forHandle`, 1 unit of the key's 10,000 a
  day. Without it, Add channels asks for the channel's ID (YouTube's Share channel → Copy channel ID). A key YouTube
  refuses (400/401/403) answers "The YouTube API key on this bot's page was refused"; the owner replaces it, and the
  channel ID works meanwhile.
- **Per event**: 30 seconds and 1,000 platform calls (core keeps 100 back). The fan-out posts in 10 servers in the
  event; the sweep's loops stop with 150 to 300 calls left and go on in the next hour's or next day's sweep.
- **What a member's link costs**: 1 Twitch read at Check (capped at 20 codes a server an hour, 60 seconds a member),
  and one `ctx.decide` call per members' go-live (about 0.3 s and about $0.00001; it has its own $0.25 a day first,
  then the bot's AI budget). Out of budget, busy, or no answer: the alert posts without the title, the topic check
  passes, and the log says which. Alerts never wait for the AI.
- **Size**: the module's own code is **81.3 KB** (83,222 bytes) bundled with every core helper, against the tier-3 target of 45 KB and
  the 135 KB ceiling (streams.md section 14 says what to cut first: the topic check, `YOUTUBE_KEY` @names, Shorts,
  members' channels).

## What a server owner has to do

1. Invite the bot with **Manage Roles** (Notify me, Make a ping role) and the usual send permissions. Its role must sit
   above the ping role, or Notify me refuses and says so.
2. `/stream setup` in the channel alerts should go to, then **Make a ping role** (the only way members get the role
   with 🔔 Notify me; a role picked by hand is pinged only. Either must allow anyone to @mention it), and **Test
   alert**.
3. **Add channels**: `twitch.tv/sam`, `youtube.com/channel/UC…`, `@samplays` with a key, one a line, 10 a form. Each may
   post somewhere else and ping its own role.
4. In an announcement channel, press **Publish** on an alert: bots can't crosspost.
5. For members' own channels: turn on **Members link their own**, pick who may (a Streamer role), their channel and
   topic, then **Post the panel**.
6. Nothing to host, no webhooks to add, no keys unless the owner wants YouTube `@name`s.

## Where to change what

- **Text, numbers, switches**: `config.ts` (switches and timings), `settings.ts` (the /settings labels and defaults),
  `views.ts` (the alert, ended card, video post, setup card, list, panel, member cards).
- **Twitch**: `live.ts` (`onTwitch`, the fan-out's per-server part, `goLive`, `goOffline`, `refreshAlert`,
  `liveSafetyNet`, `dailyTwitch`), `deliver.ts` (fan-out, timers, FEATURED's rows, `systemChannel`).
- **YouTube**: `youtube.ts` (`onFeed`, `postVideo`, the watch and its fallback, the daily check, `channelOfHandle`,
  and `leftServer`, which lets go of what a server that removed the bot followed).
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
`streams:proofs:<guild>` (codes started this hour), `streams:seeded:<guild>` (FEATURED's rows made). The daily sweep
deletes old codes and blocked rows, unwatches a feed no row wants any more (a removal or switch whose unwatch failed),
and forgets a feed state only once camel watches none of its URLs.

## Not offered yet

The catalog entry is `"offered": false`: the builder doesn't offer it, and `create_bot` and `use_template` refuse it.
Its suite is `tests/templates-streams.test.ts`, with Twitch and camel's feeds answered by the fakes in
`tests/templates-streams-rig.ts` (nothing reaches the network). Remove the flag when it is reviewed.
