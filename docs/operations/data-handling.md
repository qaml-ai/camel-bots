# Data handling: message content and presences

What camel-bots keeps of what people write in Discord, where, for how long, who can read it, and how it is deleted.
This is the basis of our answer to Discord's Message Content intent review; keep it true when any of it changes.
Members' presences (the Presence intent) have their own section below.

## Where message content comes in

The shared camel app asks for `MESSAGE_CONTENT` while Discord allows it (`src/discord/api.ts`, `src/discord/apps.ts`).
A message (`MESSAGE_CREATE`, and `MESSAGE_UPDATE` for bots that ask for `edits`) is matched against bots' channels,
names and prefixes (`src/discord/messages.ts`). A message no bot takes is never written anywhere. Only bots whose
released version has a `message` (or `messageEdited`) handler receive messages.

## What is kept

| Store | Message text? | Kept | Deleted with the bot |
|---|---|---|---|
| `event_inbox` (src/app/inbox.ts) | The full event while it is delivered (seconds; retries up to 14 minutes) | Once delivered, only the bots and kinds it went to, and its key for de-duplication, a day at most. An event given up on keeps its payload a day at most, to be looked into | n/a (no bot owns a row) |
| `dm_held` (src/discord/dm-asks.ts) | Yes: what a person typed in their DM with camelBot while it asks who it's for (text, file links; a message they delete leaves it, one they edit is changed) | Until they pick (then it goes through `event_inbox` or to camel-builder), 23 hours at most, picked or not, then dropped | n/a (no bot owns a row) |
| `bot_ideas` (src/api/ideas.ts) | Yes: the idea a `/new?prompt=` link carried (2,000 characters at most), as plain text. The create flow's own words never come here: they go to camel-builder as its first message | 7 days: a new idea prunes older ones, and one is served for 24 hours after its link was opened | No: deleted with its owner's account |
| `prompt_categorized` (src/ops/prompt-categories.ts, the category graph) | No: one row per idea the decision model read, as the idea's ref (`idea:<id>`), its node, the choice's confidence, `fits`, and when. The idea's text is not kept | 30 days, then deleted by the job; the day's counts stay in `prompt_category_days` | n/a (no bot owns a row); its ref stops matching an idea once that idea is gone |
| `prompt_category_days`, `prompt_categories` (the category graph) | No: counts of prompts by node, source and UTC day, and the graph's nodes (a slug, label, parent and description) | No time limit: counts, for the team's figures | n/a (no bot owns a row) |
| `prompt_agents` (the category graph) | No: per camel-builder agent, how far into its history the job read (a cursor), whether its opening was kept, pages read and when. No text | While the graph reads openings, and after: a cursor, not content | n/a (no bot owns a row) |
| `bot_event_payloads` (self-heal, [self-heal.md](self-heal.md)) | Yes: failed events, and the first 2 successful events a day per bot, kind and name. Tokens, emails and keys scrubbed; strings cut at 2,000 characters; attachment URLs dropped | Failed: 3 days, to reproduce and fix the failure. A successful message or edit: 24 hours. Other successful samples: 3 days | Yes |
| `heal_attempts` (self-heal phase 1, [self-heal.md](self-heal.md)) | No message text; the heal worker's prompt and answer, the fix's diff of the bot's code, and each replayed event's error first line (scrubbed of secrets) | 30 days (the watcher's hourly prune) | Yes |
| `bot_logs` | Only what the bot's own code logs (`console.log`), which may quote messages | 7 days, and the newest 1,000 lines a bot (up to 100 more between trims; src/ops/events.ts `pruneBotLogs`, Dispatcher.record) | Yes |
| `reward_touches` (src/app/rewards.ts) | No: full SHA-256 of `reward-touch-v1:` plus the member's Discord id, the last qualifying bot and its owner, and use time. No raw member id or name | 30 days from use, pruned each reward round. Only people without a camelBot account get touches; signup freezes attribution. A maker reward keeps the hash in `credit_rewards` for one-time payment | No (deleted with the earning owner's account) |
| `bot_events` | No text field: kind, user id and name, channel, server, and a failure's error text (which can quote text) | The member's user id and name: **30 days**, then cleared (set to null) by the watcher's daily job (src/ops/events.ts `forgetEventMembers`; it looks 7 days past the 30, so after a watcher outage longer than a week run it once with a longer `lookbackDays`). The rest of the row (kind, channel, server, outcome, times): no time limit, for usage figures; people-reached counts stop at 30 days back | Yes |
| `bot_fetch_hosts` (src/ops/fetch-hosts.ts) | No payloads: UTC day, bot id, registrable domain only (eTLD+1 including private suffixes; IP or local hostname when there is no domain), first seen and outcome counts. No URL path, query, headers, body or error text | 30 UTC days, pruned hourly by the watcher; node memory flushed every minute and on shutdown | Yes |
| `bot_days`, `bot_lifetimes` (src/ops/activity.ts) | No: the bot's id, its owner's user id, the UTC days it was used, and when it was made, went live and was deleted. No Discord member's id | No time limit, for the team's retention figures | Anonymized: within one watcher round (about 5 minutes) the rows lose the bot's id (a random one instead) and its owner, and their times are cut to the UTC day; the team's bots' are deleted. A row with an owner goes with their account |
| `referral_codes` ([referrals](../referrals.md)) | No message text: the referrer's user id, random code, creation and disable dates | Purchase/billing records: as long as needed for billing, accounting and the law | Not tied to a bot; deleted with the user's account by FK cascade |
| `bot_transfers` | Offer ID, bot, sender and recipient IDs, creation and expiry times, end time and outcome | Offers expire after seven days. The history stays until bot deletion | Yes |
| `bot_transfer_limits` | Bot, attempt count and minute-window start, keyed by the checking owner or the offer being accepted | The hourly sweep deletes windows older than one day | Yes |
| `install_manage_verdicts` | Account, Discord app (empty for Camel’s app), guild and time of the last successful permission check | Valid for seven days. The MCP sweep deletes expired checks. A negative verdict removes the row immediately | Account-scoped, deleted with the account |
| `reward_past_people` | Bot, bot-scoped hash of the member ID and earliest qualifying use. Recorded when event member IDs expire, so changing owners cannot earn for reaching that person again | Until bot deletion | Yes |
| `credit_rewards` ([rewards](../rewards.md)) | No message text or Discord member id: owner, kind, bot, credits, dates, server id/name; a person’s subject is `sha256("reward-person-v1:" + owner + ":" + person)` in hex, cut to 32 characters, a one-way hash scoped to the owner | Purchase/billing records: as long as needed for billing, accounting and the law | Survives bot deletion; deleted with the owner by FK cascade |
| `referrals` ([referrals](../referrals.md)) | No message text: friend and referrer ids, code, state, dates, reservations and refunds; no email | Purchase/billing records: as long as needed for billing, accounting and the law | Not tied to a bot; deleted when either user's account is deleted by FK cascade |
| `camel_create_runs` (src/discord/bio-test.ts, the About me line test) | No: who ran /camel create (their camelBots user id), the server it ran in, whether Camel's app was there, what its About me ended with, and whether it made their account | The server: **90 days**, then cleared by the watcher's daily job (`forgetCreateRunServers`). The rest: no time limit; the user id is cleared when their account is deleted | n/a |
| `discord_sent`, `discord_gateway_events` | No: ids only | 30 days, 1 day | n/a |
| `preview_runs` | What the owner typed into their own test panel, not Discord members' messages | Newest 300 a bot | Yes |
| The bot's own database (SQLite, `ctx.sql`/`kv`; changesets in `bot_log`, snapshots in R2) | Only what the owner's code saves | As long as the bot exists: the owner's data, which the owner can export (`GET /api/bots/{id}/export`) | Yes |
| camelRun: `ctx.ai` runs (src/app/ai.ts) | The prompt the bot's code builds, which may include message text | 60 seconds after the run ends (`retentionSeconds`, camelRun's minimum) | n/a |
| camelRun: `ctx.decide` decisions (src/app/ai.ts) | The states the bot's code asks about (often message text) and its questions | Not kept: camelRun logs neither states nor answers (only counts, sizes and costs), and TypeSafe, the decision model's provider, is zero data retention | n/a |
| camelRun: bot agents (`ctx.agent.send`) | What the bot's code sends them | Until 30 days idle (7 days for a preview's); camelRun purges a deleted agent within about a minute | Yes |
| Dictation (the microphone on the new-bot page, `POST /api/dictation`, src/api/api.ts) | The person's own voice and words, about their own bot, not Discord members' | Not kept: the browser sends the recording when they stop, camel-bots passes it to camelRun, and the words come back into the box. camelRun's standalone transcription keeps nothing and logs only sizes and lengths. Logs here: user id, bytes, seconds, time | n/a |
| camelRun: voice recordings (`ctx.voice.record`, src/app/voice.ts) | The audio of a voice call, everyone in it and the bot (only for a bot whose manifest has `recordVoice`, only while its code records, after camel's notice in the voice channel's chat) | camelRun keeps the audio in its object storage while it records, then the Ogg Opus files for **30 days** after it ends (`RECORDING.retentionDays`, camelRun's `retentionHours`; its hourly prune deletes them), sooner when the bot's code deletes one (`ctx.voice.record.delete`). Where the bot's code puts a file (a Discord message, an agent, a transcript in its database) it is kept as that place keeps things. `voice_recordings` here: ids, bot, server, channel, times; no audio | Yes (camelRun's files and the rows) |
| `mcp_turns` (src/api/mcp.ts) | No: a camel-builder turn started from the ChatGPT app, as its request id, owner, agent, times, poll count and status | 30 days | n/a (deleted with the account) |
| `bot_installs` (src/api/bots.ts `recordInstall`) | No: an install its owner authorized on Discord's screen, as the server's id, owner, bot, app and where the link was made. No Discord token | 90 days | Yes |
| `roblox_links` (src/app/roblox-links.ts, [roblox.md](roblox.md)) | No: a Discord user's id and the Roblox account they linked on camel's link page (its id, name, display name), how they proved it and when. No Discord or Roblox token: neither is kept. Roblox's is revoked as soon as it said who the person is; Discord's is dropped unrevoked, since revoking it would also end their sign-in to the website | Until the person unlinks it on the page (or links another, which replaces it). Read by bots in servers they share with them | n/a (no bot owns a row) |
| `erlc_feeds`, `erlc_servers` (src/app/erlc-feed.ts, [roblox.md](roblox.md)) | No: which bots hear which ER:LC private server (the name of the secret holding its key, never the key), the server's name, and where its log feed is (the newest second seen and that second's entries' fingerprints). The entries themselves (Roblox names and ids, commands typed in the game) go to the bots as `erlc` events, kept as other events are | While the bot hears it; a server with no bot hearing it goes at the next sync (a minute) | Yes (the feed); the server's row with its last feed |
| CloudWatch `/ecs/camel-bots` (historical ECS logs) | No deliberate content (ids, kinds, reasons); an error message could echo text | 30 days under ECS | n/a |

