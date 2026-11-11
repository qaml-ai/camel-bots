# A link anyone can post, for bots on Camel's app

Status: approved by the founder on 2026-11-09 ("full steam ahead"), being built. Facts checked against main at
`b78ff8e7` and PR #738 (merged since), which added the "Let people use {name}" row to Settings.

Decided: option B below. AI in other servers spends like anywhere else: the bot's one $1 of free AI a day (`bot:<id>`),
shared by all its servers, then its owner's credits, then refused, as for a bot on its own app; no separate budget
for other servers (founder: "$1 period, no per server"; a guest bucket was built, then dropped). The owner's name
never shows to strangers. On for everyone at merge (a merged feature is on), with `PUBLIC_LINKS=off` as the rollback.

In usability tests every owner's real goal was "post one link so strangers add my bot". A bot on its own Discord app
has that link. A bot on Camel's app doesn't, and the honest answer today is "set up your own app".

## Today

- **Only the owner adds it** (and editors, since sharing: `worked`). `/bots/:id/add` and `GET /api/bots/:id/install`
  need them signed in. The install callback refuses a Discord account that isn't the link maker's (`not_owner`), and a
  link lasts 30 minutes (`INSTALL_MS`). `/camel add` offers only the invoker's own bots.
- **What already works for a server's managers**, whoever owns the bot: `/camel remove` takes any Camel bot out of
  their channel, server settings go through `GuildAccess` (`manager` rights, docs/design/server-storage.md), and
  kicking camelBot removes every Camel bot there. camelBot joins a server once for all its Camel bots, and its role
  there is the union of their permissions.
- **Per-server storage** (#734) gives each server its own database. It's opt-in, and on by default for new bots. About
  25% of bots in several servers mix one server's data into another today (server-storage.md).
- **Cost.** A bot's AI spends from `bot:<id>`: $1 free a UTC day, then the owner's bought credits. Last week bots' AI
  was $75–103 a day for 1,870 bots used. The month is projected at $6.8k of the $10k camelRun cap.
- **Rewards** already pay for other people's use: 10 credits a person, 50 a server with 10+ members (caps of 50 people
  and 10 servers a month). Nothing pays for adding a bot, because Discord's platform manipulation policy bans that.

## 1. A stranger's add flow

The link is `bots.camelai.com/b/<code>`.

1. **Posted in Discord**, the preview shows the bot's name, picture and one line. Discord's fetcher gets tags, as
   `addLinkPreview` does for camelBot today.
2. **The page** needs no sign-in. It shows the bot's picture and name, what it does (the owner's description), its
   commands, the permissions it asks for, "Made with camelAI", **Add to server**, and **Make your own bot** (ref
   `public-<code>`).
3. **Add to server** opens Discord's screen for camelBot (scopes `bot applications.commands identify`, the bot's
   permissions). Discord lists only servers where they have Manage Server. No camelBots account is made.
4. **The callback** gets state kind `use`, like the Roblox page's `rblx`. It exchanges the code, takes the server from
   Discord's token response and who added it from `identify`. Then it checks that the link is still on, that the owner
   hasn't removed the bot from that server, and that no Camel bot there has the same name.
5. **The channel** is picked on the callback's own page (`pickPage`, no sign-in). The last page says "@mochi is in
   #general", with **Open in Discord** and **Make your own bot**.

| In that server | What happens |
|---|---|
| No camelBot | The steps above: one Discord screen, then the channel. |
| camelBot, for other Camel bots | The same screen. Discord sets camelBot's role to exactly what is ticked, so when the other bots need more, the callback sends them on to a second screen that asks for all of it (`grantUrl`, locked to that server). Owners adding with no server picked have the same gap today. |
| This bot already | The pick page adds another channel. |
| A Camel bot with the same name | "This server has a Camel bot called mochi already." Nothing is added. |

Afterwards the server's managers use what exists: `/camel remove`, server settings, and kicking camelBot. One change:
`/camel add` also offers the bots already in that server, so they can add a channel.

## 2. What the owner controls and sees

- **Off by default.** On Camel's app the "Let people use {name}" row gets a switch, **Anyone can add {name}**. When it's
  on, the row shows the link, Copy and "It's safe to post anywhere" (the own-app row's words). Only the owner can change
  it, as with Editors.
- **It needs a live bot**, a released version: a stranger's add binds, and never publishes the draft the way
  `bots.add` does. **It also needs per-server storage**, so each server's own data is kept apart (the bot-wide
  shared database and the owner's code can still carry data between servers: the page says its maker can see what it
  reads). While a bot is in any other server, a release can't drop per-server storage and it can't take a reserved name.
- **Turning it on says, once:** AI it uses in other servers comes out of its free AI each day, shared with your
  servers, then your credits; a popular bot can use up its free AI fast, and what it does without AI costs nothing;
  its secrets (API keys) work there too; and publishing updates it there too.
