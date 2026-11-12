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
  log events need its consent. Owner and editor binds there never lift its consent. Member pages there admit members
  when the released manifest has `storage: "server"`; one-database bots require managers. Server settings require managers.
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

## Own-app pages, Terms and Privacy (P6)

Every available About page has `/b/<code>/terms` and `/b/<code>/privacy`. On Camel's app they follow the existing
Anyone can add switch and its release, name and per-server-storage checks. On an own app the page needs a release
and an unreserved name, but no switch or per-server storage. `GET /api/bots/:id/public-link` makes a code on first
need (`insert … on conflict do nothing`, made by the owner, `on=false`). Retrying the GET keeps the code. That
insert cannot turn Anyone can add on if the bot moves back to Camel's app. An own-app code cannot be replaced:
`409 link_fixed`. Turning on Camel's switch still returns `409 own_app`.

`PublicLinks.page()` checks public reads, pictures, referrals, reports and texts. `live()` still admits only Camel's
app: the shared-app callback, pending picks and binds never accept an own-app code. An own-app page's Add link is
`/b/<code>/add`, with no signed token; it redirects to the same Discord install URL as Settings, using the released
manifest's own-app permissions. Joining the app binds every channel through the existing `bindJoined` path.
Commands on its page omit the Camel bot prefix (`/roll`, `/game score`).

On an own app with one database, a server owned by neither the bot's owner nor an editor shows non-owners only
generated Settings. Managers can open it when the bot has server fields; ordinary members get no page. Missing or
null `app_guilds.owner_id` counts the same way. Per-server storage keeps custom pages available by their access level.
The bot's owner and editors keep full page rights outside link-added servers.

The owner's and editors' `PublicLink` response adds `page`. It is null when public links are disabled or a Camel's-app
page is unavailable. A refused own-app page carries `why` (`not_live`, `name_reserved` or `team_blocked`) with null
`url`, `terms` and `privacy`, so the card can explain the refusal. Otherwise:

```ts
page: {
  url: string;
  ownApp: boolean;
  portalUrl: string | null; // own app's General Information page; owner and editor responses only
  terms: { url: string; edited: boolean; updatedAt: string };
  privacy: { url: string; edited: boolean; updatedAt: string };
  why?: PublicLinkWhy;
}
```

`GET /api/public-bots/:code` adds `ownApp`. `GET /api/public-bots/:code/terms` and `/privacy` need no account:
`{ code, ownApp, bot, kind, text, facts, updatedAt }`. `bot` is the existing public look, never its id or owner.
`text=null` means the ready-made text. `facts` has `storage` (`bot` or `server`), `sharedData`, `messages`
(`none`, `all`, `addressed`), `dms`, `history`, `members`, `presence`, `listen`, `recordVoice`, `ownApp`, `reactions`,
`edits` and `voice`. Facts appear only with the ready-made Privacy Policy, never with Terms or owner text. They use the
released manifest and handlers, including the existing carried DM setting for old releases with no `dmChat` flag.
DM commands alone do not add the DM-message sentence. Presence on Camel's app also needs `SHARED_PRESENCE=on`.
Every `updatedAt` is a UTC date (`YYYY-MM-DD`), with no time. It is the owner's edit date, or for ready-made text
the later of the release date and `LEGAL_TEXT_DATE` in bot-legal.ts. Bump that constant when the wording changes.
New fields on existing web response schemas (`page`,
`ownApp` and the new facts) are optional for older nodes during deployment; `facts` itself and `page.why` are optional too.

`PUT /api/bots/:id/public-texts/:kind` takes `{ text }`; `DELETE` restores the ready-made text. Both are owner only
and return `PublicLink`. Text is NFC, LF, trimmed, with controls, format characters and default-ignorable characters
removed. Tabs, newlines and U+FE0E/FE0F stay; U+200D stays only between two Extended_Pictographic emoji, including
when a variation selector or skin-tone modifier follows the first emoji (❤️‍🔥, 🏳️‍🌈, 👩🏽‍💻).
U+2028/2029 become newlines; lines of blanks, including U+2800 and combining marks alone, count as empty.
Blank lines collapse to one. Runs of combining marks are cut to three before and after NFC, so normalization cannot
reorder a long hostile run. After NFC, each grapheme cluster is cut to 16 code points with `Intl.Segmenter`,
created on first use. Drop a trailing joiner if the cut leaves one, then re-segment the kept end with the next
piece and cut again in a bounded loop: a virama or Prepend letter left at the cut must not undo the cap.
Emoji sequences fit; unbounded clusters cannot force a wide line.
Empty text also restores the ready-made one. Saving the same normalized text writes no text row
and records no change. The cap is 20,000 Unicode code
points per normalized text, as Postgres counts them. The request schema also refuses more than 40,000 UTF-16 code
units before cleaning, to bound the work; owner and team-block checks precede cleaning. Oversize is `400 text_too_long`,
with its size and a request to shorten it, and `limitHit("public_text_chars")`. Texts belong to the bot, so replacing its code keeps them.
`public_text` history records `{ kind, chars }` or `{ kind, reset: true }`, never the text.
Shared page lookups load only text-presence flags and dates. Only the text read and save paths fetch a body,
for the requested kind; no-op comparisons stay inside the bot's lock.

