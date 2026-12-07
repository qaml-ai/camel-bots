# camel-bots: the rebuild

camel-bots is the first application built on camelRun: describe a Discord bot, try it, and it is in your server. It is a
service of its own, focused on a great Discord experience. It uses camelRun for AI (runs, agents, billing) and for the
builder agent. The previous Codex build is archived as branch `legacy-codex` and tag `legacy-codex-main`; nothing here
depends on it.

Decisions (Miguel, 2026-10-07):
- **Identity:** one shared camel Discord app first (one-click install; each user's bot is a personality with its own commands
  under it). Bring-your-own Discord app (pasted token) comes later, for a custom name, avatar and commands.
- **Capabilities:** bot code is async and can use AI, fetch (through an outbound policy) and storage by default.
- **Storage:** a real SQLite database per bot.
- **Old deploy:** bots.camelai.com stays up, unchanged, until cutover. Then its data is exported, its one bot owner is told,
  and it is torn down with Miguel's approval.

## Architecture

```
Discord ──gateway + HTTP interactions──► edge ──route by bot──► owner node of that bot
                                                                   │
                                     ┌─────────────────────────────┤
                                     ▼                             ▼
                            v8-exec process per event       bot's SQLite (local file)
                            (bot code, sandboxed)            changesets → Postgres tail → S3 segments
                                     │ ctx.* calls over the bridge
                                     ▼
                            host: discord actions, sql, kv, fetch (policy), ai (camelRun run)
```

### 1. Bot code (`src/runtime/`)

A bot is an ES module bundled to one script. Handlers are optional and async:

```ts
export default {
  async message(event, ctx) {},          // a message the bot should see (mention, its channels, DMs)
  async command(event, ctx) {},          // a slash command of this bot: event.name, event.options
  async interaction(event, ctx) {},      // a button, select or modal of this bot: event.customId, event.values
  async schedule(event, ctx) {},         // a schedule or alarm the bot set: event.name, event.data
};
```

`ctx` (every method is async and crosses the bridge to the host; nothing else reaches the outside):
- `ctx.reply(content | { content, embeds, components, ephemeral })`, `ctx.discord.send(channelId, msg)`,
  `ctx.discord.react(emoji)`, `ctx.discord.edit(messageId, msg)`, plus a small allowlisted set more. Shapes are validated
  (embeds, buttons; component custom ids are namespaced to the bot by the host).
- `ctx.sql.exec(sql, ...params)`, `ctx.sql.query(sql, ...params) → rows`, `ctx.sql.transaction(async tx => …)`: the bot's
  own SQLite. `ctx.kv.get/set/delete/list(prefix)`: a helper over a `kv` table in the same database.
- `ctx.fetch(url, init)`: through the outbound policy (no private ranges, a size and time cap, an optional allowlist).
- `ctx.ai(prompt | { messages, model?, system?, json? })`: a camelRun stateless run (`client.run()`), billed to the bot's
  owner, under a per-bot spend limit.
- `ctx.schedule.every(name, cron | ms, data?)`, `ctx.schedule.at(name, delay | Date | ISO, data?)` (a one-time alarm),
  `ctx.schedule.cancel(name)`.
- `ctx.log(...)`: into the bot's logs, which the UI shows.
- `event` always has `bot`, `guild`, `channel`, `user` (id, name), `at`.

Execution: each event runs in a fresh **v8-exec** process, vendored from qaml-ai/run (`sandbox/`: the Rust V8 embedder,
`launcher.c`, the seccomp allowlist; `src/runtime/v8-exec.ts` and the bridge). That gives a CPU budget per event (default
2 s, max 10 s), a heap cap, and no network or filesystem. `ctx.*` calls are the tools of camelRun's code-mode bridge. The
host calls `bot[handler](event, ctx)` on the bundled module. Wall time per event is capped (default 30 s), because `ctx.ai`
and `ctx.fetch` are async.

Releases: a bot version is an immutable compiled script plus its manifest (`{ commands: [...], schedules: [...] }`, validated),
and the sources it was built from. A release points the bot at a version; a rollback releases a new version copied from an
earlier one (history only grows), and resets the saved code and the builder's draft to its sources. Tests run a version against synthetic events
with a scratch SQLite copy, never the live database.

### 2. Storage (`src/storage/`)