- **Other servers** is a list with each server's picture, name, members, who added it (their Discord name) and when,
  and people who used it this week. **Remove** takes the bot out and keeps it out of that server.
- **Notices.** "mochi was added to Cool Server (1,240 members)" comes as a DM for the first few servers, then as one
  line a day (owner notices). The publish card says "Goes live in 12 other servers too."
- **Off again:** the link stops at once, and it asks whether to remove the bot from the other servers too (default:
  keep). **New link** replaces the code, for a link posted somewhere it shouldn't be.
- **Strangers never see the owner's name** (owners are often teens). The page has **Report** instead.

## 3. Abuse and cost limits

**AI cost.** Decided: no budget of its own for other servers. A bot's AI spends from `bot:<id>` wherever it runs: its
$1 of free AI a day, shared by all its servers, then its owner's credits, then refused, as a bot on its own app does
today (docs/credits-handoff.md). So:

- What it costs us is bounded as now: one 45-credit daily free AI pool per owner, however many bots or servers they have. Past that,
  the owner pays, at cost +75%.
- The owner carries the risk of a popular bot. The turn-on dialog says so: AI in other servers comes from the same
  free AI, then their credits, and a popular bot can use it up fast. What a bot does without AI costs nothing.
- Considered and dropped: a second bucket, `guest:<id>`, with its own free amount and paid limit 0, so other servers
  could never spend the owner's credits or starve their own servers. It cost us up to $1 more a day per busy public
  bot, and needed guest agents and voice sessions. The founder chose one $1 a bot ("If they use AI features, then
  they should have to pay us for that").

**What an other server agreed to (built after three security reviews, 2026-11-09).** The rule: an other server
gets only what its managers agreed to, when they agreed, and nothing reaches into it from elsewhere. Owner's servers
behave as before, and a bot with no other servers pays nothing extra.

- **Consent by capability name.** camelBot's one role in a server holds the union of every Camel bot's permissions
  there, and permission bits are shared between capabilities (`roles` and `manageRoles` are both Manage Roles). So the
  row keeps the capability names of the released version shown on Discord's screen, each kept only if Discord's token
  response shows its permissions granted (never the redirect's URL), plus bitless ones (history, members, presence,
  `recordVoice`). The host checks by name. A capability a later publish adds needs a grant through the link
  (`/b/<code>/add?guild=`), which shows new abilities before Discord and updates consent at once.
- **New abilities are confirmed.** A server that already has the bot gains abilities a later release asks for only
  after its manager sees them listed ("Allow {name} to do more in this server?") and then Discord's screen; a bare add
  link goes to the public page first, which lists them.
- **Nothing reaches across.** A call into an other server needs an event from that server. DMs there go only to the
  person whose event it is. Roles and channel overwrites the bot makes or edits there can't carry more permissions
  than that server granted. A voice bot's automatic every-channel binding opens no channel for sends or reads. Audit
  log events need its consent. Owner and editor binds there never lift its consent. Web pages and server settings there require that server's managers.
- **Breaker per server.** In other servers the moderation breaker counts per (bot, server) at the defaults, also
  counting timeouts, role removals and edits with permissions, channel permission changes, nicknames and channel
  renames, so a stranger can't trip the bot everywhere. Trips in at least two different other servers within 24 hours
  turn the link off; owner-scope trips never do.
- **Limits.** Other servers share a separate per-bot action budget at the same sizes; owner servers keep their own.
  Command syncs to other servers run in the background. A bot in other servers can be renamed twice an
  hour. Failed channel lookups count against an event's actions and are remembered for a minute.

**Content, scams, impersonation.**

- **Report** on the public page goes to `scripts/ops.ts reports`.
- A team kill switch (`scripts/ops.ts public off <bot> [--remove]`, `public unblock`) blocks the link so its owner
  can't turn it back on, drops the bot's events from other servers at once, and with `--remove` takes it out of
  every other server in one transaction. Operator's word only.
- Names are already unique among Camel bots in a server. The reserved list is only camel, help and settings: add
  well-known bot names and words like discord, support, admin and mod for public bots.
- Discord holds camelBot responsible for every public bot. A breaker trip on Camel's app is already `platform_fault`.

**Privacy.** The page tells the server's manager its maker can see what it reads there. Owners see who added it by
name only; owner notices escape stranger-chosen text; reports keep only a keyed hash of the address for the day.

**Load.** Big servers' messages share the gateway, the inbox (#552) and the shared app's 50 REST calls a second.
There's no cap on servers per bot in v1 (AGENTS.md: a new limit only for an observed problem or a real platform
risk). The bot's one daily free amount bounds our cost. Watch `events_7d` and `heard_7d` in the `servers` tool.

## 4. What changes server-side

