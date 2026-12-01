# camel-bots

Describe a Discord bot, try it, and it is in your server. The first application built on
[camelRun](https://run.camelai.com). See [PLAN.md](PLAN.md) for the design and milestones.

The previous build is archived as branch `legacy-codex` (and tag `legacy-codex-main`).

Production runs on Cloudflare Workers at https://bots.camelai.com. The control plane connects to PlanetScale
Postgres through Hyperdrive. Bot code runs in QuickJS-NG in the workerd Worker's Durable Objects. See the
[operations runbook](docs/operations/README.md) for deploys, rollback and the team ops MCP.

Coding agents (and people new to the repo): start with [AGENTS.md](AGENTS.md), which covers building, testing, the
conventions and the alert-triage agent's GitHub issues.

New Postgres migrations come from `npm run migration:new -- name` ([docs/migrations.md](docs/migrations.md)).

## Discord help

`/camel help` gives a private guide to creating bots, adding them to channels and removing them, with links to the
builder and [support server](https://discord.gg/7aMc7s9V3h). It works in servers and DMs before someone has made a bot,
needs no manager permission, and answers without calling AI or changing anything. Nodes register it with the shared
app's other `/camel` subcommands on startup when the web API is enabled.

## Run locally

These steps are for the local or self-hosted Node process (`src/app/main.ts`). See the
[Worker configuration](cloudflare-worker/wrangler.jsonc) for production. The Node process serves Discord
interactions, gateway shards and the bot scheduler. It runs bot code in a local workerd subprocess by default.
Set `WORKERD_URL` to connect to an existing workerd service.

You need Node 22.12+ and Postgres 16.

```sh
npm ci && npm --prefix workerd ci && npm run build:workerd
docker run -d --name camel-bots-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:16-alpine
export DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres
export INTERNAL_SECRET=$(openssl rand -hex 24)
export DISCORD_TOKEN=... DISCORD_APPLICATION_ID=... DISCORD_PUBLIC_KEY=... CAMELRUN_API_KEY=...
npm start
```

| Variable | |
|---|---|
| `DATABASE_URL` | Direct Postgres connection for Node. The node applies pending migrations on start. `DATABASE_HOST`, when set, replaces the URL's host. `DATABASE_POOL_SIZE` sets connections per process (default 10). |
| `INTERNAL_SECRET` | Shared by every node: they forward events to each other with it, and `npm run release` uses it. |
| `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY` | The shared camel app, from the developer portal. |
| `DISCORD_SHARDS` | `all` (default), `none`, or `<ids>/<total>` (`0,1/4`). Give each shard to exactly one node. |
| `VOICE` | `on`: bots with `listen` join voice channels and get what people say as `speech` events, and with `speak` talk there (camelRun holds the call; [src/app/voice.ts](src/app/voice.ts)). Needs `CAMELRUN_WEBHOOK_SECRET` (the secret of a camelRun webhook endpoint at `<PUBLIC_URL>/webhooks/camelrun` for `voice.*`) and camelRun running with `AGENT_VOICE=true`. Off by default. |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `TWITCH_EVENTSUB_SECRET` | Turn on Twitch for bots (with `PUBLIC_URL`): `ctx.twitch` and go-live alerts through camel's Twitch app, with EventSub webhooks at `/webhooks/twitch` signed with the third (10-100 characters). All three or Twitch is off ([docs/operations/twitch.md](docs/operations/twitch.md)). |
| `DISCORD_APP_GATEWAYS` | `on` or `off`: whether this node holds bring-your-own apps' gateway connections (default: the node holding shard 0). One node only. |
| `CAMELRUN_API_KEY` | For `ctx.ai`, `ctx.transcribe`, `ctx.images` and agents; `CAMELRUN_URL` (default https://run.camelai.com), free AI from `src/shared/free-tier.ts` (100 credits a month shared with camel-builder under `MONTHLY_FREE_TIER`, else 45 credits a day shared by all of a person's bots). camelRun's end-user credits keep the bots' and camel-builder's budgets, configured on the tenant as each node starts ([src/app/credits.ts](src/app/credits.ts)): run dev nodes on a tenant of their own. |
| `BUILDER_V2_TENANT` | Deployment secret containing the shared v2 builder `tenantId` and `apiKey`. Existing builders use it once their verified destination is recorded in `builder_agents.v2_agent` and the app route is switched. `BUILDER_V2_NEW=on` creates new builders on this tenant by default. |
| `BOT_AI_V2_TEXT` | `on` sends live bots’ Sol text-only `ctx.ai` calls of at most 60 seconds to the native stateless v2 route. Uses `BUILDER_V2_TENANT` and its reserve. Off by default. |
| `DECIDE_DAILY_USD` | Each bot's `ctx.decide` allowance per UTC day (default 0.25), before its normal AI budget. No owner override; this bucket never spends paid credits. |
| `CREDIT_SKUS` | Paid credits sold in Discord ([docs/paid-credits.md](docs/paid-credits.md)): `pack500:<sku id>,pack1000:<sku id>,pack2500:<sku id>,plan:<sku id>,pro:<sku id>` (`plan` is camelBot Plus and `pro` camelBot Pro: each a subscription SKU, type 5, not its group; `pro` may be left out). Set, camelRun gets paid credits' markup and limits, purchases become credit ([src/app/purchases.ts](src/app/purchases.ts)) and the app offers them. Unset (the default), nothing changes; a malformed value stops the node. |
| `MONTHLY_FREE_TIER`, `MONTHLY_FREE_TIER_CUTOFF` | `off` (the default), `team` (the team's accounts and `pw_` test users) or `on`: free AI is 100 credits each UTC month, one pool for camel-builder and the bots, back at 00:00 UTC on the 1st, and a paid plan's credits replace it ([src/shared/free-tier.ts](src/shared/free-tier.ts), [src/shared/tiers.ts](src/shared/tiers.ts)). Off, the daily amounts apply. A new Free account made on or after the cutoff (an ISO date; unset, in the last 14 days) gets 125 welcome credits once, for 14 days. |
| `TIER_GATES` | `off` (the default), `team` or `on`: the Free, Plus and Pro limits in [src/shared/tiers.ts](src/shared/tiers.ts) apply (live bots, own apps, schedules, custom pages, collaborators, public links), refused with `tier_limit` ([src/app/tier-gates.ts](src/app/tier-gates.ts)). Servers per bot are unlimited on every plan. What people already have keeps working. |
| `STRIPE_CHECKOUT` | `off` (the default), `team` or `on`: the web app sells packs and plans through Stripe Checkout at Discord's prices ([src/app/stripe-purchases.ts](src/app/stripe-purchases.ts)). Needs `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (secrets), `STRIPE_PRICES` (`pack500:<price id>,…,plan:<price id>,pro:<price id>`), and optionally `STRIPE_PORTAL_CONFIGURATION`, the customer portal's ([docs/operations/stripe-and-discord-pro-setup-for-gpt.txt](docs/operations/stripe-and-discord-pro-setup-for-gpt.txt)). |
| `PORT`, `HOST` | The node's server (default `0.0.0.0:8080`): `POST /interactions`, `/internal/*`, `/healthz`. |
| `INTERNAL_URL` | How other nodes reach this one (default on ECS the task's private IPv4 from its metadata endpoint, elsewhere `http://<hostname>:<port>`). |
| `NODE_NAME` | Its name in the cluster (default the hostname). |
| `DATA_DIR` | Bots' local files (default `./data`); snapshots go to `S3_BUCKET` (`S3_PREFIX`) or `$DATA_DIR/objects`. |
| `TOKEN_KMS_KEY_ID` or `TOKEN_ENCRYPTION_KEY` | Turns on bring-your-own Discord apps (with `PUBLIC_URL`): their bot tokens are sealed with this KMS key, or locally with this AES key (64 hex characters, `openssl rand -hex 32`). |
| `DISCORD_SIGNIN_CLIENT_ID`, `DISCORD_SIGNIN_CLIENT_SECRET` | Optional pair for a separate website sign-in application. Register `<PUBLIC_URL>/auth/discord/callback` on that app. Main sign-in requests only `identify guilds email`. Keep the original shared app credentials and `SESSION_SECRET` unchanged: existing sessions refresh through the original app, and user identities stay keyed by Discord user id. A sign-in already under way during the switch may need to be restarted. This does not restore restricted shared-app installs. The Roblox link page's Discord step (`/roblox/link`) uses this app too, through the same redirect, with `identify` only; without it, camelBot. |
| `PUBLIC_URL` | Turns on the web API (`/api`, `/auth`, `/builder/mcp`; [openapi.json](openapi.json)): where browsers reach the app, and camelRun the builder's tools. Needs `DISCORD_CLIENT_SECRET` and `SESSION_SECRET` (32+ characters). `BUILDER_MODEL` picks the builder's model (default camelRun's; one that can't see pictures has them described by `BUILDER_VISION_MODEL`, by default the cheapest catalog model with a key that sees them) and `BUILDER_THINKING` its thinking level, `BUILDER_PROMPT` what it is told (`full`, the default: its whole guide; `lean`: a short core and an index of guides it reads with `read_guide`, plus `check` warnings about the draft's code, [src/api/guides.ts](src/api/guides.ts)), and the free tier is set in `src/shared/free-tier.ts`: 100 credits a UTC month shared with the bots under `MONTHLY_FREE_TIER`, else 60 builder credits a UTC day and 100 on the first two UTC days, creators 5 times the free AI (with at most 600 messages in 10 minutes, from the web or Discord alike). |
| `PUBLIC_ALIASES` | Other URLs the app answers at, comma-separated (`https://bots-next.camelai.com`): the builder's tools also accept identity tokens for them. |
| `ISSUE_REPORT_TO`, `ISSUE_REPORT_FROM` | Where camel-builder's bug reports and feedback (`report_issue`) are emailed (comma-separated), and the sender, through Amazon SES (the AWS credentials, `AWS_REGION`). Without both, reports are only stored (`issue_reports`). `GIT_SHA` names the commit in them (default on ECS the image's tag). |
| `HELP_TO` | Where Get help's requests (the web app's ? button, `src/api/help.ts`) are emailed, comma-separated (default support@camelai.com), through the issue reports' SES settings: the team's email always, and a confirmation to the team with the person CC'd when they have an email. Without `ISSUE_REPORT_FROM` they are only stored (`issue_reports`, kind `help`); reply with `scripts/ops.ts reply HR-XXXX`. The same settings send the codes that confirm an email a person adds. |
| `SES_CONFIGURATION_SET` | Optional. The SES configuration set that every email sent through SES names (`ConfigurationSetName`). The AWS credentials must be allowed to send in it, and it must exist, or every send fails. Unset: no configuration set. `MAIL=log` ignores it. |
| `MAIL` | `log`: send no email at all, and log each one's addresses and subject instead (`mail_logged`), from `ISSUE_REPORT_FROM` or camel-bots@mail.camelai.com. For local runs; `npm run dev:web-api` always logs. |
| `OPS_TOKEN`, `OPS_ALERT_TO` | The operator API (`/ops/`, `scripts/ops.ts`): served only with `OPS_TOKEN`, its bearer token. The watcher's alerts go to `OPS_ALERT_TO` (comma-separated; default support@camelai.com) through the issue reports' SES settings. See docs/operations/observability.md. |
| `OPS_MCP_USERS`, `OPS_MCP_CODE_USERS`, `OPS_MCP_SUPPORT_USERS` | Retired environment overrides, ignored by the production entrypoint. Only Miguel, Illiana and lettucee may use `/ops/mcp`, all with equal access to every tool, including writes. Identity and reasons are audited. See docs/operations/observability.md. |
| `PROMPT_CATEGORIES`, `PROMPT_CATEGORIES_MONTHLY_USD` | The category graph of what people ask for (src/ops/prompt-categories.ts): off unless `PROMPT_CATEGORIES=on`, and then only on production, every 15 minutes on the node holding `ops:categories`, each person's first message to camel-builder and the ideas `/new?prompt=` links carried are put in a node of the graph by the decision model (Jev), under its own month's cap `PROMPT_CATEGORIES_MONTHLY_USD` ($5). See docs/operations/observability.md, "What people ask for". |
| `TRIAGE`, `TRIAGE_WRITES`, `TRIAGE_DIGEST`, `TRIAGE_REPO`, `TRIAGE_USER_FAULT_BOTS`, `TRIAGE_USER_FAULT_HOURS`, `TRIAGE_SIGNAL_PEOPLE`, `TRIAGE_SIGNAL_HOURS`, `TRIAGE_SIGNAL_QUIET_HOURS`, `TRIAGE_ALARM_PREFIXES`, `TRIAGE_ALARM_BLIP_TIMES`, `TRIAGE_ALARM_BLIP_MINUTES`, `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY` | The alert-triage agent's tool server at `/ops/triage/mcp`: served only with `TRIAGE=on` and the `camel-triage` GitHub App's three credentials (a 404 otherwise). It files GitHub issues in `TRIAGE_REPO` (qaml-ai/camel-bots) from the watcher's findings, in dry-run unless `TRIAGE_WRITES=on` (`off` refuses every write); `TRIAGE_DIGEST=email` sends its daily digest to `OPS_ALERT_TO`. One issue per problem, not per bot; a user's fault gets one only once `TRIAGE_USER_FAULT_BOTS` (3) bots have it or one has had it `TRIAGE_USER_FAULT_HOURS` (24) hours; a product signal once `TRIAGE_SIGNAL_PEOPLE` (3) people or bots had it in a day or one lasted `TRIAGE_SIGNAL_HOURS` (3) hours, closing after `TRIAGE_SIGNAL_QUIET_HOURS` (24) quiet. On Node, `TRIAGE_ALARM_PREFIXES` (comma separated) enables polling for matching CloudWatch alarms. See docs/operations/triage-agent.md. |
| `OWNER_NOTICES` | Owners are told when their own app's bot goes offline, or Discord refuses a bot's sends for Missing Permissions (a DM from camel, and an email through the issue reports' SES settings); `off` stops it. `scripts/ops.ts notices` shows who would be told. See docs/operations/owner-notices.md. |
| `MCP_WIN_BACK` | `on` sends the win-back: one DM (or email) to someone whose first bot camel-builder built from the MCP consent page, who never came back to the app (docs/operations/owner-notices.md). Off by default. |
| `HEAL_MODE` | Self-healing (docs/operations/self-heal.md): `shadow` attempts, checks and replays fixes of live bots' validation and AI-timeout failures on the watcher's rounds and records them (`scripts/ops.ts heal --attempts`), never releasing one; `off` (the default) attempts nothing. Needs `PUBLIC_URL`. Each attempt is the bot's worker on a scratch copy of its live version. |
| `MONEY_JOBS` | The Workers deploy's money jobs (src/app/money-tick.ts): credit lots' expiry, v2 runs' settlement, free-tier allowances, made-with renewals, creators, earned credits and referrals, once per 5-minute tick from the cron. `dry` (the default) computes what each round would do and writes nothing but its summary (the ops `money` tool's `jobs.dry`); `on` runs the rounds, bounded per tick (MONEY_CAPS); `off` enqueues nothing. The Node process ignores it: its timers run the rounds as before. |
| `BIO_TEST` | The About me line test ([src/discord/bio-test.ts](src/discord/bio-test.ts)): 1 in 5 of Camel's app's servers show "Made with camelAI. Try /camel create" at the end of their bots' About me, the rest the usual line. On unless `off` (or `false`, `0`, in any case); another value than those, `on`, `true`, `1` or empty stops the node. `off` sends those servers the usual line back at the next start, for good: testing again takes a new salt. See docs/operations/README.md, "The About me line test". |
| `MODERATION_BREAKER_MEMBERS`, `_CHANNELS`, `_ROLES`, `_EXPRESSIONS`, `_EVENTS`, `_MESSAGES`, `_JOINS`, `_VOICE`, `_RANKS`, `_ERLC`, `_COOLOFF_MIN` | The moderation breaker's limits: the most members banned or kicked (20), channels deleted (5), roles deleted (5), emojis and stickers deleted (10), scheduled events deleted (5), messages deleted (500), people added to servers (50), members moved or disconnected in voice (60) Roblox group ranks changed (60) and ER:LC bans, kicks and unbans run (20) by one bot in 10 minutes, and how long it is stopped past one (30 minutes). See docs/operations/moderation-breaker.md. |
| `SHARED_PRESENCE` | `on` asks Discord for the camel app's Presence intent (when its flags say Discord granted it), so shared-app bots with `presence` read members' statuses and hear them change; off by default, and must stay off until Discord grants it (asking without it closes the gateway, 4014). Own apps need no switch. See docs/operations/data-handling.md. |
| `PUBLIC_LINKS` | `on` by default; `off` hides public add links and refuses their callbacks. Bots already added to other servers keep running. |
| `TIER_CAPACITY` | Enforces per-plan bot database limits. `off` (default) only records usage, `team` enforces for team and `pw_` owners, and `on` enforces for everyone. The three founders' bots (src/app/founders.ts) are never limited. |
| `TEMPLATE_STARTS` | `off` (default), `team`, `ab` or `on`: template-page onboarding. `team` uses `OPS_MCP_USERS`; `ab` splits users 50/50 by a salted hash (docs/template-starts.md). |
| `REFERRALS` | `off` (default), `team` or `on`: referral grants for the referrer's rollout group (docs/referrals.md). Claims are still recorded while off, and paid once on. `team` uses `OPS_MCP_USERS` and operator accounts. |
| `CREATORS` | `on` by default. Creator accounts: `off`, `team` (OPS_MCP_USERS and pw_ owners), or `on`. Higher AI allowances require team approval; [docs/creators.md](docs/creators.md). |
| `CREDIT_REWARDS` | `on` by default; `off`, `team` or `on`. Earned credits for visible use by other people (docs/rewards.md). `team` uses `OPS_MCP_USERS` and `pw_` owners. Production sets neither rewards setting: a merge enables it. |
| `REWARDS_MONTHLY_CREDITS` | Positive integer monthly earned-credit budget (default 1000000 credits), all kinds and team included. Reservations count in the UTC month; unpaid earnings wait oldest first. |
| `REFERRALS_MONTHLY_USD` | Positive monthly referral credit budget in USD (default 10000), counting both sides at face value. Grants wait for room; reservations count in the UTC month. |
| `ERLC_API_KEY` | camel's PRC public application key (ER:LC, https://apidocs.erlc.gg): ctx.roblox.erlc sends it as `Authorization`, and the ER:LC log feed (`erlc` events, src/app/erlc-feed.ts) runs only with it, as PRC refuses one address reading many servers without it. Without it a release with an `erlc` handler is refused. See docs/operations/roblox.md. |
| `ROBLOX_CLIENT_ID`, `ROBLOX_CLIENT_SECRET` | camel's Roblox OAuth app (create.roblox.com; redirect `<PUBLIC_URL>/roblox/link/callback`, scopes `openid profile`): the Roblox link page (`/roblox/link`, src/api/roblox-link.ts) offers Roblox's sign-in with both set, and only a code in the person's Roblox profile without. See docs/operations/roblox.md. |
| `CAMELRUN_MONTHLY_CAP_USD` | The camelRun tenant's monthly cap (its `maxMonthlyCost`; default 10000), which the watcher compares this month's spend with. |

The web API also serves an MCP endpoint, `/mcp`, with an OAuth 2.1 server of its own (`/oauth/*` and the
`/.well-known/` metadata; keys derived from `SESSION_SECRET`): the ChatGPT app ([plugins/chatgpt](plugins/chatgpt/README.md))
builds, publishes and installs a person's bots through it, signed in with Discord, or with an email and password for
existing reviewer accounts. Provisioning and password resets are currently unavailable in production. See the
[reviewer runbook](docs/operations/README.md#reviewer-accounts).

Authorized scanners can sign in through an off-by-default [scan login](docs/operations/scan-login.md).

Release a bot from a folder: it is bundled, stored as a new version and released through the node at `NODE_URL`
(default `http://127.0.0.1:8080`), which registers its commands and schedules.

```sh
npm run release -- examples/counter-bot --bot counter --guild <guild id> --channel <channel id>
```

`--guild` and `--channel` bind the bot there first (and `--name` sets the slash command it gets, `/counter`).

Links to share (the sales site's, say), with the web API on:

- `/new?prompt=<idea>&ref=<source>`: a new bot on the camel app, with the idea (plain text, cut to 2,000 characters)
  sent as camel-builder's first message. Signed out, it signs in with Discord first and keeps the idea through it;
  opening it makes nothing until the person is signed in, and the bot is made once (`src/api/ideas.ts`). Without
  `prompt`, the create flow. `ref` is kept with the idea, and as the account's `signup_ref` when that sign-in made it
  (no cookie, nothing sent elsewhere).
- `/?ref=<source>`: the app as ever (the sales site's LOG IN links: `nav-login`, `footer-login`, `login-page`).
  Signed out, its Sign in with Discord passes the source on (`/auth/discord?ref=<source>`, web/src/lib/sign-in.ts),
  and it is the account's `signup_ref` when that sign-in made it, as with `/new`. Signed in, nothing is recorded.
- `/add?ref=<source>`: Discord's screen adding the shared camel app to the person's apps (a user install), for
  `/camel create` anywhere.

SIGTERM drains a node: it stops taking work, finishes running events, snapshots and releases its bots, and leaves.

### Against a real test guild

1. In the [developer portal](https://discord.com/developers/applications), make an application with a bot user; turn
   on the Message Content intent (and Server Members, for bots that hear members join and leave: the gateway asks for
   it only while the app's flags say Discord allows it); copy its token, application id and public key.
2. Expose the node over https (for example `cloudflared tunnel --url http://localhost:8080`) and set the
   application's Interactions Endpoint URL to `https://<tunnel>/interactions`. Discord checks it with a signed PING.
3. For the web app, add `<PUBLIC_URL>/auth/discord/callback` and `<PUBLIC_URL>/auth/install/callback` to the
   application's OAuth2 redirects, and set `PUBLIC_URL` to the tunnel's address.
4. Install the app in your test server: `https://discord.com/oauth2/authorize?client_id=<application id>&scope=bot+applications.commands&permissions=274877992000`.
5. Release the counter with `--guild` and `--channel` as above, then try `/counter add`, the +1 button, and
   `@<app> hello` in that channel.


## First-party attribution and conversion milestones

The Node integration used `BOT_JOURNEY_ENABLED=true`. The production Worker has no journey export binding. When enabled on Node, collection is automatic, with no consent popup or accept/decline dependency. It preserves sales-site attribution through Discord sign-in, records confirmed milestones once per account, and exposes a signed outbox. It sends nothing to Google. See [the Google connection handoff](docs/google-ads-connection-handoff.md) for deployment variables, exact events, export schema 2, signing and the remaining Google setup. See [the tracker audit](docs/tracker-audit.md) for the Octolane/RB2B findings.

### Pages

`PAGES_ENABLED` defaults to `true` (including development and tests). Set it to `false` to return 404 from all
page list, tree, data, method and image routes; Discord handlers keep running. `PAGES_IMAGE_HOST`, when set, is the
exact HTTPS hostname of the operator's object-store image host. The proxy also accepts `cdn.discordapp.com` and
`media.discordapp.net`. It rejects redirects, credentials in URLs, non-default ports and images over 5 MB, and sniffs
PNG, JPEG, GIF, WebP and AVIF; SVG is not served.

`PAGES_PICTURE_BUCKET` names a separate private, unversioned S3 bucket for dashboard pictures. Without it the picture
routes return 503 `pictures_off`. `PAGES_ENABLED=false` disables them too. Uploads send only redrawn bytes to
camelRun's image moderation route and fail closed if it is unavailable, takes over five seconds, or does not confirm
sexual-category image coverage. A sexual flag or score of at least 0.2 refuses the picture. The decoder runs in the image
launcher's parse sandbox at low CPU priority when supported. Uploads are limited to 4,194,304 input pixels (2048 by
2048) and flattened onto #2b2d31 before encoding as JPEG; moderation sees exactly those stored bytes. Pictures get
private S3 GET links lasting 10 minutes. Removal deletes the object immediately. Daily cleanup deletes previews
older than 30 days and live pictures 30 days after
their bot leaves the server or is deleted. Removed rows keep the first remover and reason for 90 days after removal.
Live uploads, listings and removal require the bot's owner or editors to be in that server, or the person to manage
it with open, unblocked page rights. Previews belong to the owner/editor's selected test server. Each bot keeps
50 pictures (100 MB) per server, with live and preview pictures counted and listed separately; a different test
server's previews use none of the selected server's quota. A person can attempt 5 uploads in a rolling minute and
30 in a rolling hour across bots, including refusals before decoding or scanning. Daily cleanup removes expired attempt rows. Every refusal logs
its reason and scope; scan refusals also log the moderation id and sexual score, never bytes or links.
Pictures attach only in their own server (DMs use the event's server). Each event, including a preview, reads at most
10 pictures; extras are left out with an activity warning. There is no daily cap or picture block list.

Page reads use the released version, or only the current draft and preview generation when `preview=true`.
Choose an installed server with `guild`; a preview can omit it to select the test server. A preview version is a
numeric fingerprint of draft source and generation. Live versions are release numbers. The API prunes inaccessible
nodes and config keys before sending the tree. Each handler is authorized separately, again after queueing.
The per-viewer/bot guard is local to each node: 300 calls/minute, burst 60, with `limitHit` and Retry-After on refusal.
There is no per-bot cap. Activity routes and page SSE are not part of this slice.

Page data and method results keep P2's 64,000 JSON-character limit (70,000 is rejected). The earlier 256 KiB design
proposal is superseded; v8-exec's 128,000-character output budget includes both result and logs.