`src/shared/bot-legal.ts` keeps the English sentences and `legalText(kind, name, facts, say)`; the web can supply
`t()` as `say`. Retention wording describes normal cleanup, not a promise that an outage cannot delay it. Recording
expiry is the 30-day retention requested of camelRun; copied or posted files follow their destination's retention.
Separate databases do not promise that bot code cannot copy or share data. The AI sentence is conditional and always
present: the manifest cannot reveal `ctx.ai` calls. The sentence about other websites and services is always present
too. Maker access includes editors, usage for 30 days, logs deleted after 7 days and copies the maker and editors can keep.
They see server names on either app; only Camel's app adds the installer's Discord name. On its own app, the policy
also says its maker holds the app and can read past and new messages in every channel it can see, outside camelAI.
The host policy is the existing `PRIVACY_URL` in shared/legal.ts.
The proposed AI-chat retention sentence is omitted: the local camelRun code/docs do not specify a 30-day chat rule.
camel-bots has its own 30-day idle-agent sweep (`src/app/turns.ts`, `src/app/agents.ts`); that is not a camelRun default.

Discord's fetcher receives fixed Terms/Privacy title tags, never the owner's policy in tags. Other GETs receive
the web app with a fixed title, `robots noindex`, `format-detection` off (no phone, email or address links), and an
escaped `<noscript>` copy of the text, date and, for an edited text, "Written by {name}'s maker, not camelAI." before
and after it. Owner text is plain text; HTML and web addresses are never interpreted or linked. Both copies keep at
most 500 line breaks (`PUBLIC_TEXT_BREAKS`; the rest are spaces), and saving turns a run of more than 8 blanks inside
a line (NBSP, U+3000, U+2800, other spaces) into one space. The web page reads pasted Markdown as its words: `#` lines
are headings, `- ` and `* ` lines a bullet list, `**bold**` and `__bold__` plain words; never a link. Dead Terms/Privacy URLs and failed preview reads fall through to the plain web app,
including percent-encoded paths; malformed public paths return 404 before reaching the web server. Public API reads
return 404 for dead links, and page/live lookups reject codes outside `^[a-z0-9]{1,32}$` before querying.
W1/W2 add the readers, translations and editing controls after this server work.

Reports accept `page: about | terms | privacy` (default `about`). The existing five-per-minute report limit stays.
`scripts/ops.ts public <bot>` includes own-app pages, text lengths and edit dates, and reports' pages; no policy
body. `public off` makes public page and policy API reads return `404 link_off`, and refuses text writes. `--remove`
removes and blocks all other-server bindings, including ones kept through a move to an own app. Remove in the owner's
list also removes that other server and blocks re-adds on Camel's app; bindings with no other-server row stay alone.
On its own app, Remove only unbinds; the app stays in that server, answering mentions and commands, until a server
admin kicks it. Making the app private in Discord's Developer Portal prevents new adds, but does not remove
existing installs.
While the team's link block is set, dispatch drops events from servers with an other-server row or a team-created
server block, and DMs from people other than the owner and editors. Servers added directly through an own app have
no other-server row, so a team block does not stop their guild events. Pause the bot to stop it everywhere.
Page access separately checks app server ownership and the released storage and config on every request. Closed
managers cannot run page data handlers or methods; their server settings access stays. Link-added servers keep their
own rule above. No new other-server rows are written for this check.
`public unblock` restores the same own-app addresses, but never restores removed bindings. An own-app row with
its switch off and `ever_public=true` is a dead Camel link: `page()` refuses it with `link_off`, however it got there.
The owner's read replaces that code with 10 lowercase letters or digits, clears `ever_public`, resets `made_at`
and `changed_at` together, keeps any team block, and records `public_link_code`. Repeated reads keep the new address.
Attaching an app with the switch on keeps the code and clears `ever_public`. Turning on Camel's switch or detaching
an app with the switch on sets `ever_public=true`. New-node off paths (owner, team or breaker) also set it if the
code was on and the bot had no app, and clear it if the code was on with an app, preserving that own-app address.
Unblocking leaves it alone. Old-node writes during deploy or after a rollback are not covered.
A code made for an own-app page stays through removing and reconnecting the app, including after a block and
unblock, unless it becomes a live Camel link and is then turned off. Texts stay through either move. The unshipped
public-text migration adds `ever_public` and backfills it from `"on" or changed_at > made_at`, except own-app rows
whose switch is on start with `ever_public=false`. It changes no codes; the owner's next read handles dead ones.