See [Worker observability](observability.md) for production logs.

Backups: under AWS, RDS automated backups held all of the Postgres tables above for **14 days**, and the S3 snapshots
bucket was versioned for **30 days**. Both were retired with AWS in December 2026.

## Voice recordings

A bot records a voice call only when its manifest has `recordVoice: true` (its owner sees that on the publish card)
and its code calls `ctx.voice.record.start`. camel posts in the voice channel's chat before the recording starts (a
recording whose notice can't be posted never starts), tells people who come into the channel while it records (once a
minute at most), and says when it stops. A recording lasts `maxMinutes` (default 60, at most 240) and 24 MiB of audio at
most, and ends when the bot leaves the call. Its files go only where the bot's code puts them: the code gets them
(`ctx.voice.record.stop`, the `recording` handler) and may post them, transcribe them or give them to an agent.
camelRun keeps them 30 days so the code can fetch them again (`ctx.voice.record.get`), then deletes them; deleting the
bot deletes them at once. Nobody on the team listens to them; operators could read them in camelRun's object storage
(`recordings/<tenant>/…`) with production access. Asking the people recorded for their consent, where the law asks for
it, is the bot owner's responsibility: the publish card says so.

## Who can read it

- **The bot's owner**: their own bot's logs and events (`/api/bots/{id}/logs`, `/live`, `/events`) and its database.
  Their camel-builder's `logs` tool reads the latest 50 log lines and 20 events into the owner's builder conversation,
  which goes to the builder's model.
