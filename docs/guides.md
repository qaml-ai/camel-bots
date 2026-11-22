# Guides only read_guide gives

Sections here are guide text no prompt includes; src/api/guides.ts says which topic each belongs to.

## Messages
<!-- index: messages: before writing or changing a `message` handler -->

- A bot hears ordinary messages only with a `message` handler; slash commands, buttons and forms come without one.
- In its channels (and their threads) it gets **every** message, not just those for it. A bot that should answer only
  when addressed sets `messageEvents: "addressed"`: only those come (`mentionsBot`: its mention, name or prefix, a
  reply to it, a DM), and the rest cost nothing. Answering everything (a filter, a counter, XP, a chat bot for the
  whole channel) is the exception: say why in `NOTES.md`; one that answers skips `event.message.forOtherBot`.
- Other bots' messages (and webhooks') arrive only with `hearBots: true` in the manifest (`"camel"`: camel bots'
  only), with `event.message.fromBot` set (`camelBot`, the camel bot's id; `depth`); never the bot's own. Use it for
  bots that work together (a game master and a dice bot) or react to another app's posts; skip what it shouldn't
  answer (`if (event.message.fromBot && !event.message.mentionsBot) return;`). Camel stops loops itself: no bot's
  message of depth 3 or more is delivered (a person, A, B, A: B doesn't hear A's last), and past 20 bots' messages a
  minute in a channel or 6 from one bot to another, bots' messages there pause 5 minutes (a line in the bot's logs).
  Each is an event on the bot's budget. Preview: `kind: "message", content: "hello", as: "pip"` (another camel bot;
  `depth`); outcome `not_delivered` if live wouldn't deliver it.
- A voice message's `content` is "" with one `voice` attachment.
- **DMs with the camel app** (one chat: camel-builder and every camel bot): people's DMs reach a bot only with
  `dmChat: true` (needs a message handler). They talk to one at a time, camel-builder until they press **Talk to
  mochi** on its newest DM message or **Chat in DMs** on its server message; a reply to its message reaches it
  once. A DM camel holds to ask who it's for arrives later than written. Set it for one-to-one chat, not reminders.
  Each DM message starts with `-# mochi` (no dmChat: `· can't read replies`): content cut to fit with "…", a layout has
  one component less; camel's button takes a row (use 4). Bots that answered DMs in the 30 days before dmChat came
  have it on until set. Own app: none of this.
