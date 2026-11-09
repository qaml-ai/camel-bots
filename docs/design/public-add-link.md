# A link anyone can post, for bots on Camel's app

Status: approved by the founder on 2026-11-09 ("full steam ahead"), being built. Facts checked against main at
`b78ff8e7` and PR #738 (merged since), which added the "Let people use {name}" row to Settings.

Decided: option B below; other servers get $1 of free AI a day per bot (`GUEST_DAILY_USD`); the owner's name never
shows to strangers; on for everyone at merge (a merged feature is on), with `PUBLIC_LINKS=off` as the rollback.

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
   `bot-<id>`).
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
  `bots.add` does. **It also needs per-server storage**, so one server's data never shows in another.
- **Turning it on says, once:** other servers get their own free AI each day and never use your credits, your bot's
  secrets (API keys) work there too, and publishing updates it there too.
- **Other servers** is a list with each server's picture, name, members, who added it (their Discord name) and when,
  people who used it this week, and AI used today. **Remove** takes the bot out and keeps it out of that server.
- **Notices.** "mochi was added to Cool Server (1,240 members)" comes as a DM for the first few servers, then as one
  line a day (owner notices). The publish card says "Goes live in 12 other servers too."
- **Off again:** the link stops at once, and it asks whether to remove the bot from the other servers too (default:
  keep). **New link** replaces the code, for a link posted somewhere it shouldn't be.
- **Strangers never see the owner's name** (owners are often teens). The page has **Report** instead.

## 3. Abuse and cost limits

**AI cost.** With one bucket, a public bot in a busy server would use the owner's $1 by morning, then their bought
credits, and their own server would go quiet. So:

- Events from servers the owner or an editor didn't add spend from a second bucket, `guest:<id>`. Its free amount is
  `GUEST_DAILY_USD` (proposed: $1) and its paid limit is 0, so other servers never spend the owner's credits. The
  owner's servers keep `bot:<id>`. This copies `decide:*` today ($0.25, paid limit 0) and is camelRun configuration
  only (`allowances()`, `paidSettings()`).
- What it costs us is at most the guest amount per public bot a day. A bot at that ceiling every day costs about $30 a
  month, and 100 of them about $3,000. With the month projected at $6.8k, the $10k cap needs raising before many public
  bots are busy. `camelrun_spend` already warns at 50% and alerts at 80%.
- One catch: agents and voice sessions take their bucket when they are made, and runs camelRun starts itself use it.
  A bot's agents and voice calls in other servers need their own, made with the guest bucket. Otherwise they bill
  `bot:<id>`.
- When guest AI runs out, AI calls in other servers fail as they do at any budget line. The owner notice says
  "used today's free AI for other servers".
- Later, if owners ask, a "Let other servers use my credits" switch. It needs a per-person paid limit per bucket in
  camelRun (Miguel).

**Destructive bots.**

- The moderation breaker already counts per bot across all its servers (20 bans or kicks, 5 channels, 5 roles, and so
  on, in 10 minutes). In other servers only its defaults apply, never the owner's raised Safety limits.
- **Consent per server.** The host checks only the bot's manifest (`requireCapability`), and camelBot's role is the
  union for every Camel bot in the server. So an update that adds `moderation` to a public bot could ban people in a
  server where another Camel bot was granted Ban Members, though nobody there agreed to it for this bot. Fix: the
  binding keeps the capabilities granted when it was added (from the permissions Discord returned). In other servers
  the host refuses one outside that set until a manager there grants it, with the Grant button `/camel add` shows
  today.

**Content, scams, impersonation.**

- **Report** on the public page goes to `scripts/ops.ts reports`.
- A team kill switch turns the link off and takes the bot out of every other server. It's a new write command in the
  ops CLI, run only on the operator's word.
- Names are already unique among Camel bots in a server. The reserved list is only camel, help and settings: add
  well-known bot names and words like discord, support, admin and mod for public bots.