- **The team**: the ops dashboard, ops MCP and `scripts/ops.ts` show counts, never payloads, logs or inbox events; they
  show `bot_events.error` with secrets scrubbed ([observability.md](observability.md), "What it never shows"). The
  exception is a person's camel-builder conversation: `scripts/ops.ts builder <user> --content` shows it by hand, and
  every such read is recorded (`ops_events`, kind `ops_content_read`, with the reason).
  `bot_event_payloads` are read by hand, by an operator, only to diagnose a failure, and by self-healing's replays
  (HEAL_MODE=shadow), which run them on our nodes and send them to no model.
- **The category graph's job** (src/ops/prompt-categories.ts; the founder's decision, 2026-11-01): it reads the ideas
  that `/new?prompt=` links carried (`bot_ideas.prompt`) in bulk and sends each to the decision model (Jev) to put it in
  a node, keeping the node, its confidence and when, never the text ([observability.md](observability.md), "What people
  ask for"). Those ideas are typed on our own pages, by our own signed-in users, not in Discord.
- **The team's prompt analysis** (builder-prompts.md; the founder's decision, 2026-11-01, extended the same day): an
  operator may export people's opening messages to camel-builder and send them to the decision model to judge the
  starting templates. Those conversations include DMs to camelBot, so this is **Discord message content**: it is read by
  hand, the export is an operator's 0600 file kept only while the analysis runs and never committed or uploaded, and the
  model is zero data retention.