| Piece | Change |
|---|---|
| Link | Migration `bot_public_links` (bot, code, on, made_by, made_at, off_at). `GET /b/:code`: the page and Discord's preview. `GET /b/:code/add`: Discord's screen, state with the code, expiry and requested permissions (never the bot or owner id), no session. |
| Callback | A `use` branch in `/auth/install/callback`: exchange, the checks in step 4, `directory.guildInstalled`, and a signed channel pick with the code, guild and granted permissions. A pending add is consumed with the binding (never `bots.add` or an owner install). |
| Bindings | `bot_public_servers` keeps the installer and granted permissions beside a binding, written in one transaction. `bot_public_adds` keeps pending picks separate and prevents replay after removal. `bot_public_blocks` (bot, guild) for Remove. |
| Host | In public servers, the capability check also needs `granted`, and Safety limits stay at their defaults. |
| Credits | None: other servers spend from the bot's `bot:<id>` like its own. |
| API | `PUT` and `DELETE /api/bots/:id/public` (owner only), `POST /api/bots/:id/public/code`, `GET /api/bots/:id/servers` with other servers, and Remove (unbind and block). |
| Discord | `/camel add` autocomplete also lists bots already in the server. |
| Notices, ops | Owner notices: added to a server. Funnel events `public_link` (view, add, done) and sign-ups with ref `public-<code>`. The kill switch. |
| Web | The switch and link in "Let people use", Other servers, the publish card's line. On Camel's app the row stops saying "Only you can add". |

## 5. Options

| Option | For | Against |
|---|---|---|
| **A. Keep "set up its own app"** (today) | Nothing to build. Discord holds the owner's app responsible, not camelBot. | Every tester's goal ends in Discord's Developer Portal. Most owners on Camel's app won't go there, so their bots don't spread. An own-app bot posted publicly already spends the owner's one bucket, so the cost problem is there too. |
| **B. Public link on Camel's app, open to anyone** (this doc) | One link, one Discord screen, no account for strangers. Mostly reuse: the install callback, pick page, bindings, `/camel remove`, server settings, per-server storage, rewards. The page is the first tracked path from a bot to a new maker. | camelBot answers to Discord for every public bot. Per-server consent to build. A popular public bot uses its owner's free AI and credits. About two PRs (server, web). |
| **C. B, with the owner approving each server** | Owners see every server first, and a bad bot spreads slower. | The stranger finishes Discord's screen, then waits. Owners at school answer hours later. More states (waiting, expired, refused). Not what testers asked for. It could be an "Ask me first" setting on B later. |
| **D. Make own-app setup easier instead** (a guided "Get a public link" that checks each Developer Portal step) | No shared-app risk, and the bot has its own name everywhere. | Still about ten minutes in the Developer Portal and a token to handle, so it helps the few who start. Worth doing anyway for bots that outgrow Camel's app. |

**Recommendation: B.** Put per-server consent in the first version, not later, and set no cap on servers. (Proposed: team first behind a flag. Decided: on at merge, `PUBLIC_LINKS=off` to roll back.) Measure link
views, adds, bots used within 7 days of an add, public bots' AI spend and paid spend, reports, and new makers from
`public-<code>`.

## Consent after an add

An other server stays an other server when its owner or an editor adds channels there. Only leaving removes its
consent row. An owner's existing binding keeps its picked channels when someone uses the public link there.
A grant through `/b/<code>/add?guild=` first lists new abilities, then seals that list for Continue to Discord.
The callback merges only that consent. Publishing more capabilities does not grant them in existing other servers. A missing managed camelBot role grants nothing;
the redirect's permission field is never evidence of consent. The page lists capability phrases, not permission names.

Calls into an other server, including reads, need an event or schedule from that same server. DMs there can go only
to that event's person. Automatic voice bindings permit commands but do not open channels for history or posting.
Roles and channel overwrites cannot grant more permission bits than that server agreed to.

While any other server remains, releases keep `storage: "server"` and names stay outside the public reserved list,
even with the link off. Bot names and profile display names share two renames an hour; command syncs to other
servers run in the background.
A team block prevents turning on or replacing the link, drops events from other servers and DMs except the owner's
and editors', and ends other-server voice calls.
`public off --remove` removes all other bindings in one transaction; command syncs follow in the background.
`public unblock` lifts the team block without turning the link on.

Owners and editors see the installer's name only. Reports store HMAC-SHA256 of the UTC day and address with a
dedicated key derived from the session signing secret via HMAC of the fixed label `camel-bots:public-report:v1`.
The signer's key is never used directly. Owner DMs escape server names and other stranger text as Markdown.

## Open items

- A publish rate limit for bots with other servers; command syncs already send only diffs.
- `/b/:code/add?guild=` reveals the union of released permissions for a server id.
- Persona impersonation.
- `/camel add` accepts channel-level Manage Channels.
- An event that began while the link was off and the bot had no other servers isn't checked against a server a
  stranger adds before it ends (at most an event's length, after the owner turns the link on).
- Agent replies streamed into DMs record no origin server, so a stranger's reply to one uses the owner's budget.