Each bot has one SQLite file, written by one node at a time:
- **Ownership:** a Postgres lease per bot (`bot_owners`: bot, node, session, epoch), with node heartbeats and fencing by
  epoch: camelRun's actor-ownership pattern (`~/agent-runtime/src/ownership.ts`), reimplemented small. The edge routes a
  bot's events to its owner; any node can take a bot whose owner is gone.
- **Durability:** a handler's writes go through a SQLite session. After the handler's transaction commits locally, its
  changeset is appended to Postgres (`bot_log`: bot, seq, epoch-fenced, bytes) before the event completes. Discord actions
  are not transactional: `ctx.reply` and `ctx.discord.*` take effect when made (bots need the message ids during the
  handler), so a handler whose commit fails may already have replied. Periodically, compaction writes a snapshot (`VACUUM INTO`, gzipped) to S3-compatible storage, then deletes the log rows it
  covers (the snapshot first, then a short transaction).
- **Restore:** a new owner downloads the latest snapshot and applies the changesets after it, in order.
- **Quotas:** a maximum database size per bot (default 100 MB), a statement timeout through the bridge, and a row and byte
  cap per query result.
- **Export:** owners can download a consistent copy (`VACUUM INTO`).

### 3. Discord edge (`src/discord/`)

- **Shared camel app:** gateway sharding for MESSAGE_CREATE (guild messages need the message-content intent for the bots'
  own channels, otherwise mentions only), and HTTP interactions (signature-verified) for commands, buttons and modals.
  Every interaction is acked at once with a deferral (private for a command the manifest marks `ephemeral`); the bot's
  `ctx.reply` then edits or follows up through the interaction webhook. A command with a manifest `modal` (title and up
  to 5 text fields, no options) is answered with the form itself, without running the bot; the submit is the bot's
  `InteractionEvent` (`customId` = the command, `fields` by id).
- **Intents:** GUILDS (install tracking), GUILD_MESSAGES, DIRECT_MESSAGES and MESSAGE_CONTENT; GUILD_MESSAGE_REACTIONS,
  GUILD_VOICE_STATES and GUILD_MODERATION (audit log entries) for bots that ask, none of them privileged; GUILD_MEMBERS
  only while the app's flags say Discord allows it (src/discord/apps.ts). Message content is
  privileged: it must be switched on in the developer portal (identifying without it closes the gateway with 4014), and
  once Discord's privileged-intent review applies (by the users the app reaches, not its servers, since June 2026) the
  app must be approved for it, with a use case Discord accepts ("bots users add to their own channels to chat with"),
  and reapply every year. Without it, guild message content is empty except in messages that @mention the app, so
  bound channels and name/prefix addressing stop working, and bots fall back to commands, @mentions, replies to their
  messages and DMs. Apply before the review is due (the `privileged_intents` check, docs/operations/observability.md).
- **Binding and routing:** a bot is bound to guild(s) and channel(s). All bots share one Discord user, so a guild message
  goes to every bot bound to its channel (a thread counts as its parent channel: a thread-to-parent map from the
  gateway's channel and thread events, with a REST lookup for unknown channels), and to a bot it addresses: its prefix
  or its name at the start (`m!roll`, `mochi, roll`, `Mochi roll`, also after an @mention), or a reply to that bot's
  message (a ledger records which bot sent each message). A bare @camel mention goes to the channel's only bot, or the
  guild's only bot. DMs go to who the person talks to, camel-builder unless they switched to a bot that chats in DMs
  (`dmChat`), or to the bot whose message they reply to (docs/discord-ui.md, "DMs with camelBot"). Messages from bots
  and webhooks are ignored. A bot whose released code has no `message` handler gets no message events at all (its
  handlers are kept with each version, `bot_versions.handlers`, which the directory reads through `bot_releases` in its
  routing queries, never a copy): routing drops them before the inbox, and the dispatcher drops one for a bot released
  without it since, before the bot's database or code.
  A version made before handlers were kept gets its messages as before until the first one works them out. Names and
  prefixes can't collide in a guild (`checkCollision`, under Postgres advisory locks); `camel`, `help` and `settings`
  are reserved.
- **Directory:** Postgres (`discord_*` tables, `migrations/001_discord.sql`): bots' Discord profiles, released
  manifests (and the released version's handlers, read from `bot_versions`), bindings, the sent-message ledger (pruned
  after 30 days), who people talk to in DMs (`discord_dm`) and installs. The app layer changes bots through
  `src/discord/admin.ts` (`saveBotProfile`, `releaseBot` for releases and rollbacks, `bindBot`, `unbindBot`,
  `removeBot`), which also re-registers the affected guilds' commands.
- **Commands:** one top-level guild command per bot, named after it, with its manifest commands as subcommands
  (`/mochi roll sides:20`). That fits Discord's limits: 100 guild commands per app per guild (so 100 bots per guild), 25
  commands per bot, 25 options per command, 25 choices per option, and 8000 characters for a bot's names, descriptions
  and choices together (all checked at release, `manifestProblems`). Registration diffs a guild's registered commands
  against its bots' released manifests and creates, patches or deletes only the difference (Discord allows 200 creates
  a day per guild); it runs on release, rollback, bind and unbind.