- On an own app without Message Content, a preview message not mentioning the bot arrives blank.
- **All channels**: every channel and thread its app can view in a server, voice channels' text chat and channels
  made later too; ones its role can't view stay unheard. It reads every message there (AI on them costs its budget),
  so it answers only what it must (`messageEvents`, `forOtherBot`). **An own-app bot starts in
  All channels in each server that adds its app** (its invite link) unless it has channels there, so it works there
  with no setup; channels picked there replace that. Else only when the person asks (a moderation bot, a logger;
  Manage Server): own app, `add_all_channels` (they approve a card); camel app, `request_install` with `allChannels`;
  or the bot's page, or `/camel add bot:<name> all_channels:True`. It replaces the bot's channels there; channels
  added later change nothing. Back to some channels: `uninstall` with `channel` "all" (it leaves the server, an own
  app's until its app is added again), then add the channels.
- In `preview`, a message is one in its channel, addressing the bot when it starts with its name ("mochi, roll") or
  `replyTo` one of its messages. Preview one not for it too, and see it stay quiet.

## Messages and mentions

`ctx.reply`, `ctx.discord.send` and `ctx.discord.edit` take a string, content with embeds/components, or a layout.
Select role pings with `pingRoles: [roleId]` and `<@&roleId>` in the content or layout text:

```ts
await ctx.discord.send(channel, { content: `<@&${roleId}> An alert needs your attention.`, pingRoles: [roleId] });
```

No capability needed; at most 10 Discord role ids. Duplicates are dropped; invalid values fail validation. Only
listed roles may ping; other role mentions still show. Users ping as before. Discord checks the role's
`mentionable` setting and app permissions. Personas keep only mentionable roles in that server; if roles cannot
be read, all role pings are dropped. The server's @everyone role id is always excluded. Without the list, personas
ping users only. DMs never ping roles. Commands and components support it; edits accept it but never ping again.

`mentionRoles: true` keeps bot-wide role pings for app messages, even with `pingRoles`; leave it off for selected
pings. @everyone/@here need `mentionEveryone: true` (3 messages/channel/hour); personas never ping them.

`ctx.discord.getRole(guild, role)` returns `{ id, name, mentionable }`, or null if absent, with no capability.
`undefined` guild means the event's server, or the bot's only one. `listRoles(guild)` needs `roles` or `moderation`.

## Owner DMs

`ctx.discord.dm(user, message, options?)` needs `messages`, except a Chat in DMs click or a server owner.
Pass `{ guild }` from a timer; otherwise it uses the event's server. The bot must be in that server.
Without `messages`, owner DMs are limited to one per bot and owner every 10 minutes, across restarts; the cooldown
throws a clear error. DMs still use the ordinary DM limit and must reach a member of the bot's servers.

## Previews
<!-- index: drafts: open_bot, check, save, preview kinds/options, preview_data, logs, versions -->

Send only fields for the event you are testing. A preview runs the handler and records its actions; it does not
open a Discord screen. Read the bot's manifest and previous preview actions for names and ids.

- Message: `{kind: "message", content: "hello"}`. A message not for the bot still needs ordinary text, not an empty
  string. A file-only message needs `attachments`. Another bot: `as: "pip"`, only with `kind: "message"` and hearBots.
- Command: `{kind: "command", command: "settings", options: {role: "Moderator"}}`. Use the manifest name without `/`.
  Omit `as` to run as the owner; Alex and Sam have no permissions, so use them only for member paths or permission checks.
- Button/select: `{kind: "interaction", customId: "ticket:open", messageId: "<id from actions>"}`; selects also need
  `values`. Copy the customId and message id from the previous actions. Omit `fields`, `selected`, `checked`, `modal`.
- Command form: `{kind: "interaction", customId: "apply", fields: {reason: "test"}}`. Submit required text values in
  `fields`, select arrays in `selected`, booleans in `checked`, using the manifest's field ids. Never send empty maps
  to see a form open. A button's form also needs `modal` (manifest name), and its button's customId and messageId.
- Test-server names: people `you`, `alex`, `sam`; roles `Moderator`, `Member`, or roles the bot made; channels `try`,
  `general`. Use these names or Discord ids in options/selects, never invented roles like Staff.
- Schedule: use a name listed by `preview_transcript`; first run the code that sets a dynamic alarm. An alarm fires
  once, so set it again before testing it again. Say when you fired one by hand.
- A refusal says which input is missing: correct it before trying again; never repeat the same invalid call.

## Deciding with ctx.decide: moderation, classifying, routing
<!-- index: ai: before using ctx.ai, .decide, .transcribe, .images or .fetch -->

Any decision with a typed answer (moderate, classify, route, triage, score) is `ctx.decide`, not `ctx.ai`: about 0.3 s,
a fraction of a cent, calibrated probabilities instead of free text a model can make up. Ask all of a message's
questions in one call and act on thresholds; use `ctx.ai` only when someone needs an explanation written.

The shapes exactly (types `Questions`, `DecisionAnswer`, `DecisionResult` in `read_sdk_reference`):

```ts
// One state: up to 32 questions by id. A state is text or JSON, 64,000 characters at most.
ctx.decide({ state: "text or JSON", questions: {
  spam: { type: "noul", instructions: "It is spam.", criteria: { true: "ads, scams", false: "normal chat" } }, // criteria optional
  topic: { type: "choice", instructions: "Its topic.", criteria: { billing: "payments", bug: "", other: "" } }, // 2-255 options
  urgency: { type: "score", instructions: "How urgent.", criteria: ["low", "medium", "high"] }, // 2-10 levels, lowest first
} });
// → { answers: {
//   spam: { type: "noul", noul: 0.97 },  // the probability it is true
//   topic: { type: "choice", choice: "bug", confidence: 0.8, probabilities: { billing: 0.1, bug: 0.8, other: 0.1 } },
//   urgency: { type: "score", score: 1.4, confidence: 0.6, probabilities: [0.1, 0.4, 0.5] } } } // score: expected level, 0 = first
// Up to 100 states, answered in parallel, in order; one failing doesn't fail the others (and isn't billed):
ctx.decide({ items: [{ state: "first", questions: RULES }, { state: "second", questions: RULES }] });
// → { results: [{ answers: { … as above } }, { error: { message: "…" } }] }
```

- A moderation bot is `ctx.decide` on each message with one `noul` question per rule (toxic, spam, scam links) and
  `messages: true` in its manifest: delete above a threshold, and post to a mod-log channel for the middle.
- A moderation bot starts from the `moderation` template (`use_template`), and changes its rules to fit.
- Thresholds (delete above 0.9, flag 0.5 to 0.9) are a start: a preview's logs show each answer's probabilities
  (`camel: ctx.decide …`), so try clean and bad messages and tune them; make them a setting when the person asks.
- `{ items }` is for a backlog (`fetchMessages`): check each result's `error` before its `answers`.
- `choice` routes (a ticket's team, a question's topic); `score` rates (urgency, quality). `ctx.decide` uses its own
  daily allowance first ($0.25 per bot per UTC day by default), then the bot's AI budget. Previews use camel-builder's budget.
  When today's AI budget is used up, errors from `ctx.ai`, `ctx.decide`, `ctx.transcribe`, `ctx.images.generate`
  and `ctx.agent().send` have `error.limit === "day"`. Agent events keep `error.code === "budget"`;
  `error.limit` distinguishes `"day"` from the turn's own `"turn"` limit. With a partial answer,
  `stopped === "budget"` has the same distinction in `stoppedBy`. Older platforms may omit these fields.
- Cards, banners, charts: use `ctx.images.renderSvg(svg, { width?, height?, background?, name? })` (or `encodePng({ width, height, rgba, name? })`) — fast, free PNGs, not JS PNG encoders or `generate`. Inline images as `data:image/png;base64,...` (no external URLs/DOCTYPE; max 256 KiB, 2048px, 16/event).

## Limits
<!-- index: limits: before saying it can't: camel-bots and Discord limits, API keys -->

Before telling someone a bot can't do something, check `read_sdk_reference`: what bots can do grows every week. Discord
lets bots do nearly anything a moderator can, so most gaps are camel-bots', not Discord's: say "camel-bots can't do that
yet", offer the nearest thing it can, and send `report_issue` (feedback) when they want it. Never say Discord forbids it.

camel-bots' own limits (Discord allows these):
- No YouTube, Spotify or SoundCloud in voice (pages, not audio files; no DRM workarounds). A bot plays MP3, Ogg Opus
  or WAV files and links the owner has rights to (`playAudio`, `read_guide` voice), says set words, and talks with
  people as a voice character (`speak`).
- No emojis or stickers to make; no presence from code (the camel app's status is shared; an own app's is
  `update_app_profile`'s: no rotating status). User installs only on own apps (`userInstall`, answering only), no web
  dashboards. A file's link lasts about a day: keep what matters as text.
- `listMembers` and member joins need `members: true`, which the camel app has only while Discord allows: count with
  `getServer` instead.

Asked for one of these, answer once, in two lines: camel-bots can't do it yet, and the nearest thing it can, built if
they want it. Asked again, don't explain again: offer `report_issue` (feedback) so the team counts it.
- Music from YouTube or Spotify: a `/play` that plays audio files they upload or link (`playAudio`), or posts the
  song's link with buttons and a queue kept in `ctx.sql`.

Discord's own (say so): 25 options a command and 25 choices an option; 2,000 characters a message; 5 rows of components;
bulk deletes only of messages under 14 days old; no action on the server's owner or anyone whose role is above the bot's;
a DM fails when the member turned DMs off.

Camel's app only: DMs to the owner, the server owner (once per 10 minutes) and people who used the bot in 7 days;
20 an hour, 100 a day, no server invites; 10 kicks or bans an hour, 30 a day. Own apps: none.

Often wrongly refused, but possible: deleting anyone's messages and purges (`messages: true`), a
button opening a form (`modal`), reaction roles, nicknames and timeouts, member counts, boosts and the server's info
(`getServer`), member lists and joins (`members: true`), avatars (`user.avatar`), invite tracking (`invites`), the audit
log and anti-nuke (`audit`), voice joins and leaves (`voice`), categories and voice channels, up to 100 commands in
groups, private channels and threads (tickets), reading history, a bot's own name, picture and banner in its servers
(`set_bot_profile`) and an own app's (`set_app_pictures`), re-posting a member's video or file (`ctx.fetch` its `url`, 20
MiB), reading a file's bytes and a picture's size (`ctx.files`).

## Server, voice, boosts, invites and the audit log
<!-- index: moderation: before kicks, bans, timeouts, roles, reactions, members, purges, boosts, invites, audit log -->

`ctx.discord.botRole(guild?)` gives the app's highest role as `{ id, name, position }`, or null for only @everyone.
It needs `roles` or `moderation` and uses the same read budget as `listRoles`. Shared-app bots are one Discord user.
Compare with `listRoles` and `fetchMember` before moderating. On Camel's app, DMs and kicks are capped (`read_guide` limits).

- `ctx.discord.getServer(g?)`: name, icon, owner, `members`, `online`, `boosts`, `level`; needs nothing.
  `listMembers(g?, { limit: 1000, after })` pages members: `members: true` (Server Members; it throws without it).
- `members: true` needs no `member` handler (it unlocks `listMembers` too).
- `listChannels(g?)`; `memberPermissions(g, user, ch?)` (all for admins); `leaveServer(g)`; `moveMember(g, user,
  voiceCh | null)` with `moveMembers: true`.
- `voice: true` and a `voice` handler: `event.action` join, leave or move, `event.channel` (null on a leave),
  `event.from`. For voice time, a join for someone already in voice is nothing new (it can repeat after a restart).
- `boosts: true` and a `boost` handler, from Discord's boost message (the server's system channel must post them):
  `event.boost.count`, `event.boost.level`; `ctx.reply` answers that message. Discord sends no boost removals.
- `invites: true` (Manage Server): `listInvites(g?)` gives code, inviter, uses. Who invited a joiner (`members`): list
  the invites on the join and compare uses with what you stored; the one that went up.
- `audit: true` (View Audit Log): an `audit` handler (`event.entry.action`: channelDelete, roleDelete, ban, kick,
  webhookCreate, …; `entry.user` who did it, `entry.target` what) and `fetchAuditLog(g?, { action, user, limit })`.
  Anti-nuke: count deletes and bans per `entry.user` in a minute, then act (`moderation`, `roles`). camel bots' own
  actions show the camel app as the user.
- `createChannel({ type: "category" | "voice" | "stage" | "announcement" | "forum" })` (text by default; `category: id`
  puts it under one).
- Previews: kinds `voice` (`action` join, leave or move), `boost` and `audit` (`auditAction`; `as`: who).

## Adding people to servers
<!-- index: join-servers: before adding consenting people to servers: authorize links, join buttons; own apps only -->

- A bot under its own app can add people to its servers once they allow it (`joinServers: true`): a "join our
  server" button, a verification gate that adds the verified to a second server, a hub that adds members to a
  partner server. Never on the camel app: offer an own app (`request_bot_token`).
- It needs the app's client secret and camel's redirect, as one-screen Add to Discord does (`request_client_secret`;
  the redirect the card names). Without them `authorizeLink` throws saying which is missing.
- `const { url } = await ctx.discord.authorizeLink({ data: guild })` gives a link to Discord's screen (30 minutes):
  send it in a link button (`url`); a `userInstall` command may send it anywhere. When they allow it, the bot's `authorized` handler runs with `event.user` and
  `event.data`; no `ctx.reply` there: DM them or post in one of its channels.
- `await ctx.discord.addToServer(guild, userId, { roles })` adds them (`added` false: they were in already), only to a
  server the bot is in, and only someone who authorized this bot. 10 a minute; past 50 in 10 minutes camel stops it
  for 30 minutes (its limit against pulling people in en masse). Their authorization lasts while they use it (30 days
  unused, it goes): when it throws that they removed it or never gave it, send a new link.
- Only people who chose to, into servers they were told about: the button says which server. Never mass-add a member
  list, never re-add people who left. Preview: kind `authorized` (`content`: the data, `as`: who); addToServer is
  recorded there, never done.

## Roblox
<!-- index: roblox: Roblox verification, ranks, groups, games, ER:LC -->

- Roblox bots (verification, group ranks, roleplay departments, game stats) use `ctx.roblox`, never `ctx.fetch` to
  roblox.com or a proxy (roproxy): every bot shares camel's addresses and Roblox limits each, so hand-made calls fail
  when busy. ctx.roblox caches and waits out the limit; a read that still can't throws "try again in N s": say so.
- Reads (ids are numbers, null when none): `user(id | "username")` (`name`, `displayName`, `description`, `created`,
  `banned`), `users(ids)` (100 at once), `avatar(id, { type: "headshot" | "bust" | "full", size })` (a PNG URL for a
  thumbnail), `groups(id)` (each `{ group, role: { name, rank } }`), `rank(id, groupId)` (their role or null),
  `group(id)` (with `roles`), `game(universeId)` or `game(placeId, { place: true })` (`playing`, `visits`).
- Verify with camel's link page, never a code the bot checks itself: `const link = await ctx.roblox.linked(event.user)`
  is the Roblox account they linked (`id`, `name`, `displayName`), or null. When null, reply (ephemeral) with a link
  button to `await ctx.roblox.linkUrl()` ("Link Roblox") and a "Done" button that checks again. They sign in with
  Discord and Roblox there once, for every camel bot, and can unlink there. Then give the verified role, set the
  nickname (`moderation`), or sync group ranks to roles. Previews: everyone is linked to Roblox's account (id 1).
- `linked` answers for the event's person or members of the bot's servers. A rank sync (a schedule) pages members
  (`members: true`, `listMembers`), reads `linked` and `rank` for each, and changes roles only when they differ.
- Rank changes in a group: `robloxRanks: true` and `await ctx.roblox.setRank(groupId, robloxUserId, "Officer" | 100,
  { reason })` (`guild` when the event has none). The group's owner makes an Open Cloud API key at create.roblox.com
  (Creations, the group, Open Cloud, API keys: group:write, for that group) and adds it as the bot's secret
  ROBLOX_API_KEY (another name: `{ secret: "NAME" }`). Ask them for it (`request_bot_secret`); never in chat. It
  can't give rank 0 or 255, or roles above the key owner's. 120 a minute; past 60 in 10 minutes camel stops it for 30
  minutes. `changed` false: they had it. Promote only on a staff command (`requires`) or a rule they asked for.
- ER:LC (PRC's private server API): `const server = ctx.roblox.erlc()`, the key in the bot's secret ERLC_SERVER_KEY
  (`request_bot_secret`; they copy it from the private server's settings, ER:LC API). `server()`, `players()`,
  `queue()`, `staff()`, `vehicles()`, `logs()`, `joinLogs()`, `killLogs()`, `commandLogs()`, `modCalls()`. Never
  `ctx.fetch` to api.policeroleplay.community or api.erlc.gg.
- New log entries (joins, kills, commands, mod calls, 911 calls): `erlc: { events: ["join", "leave"] }` and an `erlc`
  handler (`event.entries`), not a schedule that polls and dedupes. Preview: kind `erlc` (`content` ":h hi" a command,
  else `action` join or leave).
- `server.command(":h Shift starting", { reason })` needs `erlcCommands: true`: 1 per 5 s per server; kicks and bans
  count toward camel's runaway limit. Only on a staff command (`requires`) or a rule they asked for.
- Other roleplay APIs (Melonly's) stay on `ctx.fetch` with the person's key in a secret.

## Twitch alerts
<!-- index: twitch: before a Twitch bot: go-live alerts, reads -->

- Go-live alerts come from camel's own Twitch app: no Twitch keys (don't ask for a Client-ID or secret), no
  `ctx.fetch` to Twitch, no polling. The manifest's `twitch: { channels: ["shroud"], events: ["online", "offline"] }`
  (`online` alone by default) and a `twitch` handler: it runs seconds after a stream starts, once per bot.
- Streamers picked in Discord: `twitch: {}` and commands calling `ctx.twitch.follow(login)` (a login or twitch.tv
  link; throws for a channel Twitch doesn't have; `followed` false when it had it) and `unfollow`; `following()` lists
  them, `status` "pending" for about a minute. 100 channels a bot (the manifest's too), 300 across a person's bots.
- No server, channel or person, and `ctx.reply` throws: keep where each server wants alerts (and a role to ping) in
  `ctx.sql` (a `/twitch setup` command), then `ctx.discord.send(channel, ...)` in each. `event.action`;
  `event.streamer`: `login`, `name`, `url`, `avatar`; online, `event.stream`: `title`, `game`, `thumbnail`
  (1280x720), `startedAt`, `type` ("live"; else a rerun or premiere). `title` and `game` are absent when Twitch was
  slow: then `ctx.twitch.stream(login)`.
- The post: a layout (or embed) with the title, game, `stream.thumbnail` as its picture and a link button to
  `streamer.url`. Ping a selected role with the message's `pingRoles: [roleId]` and `<@&roleId>` in its text (no
  capability needed; personas support mentionable roles too). `mentionRoles: true` keeps bot-wide role pings;
  @everyone still needs `mentionEveryone: true`. Offline: edit the live
  post (keep its id) or say nothing. Twitch can repeat a go-live after a short drop: skip one within 10 minutes.
- Reads (cached; 60 calls to Twitch a minute a bot): `ctx.twitch.channel(login)` (who, title, game, live or not),
  `stream(login)` (null when offline; viewers), `clips(login, { days, limit })` (most viewed), `videos(login,
  { type, limit })` (newest; "archive" is past broadcasts).
- Preview: kind `twitch` (`content` the login, the manifest's first by default; `action` online or offline): a
  made-up go-live, no Twitch needed. Follows there are noted, never made; reads are real.

## Tickets
<!-- index: channels: before threads/channels (tickets), history, page commands -->

A ticket is a private thread in the bot's channel (`createThread`; one asked for in a thread is made in its
channel) or a private channel (`createChannel` with `members`, `roles`, `permissions`);
`editThread(id, { archived, locked })` closes a thread. With `roles: true` too, `addMember`, `removeMember` and
`setPermissions` change a made channel's people later.

- A channel or thread the bot made is its own, like one it is added to: every message there (and in its threads)
  reaches its `message` handler. That is how a ticket reads plain messages.
- Make a ticket one way, once: a private channel (`createChannel`) or a private thread (`createThread`); both hear
  everything. Don't switch between them.

## Commands and forms a page sets

- A dashboard action (a `ui.methods` handler run by a server manager or the owner) can set that server's own slash
  commands and Discord forms: people make `/rules` on the page, and ticket questions edited on the page show as a
  Discord form before the ticket opens.
- `await ctx.discord.setServerCommands([{ name: "rules", description: "Read the rules", ephemeral: true }])` replaces
  this server's commands and returns how people type each: `/mochi rules` on Camel's app, `/rules` on the bot's own
  app. At most 10, no options; a name can't be one of the manifest's. `form: "apply"` opens that form instead;
  its submit's `customId` is `"/" + name` (no `message`).
- They reach `command` like any other: `event.name` is "rules". Keep each one's reply in your own table by server and
  name, and answer from it.
- `await ctx.discord.setServerForms({ "ticket-support": { title: "Support", fields: [...] } })` replaces this server's
  forms (at most 10, the manifest's form shape). Buttons and selects open one with `modal: "ticket-support"`; a name
  the manifest also has means this server's version, so name forms in code (`ticket-<id>`), never with words a
  manager typed. Set forms before what names them; a form a command opens stays until that command changes.
- Only in a method, always for `call.guild.id`. Save your rows, then call. An unchanged set costs nothing; at most 20
  changes an hour a server. Discord may say "This command is outdated" until people reload.
- The manifest's commands always win: a page command with one of their names, or past Discord's room, is left out.
  Own apps' page commands replace that server's commands made outside camelBots. Previews keep their own sets and send
  nothing to Discord.
- `<Modal of={bot.data("form", { id: row.id })} />` draws a form as Discord will; with `live` inside a Form it follows
  the typing, like `<Message live>`.
- Tickets: a panel's Window lists its categories (`opens="category"`); the category's Window edits its questions
  (a FieldList and a live Modal). Saving calls `setServerForms` with every category's form, `ticket-<id>`; the panel's
  buttons say `modal: "ticket-<id>"`, and the submit opens the channel with the answers.

## Outside APIs and their keys

- A key or token for another service (Stripe, Twitch, Gemini) is a secret of the bot's: `request_bot_secret` with
  its name (`STRIPE_KEY`) shows the person a card to its page, where they paste it. Never in the chat, the code,
  NOTES.md or the bot's data. 25 a bot.
  Give each secret its hosts (the API's hostname, such as api.stripe.com): ctx.fetch sends it only there, in headers or the URL; set inBody only if that API needs the key in the body.
  A shared bot's secrets work only once they have hosts.
- The code reads `ctx.secrets.STRIPE_KEY`: undefined until it's added, so check first and answer with what's
  missing ("STRIPE_KEY isn't set: its owner adds it on the bot's page"). It is a stand-in that only `ctx.fetch`
  turns into the key: put it in the URL or a header as it is (`authorization: "Bearer " + key`; Basic auth
  as `"Basic " + id + ":" + secret`, which ctx.fetch encodes). Logged, replied or stored, it shows the stand-in; it can't be hashed or
  signed except with ctx.crypto.hmac. A key the API echoes back is hidden from the bot.
- Previews use the same secrets: a test channel calls the real API. `list_bots` and `open_bot` give the names set.

## Forms from selects
<!-- index: replies: before rich replies: sends, edits, embeds, buttons, selects, forms, panels, files -->

- A select (`select`, `userSelect`, `roleSelect`, `channelSelect`) takes `modal: "<name>"` as a button does: choosing
  opens the form, and its submit is an interaction with the select's `customId`, the form's fields, and `values` (what
  was chosen). The customId, the form's name and the longest choice fit in about 90 characters.
- Preview it as an interaction with `customId`, `modal`, `values` and `fields`.
- Buttons, selects and form submits carry `event.permissions`: the presser's channel permissions by name, all for
  the owner or an Administrator, absent in DMs. Check these before a restricted action; no lookup or manifest flag.

## Chat in DMs

- A bot with `dmChat: true` gets a **Chat in DMs** button on its server messages that start a chat (its greeting, a
  scene, a help panel) unless the person says not to: `{ type: "button", dm: true }` in a row (`label` "Chat in DMs"
  and `customId` "dm" when left out; keep that label unless asked; never a url or modal). A click opens the person's
  DM with the camel app talking to the bot and tells them "Check your DMs". Then it is an interaction with
  `dmOpened: true`: greet them in the DM, picking up what they were doing, with `ctx.discord.dm(event.user.id, …)`
  (no `messages: true` needed for them; `ctx.reply` answers in the server). No handler needed for the button to work.
  DMs closed: camel tells them how to open them; the bot gets nothing. On an own app it is a plain button (a warning
  in the logs). Preview a click with its `customId` and the `messageId` the preview showed it on: it has `dmOpened`.

## User installs

- On its own app, a command with `userInstall: true` can be added to people's own accounts ("Add to my apps" on the
  app's profile or its install link): they use it in any server, even one the app isn't in, and in DMs and group DMs.
  camel turns the app's user install on when a release has one (a Custom URL install link stays the owner's).
- Run that way, `event.context` is "user" (and on a click of a button on its answer): the bot can only answer it,
  with `ctx.reply`, or edit or delete the message its button is on. Every other `ctx.discord` call is refused: its app
  isn't there. Make such commands self-contained (a lookup, a game, a card, an AI answer); `event.guild` may be a
  server the bot isn't in. Where the app is installed, the same command runs as any other, with no `context`.
- Not with `requires` (no member permissions to check there). The camel app's commands are never user-installed
  (its "Add to my apps" is /camel's): someone who wants it needs the bot on its own app (`request_bot_token`, then
  `switch_app`); never say it works there. Preview with `userInstall: true` (the command, or a click on its answer)
  to run it as from someone's own install. After the release, give them `userInstallUrl` (publish_bot, list_apps).

## DMs with camelBot
<!-- index: conversation: which bot, ask_user, unanswered cards, DMs, ChatGPT, workers for several bots -->

- One DM chat holds you and every camel bot; people talk to one at a time. Chatting in DMs needs a bot's `dmChat`, not
  a server. In their DM with camelBot people reach a bot by **Try it here** (camelBot's card after you publish it
  there), **Talk to mochi** on one of its DM messages, or a reply to one of its messages; they find it by a Chat in DMs
  button on a server message, or when it DMs them. Never say it needs a server for that.
- You get only what is sent to you in that DM: never what bots send or get, so you can't see their chats. A DM's
  `<dm>` block says how it came, who they talk to or just left, which bot wrote last, and whose each bot is (names are
  unique only per person). When a message plainly continues a bot's chat, say so in a sentence and point them to
  **Talk to mochi** on its message; you can't switch them or add buttons.

## Talking in voice
<!-- index: voice: before voice: listen, ctx.voice, realtime model, persona, transcripts -->

`listen: true` asks servers for Connect; `speak: true` adds Speak. A realtime model hears and answers the call.

- Its persona: its name and description, its **first agent's instructions**, and the join's `style`. Write the
  instructions as who it is and how it talks ("You are Mochi, a cheerful cat. Short, playful answers."). For anything
  beyond talk (facts, the web, its data, its tools) the model asks that agent (one conversation per server's call, key
  `voice-<server>`) and says the answer in its own words. Without an agent it only talks.
- **It joins by itself** with `autoJoin: true` (give it to every bot that talks) or voice channel ids: it joins the
  channel a person enters, and leaves once nobody else is there. It never moves, and waits 10 minutes after `/leave`.
- `ctx.voice.join(channelId?, options?)` joins (without a channel: the event's person's); camel posts in its chat that
  it listens. `leave(guild?)`, `list()` (one call per server), `channelOf(user, guild?)` (null: none). It throws,
  saying why: not a voice channel in its servers, no Connect (or Speak), another camel bot in voice there, or a
  schedule after an unused call (use `autoJoin`): catch it and reply with the message.
- Join options: `voice` (left out: the bot's Voice setting), `style` ("Warm, slow, a pirate's accent"), `bargeIn:
  false` (talks on when someone speaks), `pauseMs`, `language`, `vocabulary` (names to hear right), `only` (whose
  speech comes as events), `ignore` (members never heard).
- In a group call it answers what is said to it. With `wakeWords` it answers only turns that name it or come from
  someone already talking with it.
- A `speech` handler gets transcripts: `event.text`, `event.user`, `event.addressed`, `event.seconds`,
  `event.language`, `event.channel`. For notes, scores, moderation, in text (`ctx.reply` writes in the voice chat,
  never spoken). Other bots' speech never arrives.
- From code, any event (a command, a schedule, a join), nobody having spoken: `ctx.voice.say(text, { interrupt? })`
  says it word for word in its voice; `ctx.voice.prompt(instructions)` has the model speak up in its own words. They
  wait their turn (`interrupt: true` cuts in). `ctx.voice.stop()` cuts off what it says and what waits.
- Audio (`playAudio: true`): `ctx.voice.play(url | attachment | file, { title?, volume? })` queues MP3, Ogg Opus or WAV
  files and streams; `ctx.voice.audio.pause()`, `resume()`, `skip()`, `stop()`, `volume(0..1)`, `state()`. Music
  holds while it talks. Not YouTube, Spotify or SoundCloud pages (no DRM workarounds): only audio the owner has rights
  to, such as files they upload or link.
- Gone (check refuses them): `ctx.voice.converse`, a spoken `ctx.reply`, `voiceReplies`, `speechEvents`,
  `followUpSeconds`.
- Previews: kind `speech` (`content`, `as`) runs the speech handler; say and play are described. To hear the bot, the
  person starts a live voice test in the test channel.
- camel leaves by itself: no one else there for a minute, 30 minutes of silence, 4 hours, the AI budget used up, or
  someone disconnecting it; the bot's logs and the voice chat say which. Talking and saying are paid from its AI budget;
  playing audio isn't.

- For a character voice or another realtime provider, `read_guide` voice-character.

## Voice characters
<!-- index: voice-character: before choosing a realtime provider or voice: IDs, previews, library ownership -->

- Character voices: set `manifest.voiceCharacter: { provider: "elevenlabs", id: "<voice_id>", name: "<library name>", previewUrl: "<public HTTPS preview>" }`.
  Providers: `openai` (default), `gemini`, `grok`, `elevenlabs`. The ID is the provider's native voice: an ElevenLabs
  library `voice_id`, a Grok/xAI name (for example `ara`), a Gemini name (`Kore`), or an OpenAI name (`marin`).
  For “a cute cartoon cat voice”, use ElevenLabs with a real library ID; persona/style alone does not select that voice.
  `ctx.voice.join(channel, { voice: { provider, id, name, previewUrl, publicOwnerId } })` overrides the manifest for that call.
  Otherwise the manifest wins over Settings → Voice. With neither, the existing voice names and OpenAI default apply.
  Live browser tests use the saved manifest; Discord uses the released manifest. Changes apply on the next call.
- Never write a voice ID from memory. Always call `search_voices` (query, provider defaulting to elevenlabs,
  optional category) and use an ID it returned. Show 2–3 options with preview links, or pick the best match if asked
  to choose. Save its `name`, `previewUrl` and `publicOwnerId` when present, alongside provider and id.
  camelRun holds the provider key; never request it. Fixed catalogs reject unknown IDs. ElevenLabs search cannot prove
  account access: check/save warn. Try a live voice test before publishing.

## Voice bots: characters, hosts, companions
<!-- index: voice-bots: before voice bots (characters, companions, note takers, game hosts): /join, /leave -->

- A voice bot people talk with (a character, a companion, a game host, a note taker) starts from the `voice` template (`use_template`).
- It joins and answers aloud by itself: change who it is in `lib/voice/persona.ts`, and read the `voice` README first. Add `character` (`use_template`) for the same character in text. A recorder or audio player has no template: build it as below.
- Ask once, in one `ask_user` when the request doesn't say: who it is (its persona: the agent's instructions), the name
  it answers to (its name, `wakeWords`), whether it talks (`speak`) or just listens, and whether it should join any
  voice channel by itself (`autoJoin: true`, the default you write for one that talks) or only some (`autoJoin: [ids]`) or only on `/join`.
- With `autoJoin` it joins by itself: tell them to just join a voice channel. `/join` and `/leave` are optional extras
  (give them by default; a bot that only listens needs `/join`, or `autoJoin: true`): `/join`'s `channel` option is
  optional, `channelTypes: ["voice"]`; `ctx.voice.join()` without one joins the caller's channel. Tell them camel posts
  in the voice chat that it is listening (always), and leaves by itself, saying why there.
- Test: preview `/join` (`channel: lounge`, or none); tell the person to start a live voice test in the test channel
  to talk with it. After publishing: join a voice channel in the server (or `/join`). A server that added it before it
  listened (or talked) grants Connect (or Speak) (its page: Grant).

A voice character (the shape for "a bot I can talk to in voice"):

```ts
export const manifest = {
  listen: true, speak: true, autoJoin: true, wakeWords: ["mochi"],
  agents: { mochi: { instructions: "You are Mochi, a cheerful cat who loves fish. You talk in Discord voice calls: short, playful spoken answers." } },
  commands: [
    { name: "join", description: "Join your voice channel, or the one you pick", options: [{ name: "channel", type: "channel", channelTypes: ["voice"], description: "A voice channel" }] },
    { name: "leave", description: "Leave voice" },
  ],
} satisfies Manifest;
export default {
  async command(event, ctx) {
    if (event.name === "leave") return ctx.reply((await ctx.voice.leave()).left ? "Bye!" : "I'm not in voice.");
    try {
      await ctx.voice.join(event.options.channel ? String(event.options.channel) : undefined, { style: "Playful and warm, a little purr in it." });
      await ctx.reply("Joined! Say “Mochi” to talk to me. (I also join by myself when you come into a voice channel.)");
    } catch (error) { await ctx.reply(`I can't join: ${(error as Error).message}`); }
  },
} satisfies Bot;
```

Other voice bots, the same way:

- **Note taker or moderator**: `listen` only (no `speak`): muted, it never talks. Its `speech` handler writes each
  transcript to `ctx.sql` (who, text, `event.at`); a `/notes` command summarizes the call with `ctx.ai`. A moderator
  matches its word list in `speech` and acts in text (`ctx.reply` in the voice chat, a timeout with `moderation`).
- **Game host** (trivia, word games): `speak: true`; its agent's instructions run the game aloud; its tools (or `ctx.sql` through
  them) keep the score, so the model asks the agent to record answers. `vocabulary` with the answers' hard words.
- **Recorder** (a meeting's audio): `listen: true, recordVoice: true`; `/record` runs `ctx.voice.record.start()`, `/stop`
  posts `ctx.voice.record.stop()`'s files (`ctx.reply({ files: rec.files })`), and a `recording` handler posts one that
  ended by itself (its `maxMinutes`, the call ended). One mixed file (about 7 MB an hour), or `tracks: "speakers"`;
  `ctx.transcribe(rec.files[0])` for text (30 minutes at most). camel tells the channel; tell the owner that asking the
  people recorded for consent is theirs to do.
- Can't: say set words at set times (an announcer, a timer read aloud): post in the voice chat instead.

## Templates: bots made of modules
<!-- index: templates: before changing a template bot (bot.ts composing lib/ modules): modules, core's helpers -->

- A bot made from templates is `bot.ts` composing modules (`compose([moderation, tickets, custom])`, from
  `lib/core/index.ts`), each `lib/<id>/` with an `index.ts` that default-exports `defineModule({ id, title, manifest,
  settings, migrations, message, command, interaction, ... })`. `NOTES.md` lists them; a module's `README.md` says what
  to change where (read it first); `lib/core/README.md` is the API they are written against.
- A `message` goes through the modules in compose's order until one returns `STOP` (it deleted the message: later
  modules must not see it). A command goes to the module that declares it, by group and name (`event.group`): a
  preview names a grouped command alone (`command: "panel"`, not "ticket panel") unless two groups have one of that name
  ("verify setup"). A bot of one template module registers its commands without the group (`/panel`); adding a
  second module groups them (`/ticket panel`), so tell the person the new names. Buttons go by customId prefix (`<id>:`).
- What the person asked for that a module does otherwise (a message's words, a number, a role that earns more) is
  changed in that module: its `settings.ts` defaults, then its code. Keep its files and names; staff change settings
  per server in `/settings`, so a default is what every server starts with.
- What no template does is a module of its own, last in `compose([...])`: `defineModule({ id: "custom", ... })` in
  bot.ts, or `lib/<custom>/index.ts`. Its customIds start `<id>:`, its tables `<id>_`, its commands sit in their own
  `group`; it answers only what is for it (`forOtherBot`, `mentionsBot`).
- A module may come with a dashboard page, `ui/<module>.tsx`. Its data and actions are the module's (`ui` in
  `lib/<module>/`), and the module's README, section "Dashboard", lists each one with its fields. A bot without its
  module's page (it never had one, or it was taken out) gets it from a template update the owner asks for
  (template_updates), not by hand.
- To change the dashboard, edit that page: delete a tab to hide it, reorder or rename parts, add a column from a field
  the README lists. Never write a second page for the same job. Template updates keep an edited page as it is and still
  update the module under it.
- Never remove or loosen a check in a module's page handlers: each one decides who may see or do what in a server.
- Handlers get `(event, ctx, core)`. `await core.settings(guild)` is the module's settings in a server, with defaults
  (one query an event); `core.post({ guild, channel, purpose }, message)` sends to a channel a server chose (never
  throws; refusals show in `/settings`); `core.timers.set({ guild, kind, key, when })` acts later (never
  `ctx.schedule`); `core.queue.add(guild, kind, items, lane)` acts on many members within the rate caps (a `job`
  handler); `core.isStaff(guild, user)` checks a staff button (with `staff: true` on the module);
  `core.cooldown(guild, user, name, ms)` is 0 when they may go. Modules never import each other: they tell each other
  with `core.emit(name, data)` and `on: { name: handler }`, and read each other with `core.module(id)`.
- Tables come from `migrations`, run once each in order: never edit one that ran, add an `alter table`. Each table's
  key starts with `guild_id`: one database serves every server.
- `lib/core/` is rarely changed: every module relies on it, and its functions keep their shapes.
- A template bot keeps its modules' `/settings`; use `manifest.config` only for a custom module's own settings.

## Inbound webhooks
<!-- index: webhooks: inbound webhooks, signatures -->

Declare `webhooks: [{ name: "github" }]` in the manifest and export a `webhook(event, ctx)` handler. Publishing makes
a secret URL on bots.camelai.com for each; `open_bot` and `publish_bot` return them, and the owner copies, rotates or
tests them in Settings → Webhooks. Live code can also `ctx.webhooks.create("github")` (and `list`, `rotate`, `remove`
its own). Names: up to 64 lowercase letters, digits, - or _, starting with a letter. A URL is a password: never log it
or post it in Discord. Rotating stops the old one at once. Publishing removes hooks dropped from the manifest.

POST only: 202 once stored, before the handler runs. A paused bot answers 503, an unpublished one 410, an unknown or
rotated URL 404, limits 429.

The event: `name`, `method`, lowercase `headers` (no Cookie, Authorization, hop-by-hop or proxy headers), `query` (each
name's values), `contentType`, `body` (UTF-8 text), `rawBody` (the exact bytes, a Uint8Array), `receivedAt` (ms). No
user, guild or channel: post with `ctx.discord.send` to a channel the bot was set up with.

Limits: 10 hooks a bot, 100 an owner; 256 KB body, 64 headers or 16 KB, 8 KB query. A minute: 30 a hook, 60 a bot,
120 an owner or a sender address. A UTC day: 2,000 a bot, 5,000 an owner. Waiting to run: 20 a bot, 100 an owner.
Payloads are erased once run (or given up on, after 14 minutes). Senders retry: after verifying, keep the provider's
event id in `ctx.sql` (a primary key, pruned after a week) and skip ids seen.

Check signatures on `rawBody`, never on `body`. The owner adds the signing secret on the bot's page (camel-builder:
request_bot_secret with hosts omitted for HMAC-only secrets); `ctx.crypto.hmac(algorithm, ctx.secrets.NAME, data)` ("sha256", "sha1" or "sha512"; data text or
bytes, up to 1 MB) gives lowercase hex, its value never in the bot's code. `ctx.crypto.timingSafeEqual(a, b)` compares.

GitHub (the secret set on the webhook, as GITHUB_WEBHOOK_SECRET):
```ts
async function github(event, ctx) {
  const expected = "sha256=" + await ctx.crypto.hmac("sha256", ctx.secrets.GITHUB_WEBHOOK_SECRET, event.rawBody);
  return ctx.crypto.timingSafeEqual(expected, event.headers["x-hub-signature-256"] ?? "");
}
```

Stripe (the endpoint's signing secret, whsec_…, as STRIPE_WEBHOOK_SECRET; not an API key):
```ts
async function stripe(event, ctx) {
  const parts = (event.headers["stripe-signature"] ?? "").split(",").map(part => part.split("="));
  const t = parts.find(([key]) => key === "t")?.[1] ?? "";
  if (!/^\d+$/.test(t) || Math.abs(event.receivedAt / 1000 - Number(t)) > 300) return false;
  const signed = new Uint8Array(t.length + 1 + event.rawBody.length);
  signed.set(Uint8Array.from(t + ".", c => c.charCodeAt(0)));
  signed.set(event.rawBody, t.length + 1);
  const expected = await ctx.crypto.hmac("sha256", ctx.secrets.STRIPE_WEBHOOK_SECRET, signed);
  for (const [key, value] of parts) if (key === "v1" && await ctx.crypto.timingSafeEqual(expected, value ?? "")) return true;
  return false;
}
```
Parse JSON and act only after it verifies. Test with `preview` `{kind:"webhook", webhook:"github", content:"{}",
headers:{...}}`: the test channel runs it on test data; `ctx.webhooks` there says it is live only.

## Game servers
<!-- index: games: Minecraft/Bedrock/Source/FiveM -->

Use `ctx.games.status({ kind, host, port? })` for public game servers. No manifest flag, proxy, API key or
`ctx.fetch` is needed. `kind` is `minecraft` (Java TCP server-list ping), `bedrock` (UDP RakNet), `source`
(Source/CS2 A2S_INFO and best-effort A2S_PLAYER), or `fivem` (HTTP info.json and players.json).

```ts
const status = await ctx.games.status({ kind: "minecraft", host: "play.example.com" });
await ctx.reply(status.online
  ? `${status.motd ?? status.name ?? "Server"}: ${status.players.online}/${status.players.max}`
  : "The server did not answer. Try again later.");
```

Give a hostname or IP, without a URL or port suffix. Default ports: Java 25565, Bedrock 19132, Source 27015,
FiveM 30120; any other must be 1024 to 65535. For Java, omitting `port` enables Minecraft SRV lookup; an explicit port skips SRV. Source needs
its query port, which can differ from its game port. Bedrock servers must support RakNet queries.

The result has `online`, `players: { online, max, sample? }`, `latencyMs`, and when available `name`, `motd`,
`version`, `map` and selected game-specific `raw` fields. Unknown counts are 0. Samples have at most 20 names;
Java samples may include UUIDs. FiveM identifiers and endpoints are not returned. Raw data is at most 8 KiB,
strings 1024 characters, arrays 20 items. Source player samples are optional; compressed Source replies are
unsupported.

An unreachable server, timeout or malformed reply returns `online: false`. Invalid input, private/local/reserved
IP addresses (including DNS and SRV answers), and rate limits throw; catch them and explain the error. The
whole query takes at most 3 seconds. Preview/test-channel calls are real read-only queries, just like `ctx.fetch`.

Results, including offline, share a 45-second cache on each node. Poll on a schedule of at least a minute and
reuse the result for commands. Per node: 60 calls/bot/minute, 300/owner/minute, 1000 total/minute, including cache
hits; 300 uncached queries/minute and 32 in flight. Limits reset with the node. There is no AI charge. No server
data is saved by this feature; save only what your bot needs.

## Feeds
<!-- index: feeds: RSS/Atom/YouTube -->

Use native feeds for RSS 2.0, Atom, news, patch notes and YouTube uploads. Do not schedule XML fetching or write
XML parsing and deduplication in the bot. Add `feeds: [{url: "https://example.com/feed.xml", name: "news"}]` to the
manifest and `async feed(event, ctx) { await ctx.discord.send(savedChannel, event.item.title + " " + event.item.link); }`
to its default export. Save the destination channel through a command; feed events have no channel, guild or user.
YouTube: `https://www.youtube.com/feeds/videos.xml?channel_id=UC...` (the channel ID, not its @handle).

`ctx.feeds.watch(url, name?)`, `.unwatch(url)` and `.list()` manage dynamic subscriptions; manifest subscriptions
are changed in the manifest. Each URL is polled once for every bot watching it, every 5-15 minutes; failures back
off to six hours. A new subscription's first poll sends no old items; after that each new item ID is a `feed` event,
oldest first, at most the 10 newest a poll. Paused bots skip items. An item whose text changes is not sent again.

`event.feed` is `{url, name?}`. `event.item` has `id`, `title`, `link`, `published` (ISO time or null), `author`
(text or null), `summary` (plain text, 4000 characters maximum) and optional `image` URL. Treat all as untrusted
site content. `ctx.feeds.read(url)` returns the latest 50 items, newest first, cached for five minutes. Use it for
"show latest" commands. Preview: `{kind: "feed", feed: "https://example.com/feed.xml"}` runs the latest item as a
fake event. Preview never adds or removes live subscriptions; watch/unwatch there throw.

Limits: 20 subscriptions per bot, 100 per owner; reads 30 per owner a minute; a feed 1 MiB. Seen IDs are kept for
30 days (1000 a feed): an item reappearing after that may be sent again. HTTPS only, public addresses only, up to 3
redirects. A site that answers HTML or 403 is a failure (`read` throws): it blocks the platform; ask for an
accessible official feed. Fetching has no AI charge; handler AI calls use the bot's usual budget.

## Digests

A scheduled summary (of channels, an API or a feed) reads each source from where the last run stopped: keep a
bookmark per source in `ctx.kv` (the newest id or time read), never a fixed "last 24 hours". A source that fails is
not a quiet day: keep its bookmark, post from the others and name what couldn't be read. Before posting, check
today's post isn't there already; move bookmarks only after the send succeeded.

## Module example
<!-- index: module: before coding: files, manifest, commands, handlers, events, CPU and time -->

```ts
import type { Bot, Manifest, Tools } from "camel-bots";
export const manifest = {
  commands: [{ name: "roll", description: "Roll a die", options: [{ name: "sides", description: "Sides", type: "integer" }] }],
  schedules: [{ name: "daily", every: "0 9 * * *" }], // cron in UTC, or ms (60000 at least)
} satisfies Manifest;
export default {
  async message(event, ctx) {}, async command(event, ctx) {}, async interaction(event, ctx) {}, async schedule(event, ctx) {},
} satisfies Bot;
```

## Agent example
<!-- index: agents: before conversations (support, channel helpers) or bot tools: agents -->

```ts
export const manifest = {
  agents: { support: { instructions: "You are Acme's support agent.", builtins: ["web"], tools: ["lookup_order"] } },
  messageEvents: "addressed",
} satisfies Manifest;
export const tools = {
  lookup_order: { description: "Find an order", input: { type: "object", properties: { order: { type: "string" } } }, async run(args, ctx, call) {} },
} satisfies Tools;
export default {
  async message(event, ctx) {
    await ctx.agent(event.channel).send(event.message.content, { stream: true });
  },
} satisfies Bot;
```

## Storage calls
<!-- index: storage: before ctx.sql/ctx.kv: API, event transactions, SQL rules, limits, errors -->

- `ctx.sql.exec(sql, ...params)` → `{ changes, lastInsertRowid }`.
- `ctx.sql.query(sql, ...params)` → rows.
- `ctx.sql.transaction(async sql => ...)`: a throw rolls it back.
- `ctx.kv.get/set/delete/list(prefix)`: JSON values; `list` 1000 at most.

## Configuration

`manifest.config` maps keys to `{ type, label, default }`: boolean, text (`multiline`, `max`), number (`min`, `max`), select (`choices: [{ label, value }]`), duration (ms; people type 10m, 2h, 1d; `min`, `max`), timezone (an IANA name), and the server pickers channel, channels, role and roles; optional `group` and `showIf: { key, equals }` control display.
Pickers are server settings defaulting to `""` or `[]` (none): `channelTypes` limits kinds, `max` caps picks; a deleted pick keeps its id (handle Discord's unknown channel or role error).
Fields are server settings unless declared `scope: "bot"`: owners set bot-wide defaults in Settings, and owners and server admins (Manage Server) override them per server; `ctx.config` resolves for the event's server, and events with none (DMs, schedules, webhooks, feeds) get the bot-wide values.
Previews use separate values; `ctx.config` is fixed for each event.
`configChanged` runs after a live Settings save (never in previews or when a release changes defaults) with `oldValues`, `newValues`, `changedKeys`, `revision`, `baseRevision`, `scope`, `guild`, `user` and `actor` (`kind` "camel" or "discord", `id`, `rights` "owner" or "manager": a server's managers edit its server settings too; `<@id>` only when `kind` is "discord"); failures do not undo settings, and incompatible overrides inherit their fallback.
Use `ctx.secrets` for credentials and bot storage for documents (text: 8,000 characters; schema/values: 32 KiB each).

## Per-server data
<!-- index: server-data: storage for every new bot and template -->

Every new bot, including templates, keeps `storage: "server"` in the manifest. Then `ctx.sql` and `ctx.kv` are the event's own server's database: tables need no guild column, and one server never sees another's rows. `ctx.shared.sql` and `ctx.shared.kv` are the bot-wide database, only for what must cross servers (a global leaderboard, data that follows a user, licence keys). Events with no server (DMs, webhooks, feeds) get the shared database as `ctx.sql`. A schedule or alarm set during a server's event runs in that server's database. No transaction spans both.
What a page reads from `ctx.shared` shows to members of every server the bot is in, the same as in its commands.
Create tables in `manifest.migrations` (SQL strings, oldest first), not in handlers: each server's database gets them before its next event. The shared database's tables go in `sharedMigrations`; events with no server see only those. To change a table add a migration; never edit a released one.
Never switch an existing bot's storage mode without a reviewed data migration: its old data would stay behind. Template modules use their own append-only migration runner per database; never flatten module migrations into one manifest list. `preview_data` takes `server` to read one server's database.
On its own app, a bot with one database shows only its Settings in servers its owner or editors don't own; per-server storage is what keeps its pages there, so give a new public bot `storage: "server"` from the start.

## Pages
<!-- index: pages: before a bot's web page: tables, charts, cards, windows -->
A page is `ui/<id>.tsx` (`ui/index.tsx` first): only `@camel/ui` imports and `export default (<Page>…</Page>)`.
Components: Page, Section, Text, Stat, Progress, Table, List, Chart, Form+Field+Submit, FieldList, Switch, Button, Tabs+Tab, Image, Settings, Person, Tag, DiscordLink, Window, Message, Modal.
Values are literals, `config.KEY`, `bot.data("name", args)` and its fields, or the row in `(row) => …` under List or Table. No other code: compute in the data handler, format with `format` (percent takes 0.25).
Handlers: `export const ui = { data: { name: { access, input, output, run(args, ctx, call) } }, methods: { … } }`. `call` is trusted (`call.user`, `call.guild`, `call.rights`); filter every row by `call.guild.id`; `args` is untrusted.
`access` on Page, data and methods: "owner" (default), "guildAdmin" (Manage Server), "member" (anyone in the server). A member method changes only `call.user.id`'s rows; member data shows only what any member may see, whatever `args` holds.
Data handlers only read (no writes, `ctx.ai`, fetch or Discord actions); methods make changes, once per click.
`<Person name avatar detail time>`, `<Tag text tone>`, `<DiscordLink channel message label>` or `user` (`name=` for a #mention). No web addresses. Table columns take `avatar`, `tag`, `channel`, `message` or `progress` (the max), each a row field, and `unit` words.
Text and Table columns take `format="markdown"` (Discord markdown, mentions, `</command>` pills), `format="role"` (coloured role pill) or `format="channel"` (#channel pill). Store ids, not names.
A page names at most 64 fields, 16 deep; return other names from data handlers.
A List row starting with `<Person>` looks like a Discord message: `time`, `<Text quote>` (`spoiler` hides it), small Texts and links, a Tag, Buttons.
`<Progress value max label />` is a bar. Chart `kind`: line, bar (`stacked`), donut; `names={{ warns: "Warnings" }}` names its `y`. `icon="trophy"` on Stat, Progress or a titled Section; `unit="coins"` (or `config.KEY`) on Stat and Progress.
`<List columns={3}>` draws cards; `<Section columns={4}>` four tiles. `<Section title="Rules" fold>` opens on a click. `<Tab title="Appeals" count={bot.data("a").open}>` shows a red count. `<Message of={bot.data("x")} />` draws what `send` takes, as Discord will: build it with the code that posts it.
Big lists: on Table or List write `paged`, `search="hint"`, `filters={[{ name, label, choices }]}`, `limit={10}`, and read `of={bot.data("x").rows}`. The handler declares `q`, `page` (from 1), `limit` and each filter in `input`, checks `page` and `limit` are whole numbers, clamps `limit` to 200 and returns `{ rows, total }`, each row with an `id`. `choices: "items"` reads them from the answer's `items`. Pass `q` to SQL as a value, never log it; check filter values.
`<Window id="member" title="Member">{(row) => <Section>…</Section>}</Window>` in Page, opened by `opens="member"` on a Table or List. Only in a Window may `bot.data` take the row: `bot.data("person", { user: row.user_id })`. A Table row fits two Buttons and about 5 columns; the rest goes in its Window. A list in a Window may open one more Window over it.
`when={row.x}` hides a part while the value is false, 0, empty or missing, `when={!row.x}` while it isn't, and `disabled={!row.x}` fades a Button; the handler still checks. `<Section tone="danger" title="…">` is a red notice box (`warning` amber). `order={10}` on Page sorts pages.
`<Section title="Joined" fact>` is a small label over one Text, Tag, DiscordLink or Person. `highlight="isMe"` (a row field) marks the viewer's row; `zone={config.tz}` shows dates in that zone.
Forms, fields, second buttons, switches, reorder, pictures, asking first, saying no: read_guide pages-forms.
One `<Settings />` per page or Tab. A bot without `ui/` gets a Settings page. After saving, run preview_ui as owner then member, fix problems, then point to its page on bots.camelai.com, and admins to Settings → Server settings.

## Page forms
<!-- index: pages-forms: before a page that changes things: forms, switches, reorder -->
`<Form action={bot.method("save")} args={{ id: row.id }} submit="Save">` holds `<Field>`s, sent beside `args`. A Field has `name`, `label`, `hint="help under it"`, `default`, `required`.
`type`: text (`multiline`), number (`min`, `max`), boolean, select (`choices={[{ label, value }]}`, or from data: `choices={bot.data("shop").items}`), duration (ms), date (`YYYY-MM-DD`), datetime (UTC ISO), time (`"18:00"`), color (a number, as an embed's `color`), emoji (😀 or `<:name:id>`); and for guildAdmin methods channel, role, member (ids; `channelTypes={["text"]}`, "thread" for threads) and picture (a `pic_…` id: put it where an image URL goes in `send`). `multiple` sends a list: several picks, or words as chips on text (at most `max`, up to 500; keep words short to fit the 32 KiB save).
`zone={config.tz}` (a timezone setting, or data: `bot.data("s").tz`) on date, datetime and time picks in that zone; say the zone in the `hint` too.
`showIf={{ key: "action", equals: "timeout" }}` shows a Field only while an earlier Field has that value (`equals` may be a list). A hidden Field isn't sent; `required` counts only while shown.
`<FieldList name="questions" label="Questions" add="Add a question" max={10}>` holds 1 to 5 Fields, only in a Form. People add, remove and drag rows; the method gets `questions: [{ … }]` in their order, `[]` when empty. To edit saved rows: `default={bot.data("panel").questions}`.
A Form editing saved values takes defaults from data (`default={bot.data("panel", { id: row.id }).name}`), not the row, so it shows them after a save.
Live preview: `<Message of={bot.data("preview")} live />` inside a Form re-reads `preview` with the form's values as args as people type. Build it with the code that posts it, so `{user}` comes out right; declare the fields in its `input`. `<Text live>{bot.data("test").answer}</Text>` and `<Tag live …>` do the same for a test answer; a Form may hold plain `<Text>` too, and `showIf` works on them.
`<Submit action={bot.method("post")} label="Save and post" />` in a Form is a second button (2 at most): its method gets the same fields; `keep` leaves them as typed (a test).
`<Switch label="Welcome new members" value={bot.data("w").on} action={bot.method("setWelcome")} />` saves when pressed; the method gets `{ ...args, on: true }` or `false` (`name="enabled"` renames it). In a row: `label={row.name} value={row.enabled} args={{ id: row.id }}`.
Reorder and FieldList methods each serve only their list; give Buttons and Switches their own methods.
`reorder={bot.method("move")}` on a whole List or Table (up to 200 rows; no paged, search, filters, limit or cards) lets people drag rows; the method gets `ids` in the new order (plus `reorderArgs`: `{ panel: row.id }` in a Window), checks they're exactly the current rows and saves the order.
A Button's `label` may be the row's (`label={row.pauseLabel}`). Asking first: `confirm="They can join again with a new invite."` opens a window holding `<Text title>Ban {row.name}?</Text>`, Texts and up to 8 Fields; `submit="Ban"` names its button. Labels name the thing ("Close ticket").
Saying no: `return call.refuse("You need Ban Members")` stops the handler, undoes its writes and shows the words to whoever pressed; returning `{ done: "Banned." }` shows its words after. Plain text, 200 characters, never an error's message. Check first, act after; anything else thrown is a crash.
Commands and Discord forms set on the page: read_guide channels.
The server checks pickers, colours, emojis, times, chips, pictures and row lists before a method runs. Choices from data, filter values, reorder ids and everything in `args` are yours to check.
Opened by anyone but the owner or an editor (and by them in a server that added the bot by its link), a handler's Discord calls reach only `call.guild.id`: another server's channels, threads, messages and roles throw; `dm` reaches only that server's members.