- Discord holds camelBot responsible for every public bot. A breaker trip on Camel's app is already `platform_fault`.

**Privacy.** The page tells the server's manager: "Its maker can read its logs, which include messages it reads in
your server." Own-app bots are the same, but it should be said.

**Load.** Big servers' messages share the gateway, the inbox (#552) and the shared app's 50 REST calls a second.
There's no cap on servers per bot in v1 (AGENTS.md: a new limit only for an observed problem or a real platform
risk). The guest bucket bounds the cost. Watch `events_7d` and `heard_7d` in the `servers` tool.

## 4. What changes server-side

| Piece | Change |
|---|---|
| Link | Migration `bot_public_links` (bot, code, on, made_by, made_at, off_at). `GET /b/:code`: the page and Discord's preview. `GET /b/:code/add`: Discord's screen, state `{k: "use", b, l}`, no session. |
| Callback | A `use` branch in `/auth/install/callback`: exchange, the checks in step 4, `bots.bind` (never `bots.add`), `recordInstall` with via `public`, `directory.guildInstalled`, and the pick page with a `use` claim. |
| Bindings | `discord_bindings` gets `added_by` (Discord id), `added_public` and `granted` (capabilities at add). New `bot_blocked_servers` (bot, guild) for Remove. |
| Host | In public servers, the capability check also needs `granted`, and Safety limits stay at their defaults. |
| Credits | A `guest:*` allowance and paid limit 0. The bucket is picked per event from the binding. Guest-keyed agents and voice sessions. `bot_ai_spend.guest_usd` for the dashboard. |
| API | `PUT` and `DELETE /api/bots/:id/public` (owner only), `POST /api/bots/:id/public/code`, `GET /api/bots/:id/servers` with other servers, and Remove (unbind and block). |
| Discord | `/camel add` autocomplete also lists bots already in the server. |
| Notices, ops | Owner notices: added to a server, guest AI used. Funnel events `public_link` (view, add, done) and sign-ups with ref `bot-<id>`. The kill switch. |
| Web | The switch and link in "Let people use", Other servers, the publish card's line. On Camel's app the row stops saying "Only you can add". |

## 5. Options

| Option | For | Against |
|---|---|---|
| **A. Keep "set up its own app"** (today) | Nothing to build. Discord holds the owner's app responsible, not camelBot. | Every tester's goal ends in Discord's Developer Portal. Most owners on Camel's app won't go there, so their bots don't spread. An own-app bot posted publicly already spends the owner's one bucket, so the cost problem is there too. |
| **B. Public link on Camel's app, open to anyone** (this doc) | One link, one Discord screen, no account for strangers. Mostly reuse: the install callback, pick page, bindings, `/camel remove`, server settings, per-server storage, rewards. The page is the first tracked path from a bot to a new maker. | camelBot answers to Discord for every public bot. A new bucket and per-server consent to build. Up to the guest amount a day per public bot. About two PRs (server, web). |
| **C. B, with the owner approving each server** | Owners see every server first, and a bad bot spreads slower. | The stranger finishes Discord's screen, then waits. Owners at school answer hours later. More states (waiting, expired, refused). Not what testers asked for. It could be an "Ask me first" setting on B later. |
| **D. Make own-app setup easier instead** (a guided "Get a public link" that checks each Developer Portal step) | No shared-app risk, and the bot has its own name everywhere. | Still about ten minutes in the Developer Portal and a token to handle, so it helps the few who start. Worth doing anyway for bots that outgrow Camel's app. |

**Recommendation: B.** Put the guest bucket and per-server consent in the first version, not later, and set no cap
on servers. (Proposed: team first behind a flag. Decided: on at merge, `PUBLIC_LINKS=off` to roll back.) Measure link
views, adds, bots used within 7 days of an add, guest AI spend, reports, and new makers from `bot-<id>`. Later the
same guest rule could cover own-app bots that joined servers through their public invite (`Binding.joined`).