- **Host:** messages are validated against Discord's limits (content, embeds, components, https-only URLs) and built
  from known fields only; component custom ids are namespaced `b:<bot>:<id>` and checked on the way back; bots send
  only to their bound channels and the event's channel, edit only their own messages, and never ping roles or
  @everyone. Each event has an action cap and each bot a send rate.
- **Rate limits:** a REST client with global and per-route buckets, a bounded queue, and per-bot send limits.
- **Install:** one OAuth redirect (bot + applications.commands + identify), then pick the channel. The guild comes from
  the code exchange, not the redirect URL. Bot permissions: View Channel, Send Messages, Send Messages in Threads, Embed
  Links, Read Message History, Add Reactions (nothing to manage, mention everyone or attach). Sign-in with Discord on
  the web asks for identify + guilds separately.

### 4. Builder and app (`src/app/`, `web/`)

- **Builder (camel-builder):** one camelRun agent per user, which builds and looks after all of their bots in one
  conversation (`src/api/builder.ts`, `builder_agents`). It works on one bot at a time, its open bot, whose draft volume
  is mounted at `/bot`, where it edits with camelRun's file tools. Its own tools (served at `/builder/mcp`) list and open
  bots, check, save and try (synthetic events through the same runtime) the open bot's draft, read any bot's logs
  and versions, and change settings: create a bot, rename, describe, pause it, move it between the camel app and the
  user's own Discord apps, and what those apps show (`builder_calls` keeps a create to once per call). Every call names
  its bot, and is checked against the agent's user each time. Publishing, rolling back and deleting are the user's
  click, never automatic: in the app, or approving camel-builder's call in the chat. A bot token it needs (a new app,
  or a reset one) it asks for with `request_bot_token`: its call waits on a url input for `/connect/<id>`
  (`builder_token_requests`), the chat's card sends the pasted token to `POST /api/builder/token-requests/<id>`, which
  connects it and answers the input as the user, and the call goes on without it. The token reaches neither camelRun
  nor the model. The per-bot agents it replaced were deleted from production on 2026-10-09.
- **Web** (React, shadcn/ui, Tailwind, Inter/zinc, TanStack Query, a router):
  1. sign in with Discord (guilds come with it);
  2. describe;
  3. build and try: chat with streamed steps beside a live Discord-style preview where you message the bot as yourself;
  4. Add to Discord, with one redirect, returning to "Live in #channel" and an "Open in Discord" link;
  5. bot home: status, activity and logs, versions with rollback, the chat, settings, code (read-only by default).

**Bring your own Discord app** (src/discord/apps.ts): a bot can run under its owner's own Discord application, with
its own name, avatar, description, presence and top-level slash commands. The owner makes the application in the
developer portal and pastes its bot token; we check it (`/users/@me`, `/applications/@me`: the signed-in user must own
the application or be an admin or developer on its team), seal it (`discord_apps`; AES, formerly KMS), and point its Interactions
Endpoint URL at `/interactions/<application id>`. One app serves one bot. Each owner's allowance follows their plan
([tiers](src/shared/tiers.ts)), up to the 25-app account maximum. Its commands are the manifest's commands as the app's
global commands (`/roll`, not `/mochi roll`); its bot's Discord actions use the
app's token, with that token's own rate limits; a 401 marks the app `needs_token`, and `deleted` when Discord's public
lookup also answers Unknown Application (deleted in the portal: it no longer counts toward either limit, and
removing it moves its bot to the shared app in no server). A bot moves between the shared app
and its own app (its commands move with it; every sync is tried, servers the shared app isn't in are skipped, and when
Discord refuses one the move stands, and moving it there again syncs them); under its own app it never collides with
the shared app's bots.