- **The category graph reads openings too** (src/ops/prompt-categories.ts, the same decision): the job reads each
  builder's **first message only**, forward from `prompt_agents`' cursor, and keeps its node, the model's confidence and
  when — never the words. It never reads what came after the opening, never a reply, and it gives up on a conversation
  whose opening is not in its first three pages. The read is recorded (`ops_content_read`, kind and count). That is a
  scheduled read of Discord message content, and it is limited to this: the opening, the node, no text.
- **The owner's agents** (camel-builder, its workers, and self-healing's heal workers) read a bot's failures with the
  `failures` tool: grouped errors, and up to 2 inputs a group in a safe shape (src/ops/heal.ts `safeInput`): a command's
  options, a button's or form's values and fields, a schedule's name and data, files as name, type and size; a message
  as its length and attachments' metadata only, never its text; never who sent it. Raw payloads stay team only.
- **Operators**: the database (PlanetScale Postgres; the control plane reaches it through Hyperdrive). Under AWS
  (retired Dec 2026) it was reached through IAM only, RDS was not public, and storage was encrypted at rest (RDS, S3
  AES256) and in transit (TLS to Discord, the load balancer, `sslmode=verify-full` to Postgres, TLS-only S3).
- **Model providers**, only when a bot uses `ctx.ai` (or `ctx.decide`, below) or agents, and camel-builder's conversations: the bots' model
  (`BOT_MODEL`) and camel-builder's (`BUILDER_MODEL`) through OpenRouter, and the bots' fallback on Azure OpenAI with
  `store: false`. Every definition, agent and run camel-bots makes on camelRun sets `dataCollection: "deny"`
  (`DATA_POLICY`, src/app/camelrun.ts; camelRun's opt-in, qaml-ai/run#228): bots, their agents and previews,
  camel-builder and its workers, the picture describer, the profiler and triage. camelRun then asks OpenRouter for hosts
  that don't collect the data (`provider.data_collection: "deny"`), so OpenRouter skips the providers whose data policy it
  lists as "may train" (for DeepSeek V4.1 Flash 1017, DeepSeek's own endpoint). It does not exclude providers that retain
  prompts for a time (abuse monitoring, say): that is each provider's policy, shown on OpenRouter's
  [provider data policies](https://openrouter.ai/docs/features/privacy-and-logging), and OpenRouter calls its tags its
  best knowledge, not a definitive source. DeepSeek V4.1 Flash 1017 (the bots' and camel-builder's model) has no host
  list since 2026-10-23: OpenRouter routes it among all its hosts that pass that filter. A model camelRun lists hosts
  for is limited to them (`provider.only`, its OPENROUTER_HOSTS).
- **OpenAI** (through camelRun, its `gpt-transcribe`, on the platform's key or Azure OpenAI deployment), for the audio of `ctx.transcribe`, agents' audio and the web app's dictation, under its API data policy (not used for training).
- **The decision model provider**, only when a bot uses `ctx.decide`: TypeSafe's Jev (`typesafe/jev-1.14`), through
- **The decision model provider**, when a bot uses `ctx.decide`, and for the category graph's job: TypeSafe's Jev
  (`typesafe/jev-1.14`), through
  OpenRouter's decisions API (alpha), which camelRun calls (`POST /v1/decisions`, qaml-ai/run#470) with each state and
  its questions. TypeSafe is its only host, so there is no other host to route around; the API takes `dataCollection` as
  runs do (camelRun passes it on as `provider.data_collection`, src/decision-providers.ts), and the category graph's
  job asks with `"deny"`. TypeSafe is zero data retention: it keeps none of the states, questions or answers
  (confirmed by Miguel, 2026-10-28), and camelRun caches, logs and keeps none of them either.
- **Nobody** uses message content for training, advertising or analytics. Usage tables hold counts only.
- Create-flow ideas (what people type into `/new?prompt=` links, on our own pages: not Discord message content) are
  categorized in bulk by the ops job above, and only counts are kept.

## Members' presences (the Presence intent)

What camel-bots does with members' statuses, custom statuses and activities (Discord's Presence intent). This is the
basis of our answer to Discord's Presence intent review; keep it true when any of it changes. Code:
`src/discord/presences.ts`, `src/discord/app-gateways.ts`, `src/app/presence.ts`.

**Why bots need it.** Server owners build bots that react to what members show: a role for members whose custom status
carries the server's invite or vanity link ("rep" or vanity roles), a welcome when someone comes online, an "online
staff" list. Discord only gives presences over the gateway, so a bot can't ask for them any other way.

**Where it comes in.**

- A bot asks for presences in its manifest (`presence: true`). Its owner sees "see members' statuses and custom
  statuses, and when they change" on the publish card, and approves it by publishing. Without it, no presence reaches
  the bot.
- A bot on its own Discord app: its gateway asks Discord for `GUILD_PRESENCES` only while its released manifest asks
  for presences and its owner switched Presence Intent on in that app's Developer Portal (`appIntents`). Any other own
  app never receives presences.
- The shared camel app asks for it only when `SHARED_PRESENCE=on` (off until Discord grants the intent), and then keeps
  presences only in servers where a bot with `presence` is added. Updates for every other server are dropped as they
  arrive, without being read past their server id.

**What is kept, and for how long.**

| Where | What | Kept |
|---|---|---|
| The gateway node's memory (`Presences`) | Per member online now: status, custom status text, up to 5 activities (type, name, state, details, stream link, emoji), each text cut at 128 characters. No usernames, avatars, devices or timestamps | While the member stays online in a server the connection serves; dropped when they go offline, the server is removed, a new session starts, the connection moves to another node or the node stops. At most 20,000 members a connection. Never written to Postgres, S3 or logs; no history |
| `event_inbox`, `bot_events`, `bot_event_payloads` | A `presence` event (the member's id, their presence before and after; no name) is an event like any other: as in the table above | As above. A successful presence event's payload sample, which holds a custom status, is kept 24 hours like a message's (`MESSAGE_KINDS`); `bot_events` has its member id for 30 days and a word for the change (online, offline, status) |
| The bot's own database | Only what the owner's code saves (a role given, say) | As above: the owner's data, deleted with the bot |

A read (`ctx.discord.getPresence`) returns one member's current presence to the bot's code. When the bot runs on
another node than the gateway's, the read goes to it over `/internal/presence` (inside the VPC, with the internal
secret) and the answer is not stored. Where a server isn't known whole (just after a deploy), the gateway node asks
Discord for that one member (Request Guild Members, op 8, with `presences`).

**Limits.** Events come only for a custom status change or coming online or going offline (not idle/do-not-disturb
switches or activity changes), a member's changes within 10 seconds are one, and a bot gets at most 60 a minute
(`PRESENCE_EVENTS_PER_MINUTE`); reads count toward its Discord action limits (200 an event, 200 per 10 s).

**Who can read it.** The bot's code, as above. Its owner sees only what their code does with it (its logs, its
database), and their Activity shows "Someone changed their status" without the text. The team sees counts only.
Presences are never sent to a model by camel-bots (a bot's own code could include them in a `ctx.ai` prompt, which is
the owner's choice, as with messages), and are never used for training, advertising or analytics.

## Public Terms and Privacy

Public Terms and Privacy (`bot_public_texts`) are owner-written plain text, at most 20,000 normalized Unicode code
points each, with kind, owner id and edit time. Anyone can read them while the bot's public page is available,
including without JavaScript through an escaped noscript copy. They are never put in preview tags. Reset deletes
the row; deleting the bot cascades both rows. No row means the ready-made text computed from its released version.
Changing the public code keeps the texts. They stay while the page is off, including after moving back to Camel's
app, until the owner resets them or deletes the bot. A team block hides them and refuses edits without deleting them.
`bot_changes` keeps only the kind and length, or a reset marker, under its existing 90-day retention. The operator
public-links report shows lengths and dates, never the texts. `bot_public_reports.page` says whether a report came
from About, Terms or Privacy; the report's existing daily address hash and retention do not change.

## Deletion

- Deleting a bot (web app or camel-builder) deletes its database (live and preview, stored snapshots included), its
  payloads, logs, events, agents, versions, schedules and preview data (`Bots.remove`, src/api/bots.ts). The days it
  was used and the day it went live stay, anonymized, so retention counts the bots people gave up on: within one
  watcher round (about 5 minutes) its `bot_days` and `bot_lifetimes` rows lose the bot's id (a random one instead, not
  made from it) and its owner, and their times are cut to the UTC day; the team's bots' rows are deleted. Its id, name,
  owner, when and how it was deleted stay 48 hours in `deleted_bots`, for the owner's camel-builder: told that the
  person deleted it, it stops taking a bot gone from under it for a camel-bots fault and making it again. Older rows
  are deleted at the next bot's deletion and never read; the owner's account deletion takes them too.
- When a member deletes a Discord message, bots that ask for `edits` get an ids-only event; whether the bot deletes its
  own copy is up to its code.
- Removing the app from a server does not delete what bots saved: that is the owner's data, deleted with the bot.
- Account erasure on request is done by an operator by hand (camelRun: its tenant-deletion runbook).
- A Roblox link is its person's to remove: Unlink on https://bots.camelai.com/roblox/link. An erasure request for
  someone who can't (they lost the Discord account) is `delete from roblox_links where discord_user = '<id>'`, by an
  operator.

## Inbound webhooks

`bot_webhooks` keeps names and 256-bit capability tokens for the owner's active hooks, deleted with the bot.
Only the owner, their builder, and that bot's code can retrieve URLs. Rotation replaces the token.
`webhook_budgets` keeps counts by owner, bot and hook name, never content or tokens; rows last until the hourly
cleanup after two UTC date boundaries. Admission is serialized per owner across nodes.

Webhook bodies (raw bytes, base64), bounded headers and query parameters use `event_inbox` only while delivering; proxy headers (the sender's address) are dropped first.
Successful and given-up webhook rows lose their payload immediately. Normal retries last 14 minutes;
a held claim from an interrupted live node expires after at most 56 minutes, plus a sweep interval.
The remaining random inbox key, bot and kind last at most 24 hours. The receiver logs no body, query,
signature, URL token or sender address (the per-address limit keeps a keyed hash in memory for a minute). HTTP metrics use `/hooks/:bot/:name/:token`. The AWS load balancer's access logs (S3, 90 days, operators only) recorded request paths, URL tokens included; they were retired with AWS in December 2026. Self-heal samples contain metadata only.
Preview requests record only the hook name, not the test body or headers. Bot authors can still explicitly
save payloads in their database, log them, or send them to AI; normal bot data and log retention then applies.

## Game-server status

`ctx.games.status` adds no table. Each node caches up to 1024 public server query results in memory for
45 seconds, then evicts them. Restart clears them.
Results can contain server names, MOTDs and at most 20 public player names (and Java sample UUIDs). FiveM
identifiers/endpoints are excluded. No query payload is logged by the service. If bot code saves or logs results,
normal bot storage and log retention apply. Rate counters are in memory, bounded and reset on restart.

## Public feeds

`feeds` keeps normalized public URLs, conditional-request headers, the latest 50 bounded items (1 MiB source,
4000-character summaries), up to 1000 hashed seen IDs with timestamps, and aggregate poll/failure counts.
Seen IDs expire after 30 days; refresh prunes them. The poll loop or next admission removes unwatched rows after
24 hours without use. The 5,000-URL cap counts every unwatched row and watches with fewer than three consecutive
failed polls. Recovering watches count again. At or above the cap, the least recently touched unwatched row gives way to a new URL.
`bot_feeds` holds bot-to-URL subscriptions, optional names, source (manifest/dynamic), seeded state and whether
only other people's servers and DMs requested the watch. They share 10 watches per bot and 50 across the owner's bots.
Subscriptions cascade on bot deletion, or are removed by unwatch/release.
`feed_reads` keeps one counter/window per owner, pruned after a day and on account deletion. URLs must be public
HTTPS without credentials; do not put secrets in query strings. Logs use a hash of the URL and HTTP status only.
Feed events use the existing inbox and event payload retention above; successful deliveries strip inbox contents.
Fetching never sends content to AI; a bot may choose to include items in its own AI calls on its usual budget.

Creator applications keep the supplied social profiles (`creator_profiles`) and video links, disclosure agreement and review decisions until the account is deleted; only the applicant and team can read them. New video links and rejection decisions in `creator_videos` have the same retention and access. Account deletion cascades `creators`, `creator_profiles`, `creator_videos` and `creator_makers` records.