After deploy, once old nodes stop, run this read-only check (expect 0 rows). It covers bots on either app: an old
node can turn a Camel's link off and the owner attach an own app before the check runs.

```sql
select l.bot from bot_public_links l where not l."on" and not l.ever_public and l.changed_at > l.made_at and l.changed_at >= (select applied_at from schema_migrations where name = '202611102104_public_texts.sql')
```

`schema_migrations` records full filenames in `name` and timestamps in `applied_at` (`src/db.ts`); no query changes
are needed. An operator reviews any rows with `bot_changes` as the guide and sets `ever_public` only for a row whose
off came while the bot was on Camel's app, with no `app_moved` between `public_link_on` and that off. Leave own-app
rows that the team or the breaker turned off alone: their codes are own-app page addresses (the breaker writes no
`bot_changes` row). Do not update blindly: own-app codes blocked and then detached in the window can also match.
Repeat this check after any rollback and redeploy. Include it as a post-deploy step in the PR text.

Own-app pages map 0 to o, 1 to l and rn to m on both the name and every known name, with comparison sets built once.
Whole-name `knownName` matches (including an optional `bot` suffix) use that mapping after `nameKey` normalization.
For Camel's names, split the normalized name into words on non-letters/digits and map each word: refuse a word or
two neighbouring mapped words joined equal to `camelbot`, `camelbots`, `camelai` or `camelbuilder`, and a single
mapped word that contains `camelbot`, `camelai` or `camelbuilder`. On Camel's app the same camel-word rule refuses
turning a link on (409 `name_reserved`, and Settings says so while it is off); a link already on keeps working, and
while it is on (or the bot is in other servers) a rename to such a name is refused (`PATCH /api/bots/:id`, and every
rename through `publicRename`), as is a move back to Camel's app under one. Remove app renames a camel-looking name as
it renames a known one. An own-app page shows its app's Discord avatar, else the emoji, never a picture uploaded on
Camel's app. An
own-app page checks the bot's name only: the display name of Camel's-app server look, hidden on its own app, doesn't
count there, and its About is the app's About me (its Discord description), else the bot's description. The public
reserved names still apply. `camel`
alone, `camel-dice`, `camel-support`, `camel-bottle`, `camel-botany`, `camel-aid` and `camel-air` are allowed;
`camel-bot`, `camel-ai`, `official-camelbot`, `carnelbot`, `camelaiofficial`, `camelbot2`, `camelBot™`, `rnidjourney`
and `midjoumey` are refused. Other known names match only as a whole, so `mee6-premium` stays allowed. No other
look-alike mappings or role-word rules apply. Camel's-app links keep their existing name checks; the own-app checks
do not disable existing Camel's-app links.
The own-app name refusal is "Pick a name that doesn't look like camelBot's, Discord's or another bot's."
`OWN_APP_PUBLIC_NAME_RESERVED` in `src/shared/known-names.ts` exports that copy for W1. The current page response
contains only `why: name_reserved`; W1 must display the shared sentence. Camel's-app refusal wording stays unchanged.
`PUBLIC_LINKS=off` disables public pages, add flows and text writes; the owner's existing read/removal
paths stay available for rollback, with `available=false` and `page=null`.

Assumption for Discord's policy fields: they are two public HTTPS URLs in General Information that a checker or a
person may open; no machine-readable policy format is claimed. This has not been tested against an App Directory
review. Server tests cover access, release-only facts, own-app flow separation, normalization, persistence, blocks,
the cap, history and hostile text in the HTML fallback. Run them and regenerate OpenAPI on the Sprites pool.

## Open items

- A publish rate limit for bots with other servers; command syncs already send only diffs.
- `/b/:code/add?guild=` reveals the union of released permissions for a server id.
- Persona impersonation.
- `/camel add` accepts channel-level Manage Channels.
- An event that began while the link was off and the bot had no other servers isn't checked against a server a
  stranger adds before it ends (at most an event's length, after the owner turns the link on).
- Agent replies streamed into DMs record no origin server, so a stranger's reply to one uses the owner's budget.