The app's own install link (the portal's "Discord Provided Link" under Installation, the Add App button on its
profile) adds its bot too: a new app's guild install has only `applications.commands`, which offers "Create commands"
and no bot, so camel sets the guild install's settings (PATCH /applications/@me `integration_types_config["0"]`) to
`bot applications.commands` and its bot's permissions (`botPermissions`, the basic ones while it runs none) as the app
connects, gets a new token, or its bot is moved onto it or released (`DiscordApps.syncInstallLink`). It only adds:
scopes and permissions the owner added stay, the user install is sent back as Discord gave it, and a Custom URL install
link is the owner's and stays (logged `app_install_link_custom`). A failure is logged (`app_install_link_failed`) and
changes nothing else; the next release tries again. `scripts/apps-install-link.ts [--apply]` did it for the apps
connected before (2026-10-17).

A bot has one name, its handle, unique among its owner's bots (`src/api/names.ts`, enforced in `Bots`; existing
duplicates stay). On the shared app the owner picks it (409 `name_taken` when another of their bots has it). Under its
own app it is made from the app's name ("Dicey Bot" is `dicey-bot`, numbered `dicey-bot-2` when taken) and follows it:
when the app's name changes (an edit, a refresh, a new token), the bot is renamed unless its name is already made from
the new one (the base, or `base-2`, … while another of the owner's bots has the base); renaming the bot itself is
refused (409 `name_from_app`). People address it by its handle or by the app's name as Discord shows it, followed by a
comma or a colon (Latin, CJK or Arabic) or nothing else ("Dicey Bot, roll", "pebble: roll"), so a common word as its
name doesn't catch ordinary messages; the handle `bot`, which an app name with nothing Latin in it gives, never
addresses it. Back on the shared app it keeps its name (when that clashes in one of its servers, rename the app first,
or take the bot out of that server). A bot can be created under its own app (`POST /api/bots` with `appId` instead of
`name`): named after the app, it is under the app from the start and never on the shared app. A server its app joins
(anyone adding the app with its invite link) puts the bot in every channel there its app can view, as most Discord
bots work, unless it has channels there already (`discord_bindings.all_joined`, once per stay: `app_guilds.placed`);
channels picked there replace it, and taken out it stays out until the app joins again. The servers own apps were in
before with no channels get the same as the app gateways start (`placeUnplaced`, each logged `auto_bound`), except
where an owner had added the bot and taken it out (an ops `bot_bound` event).

Gateway shards are assigned to nodes statically (`DISCORD_SHARDS=all` or `<ids>/<total>`), or leased
(`DISCORD_SHARDS=leased`): the shared app's shards and the own apps' connections spread over the gateway nodes by lease,
and a drained or dead node's move to a live one (docs/operations/gateway-leases.md).

### 5. Infra (retired)

AWS was retired in December 2026 and `infra/` was removed. Production now runs on Cloudflare Workers
(`camel-bots-worker`, `camel-bots-workerd`, `camel-bots-voice`) with R2, Hyperdrive to PlanetScale Postgres and
Cloudflare Email Sending. The original plan, kept for history:

Terraform beside camelRun (same account and region): ECS Fargate service(s) from an ECR image built in CI, Postgres
(its own RDS instance, Multi-AZ with automated backups and PITR; not shared with camelRun), an S3 bucket, Secrets Manager, CloudWatch
logs and alarms, and an ALB behind Cloudflare that only accepts Cloudflare's ranges. Deploys go through GitHub Actions
OIDC, as in camelRun. Each task sets `INTERNAL_URL` explicitly (its private address), since nodes forward events to a
bot's owner over it.

## Milestones

1. **Runtime + storage + edge, end to end:** a hand-written bot (a counter with a slash command, a button, an AI reply)
   running in a test guild from a local node, with SQLite durability and restore tested (kill the owner; another node
   takes over; nothing lost).
2. **Builder + releases:** describe a bot, test it, release it, roll it back.
3. **Web app:** the five screens.
4. **Infra + cutover:** terraform, CI deploy, then migrate the old deployment's one bot and tear the old one down with
   approval.

Every PR is small and tested with real things: real SQLite, a real Postgres (docker), the real v8-exec. Discord is faked
at the HTTP and gateway boundary in tests, and a test guild is used for the end-to-end check.
