# RP community: departments, duty, sessions and discipline

Running a roleplay community's staff and sessions: police, fire and medical servers, military units, factions and
staff teams. Departments and their ranks are Discord roles, and a roster panel stays current with them. Members clock
in and out of duty, and get a weekly quota and a leaderboard. Hosts start sessions now or with a vote, with a live
post, pings for those who asked, and attendance. Department command gives notes, warnings, strikes and suspensions
that expire. An optional plug-in reads a private game server's live data.

This is a **combo** of four small modules, plus the applications module, and one opt-in plug-in, because people build
parts of it alone ("a shift tracker for my cafe staff", "staff infractions and promotions") as often as the whole:

| Module | Id | Command group | Tables / customIds / forms | Flags |
|---|---|---|---|---|
| Departments, ranks, roster, callsigns, service records | `roster` | `roster` | `roster_…` / `roster:…` / `roster-…` | `roles`, `members` |
| Duty, shifts, quotas, leaderboard | `shifts` | `duty` | `shifts_…` / `shifts:…` / `shifts-…` | `roles` |
| Sessions: vote, live, attendance | `sessions` | `session` | `sessions_…` / `sessions:…` / `sessions-…` | none (its Hosts check reads roles with `fetchMember`, which needs no flag) |
| Staff discipline | `discipline` | `discipline` | `discipline_…` / `discipline:…` / `discipline-…` | `roles` |
| Live game server data (plug-in, opt-in) | `erlc` | `erlc` | `erlc_…` / `erlc:…` / none | `erlc` (its private server's logs; asks servers for nothing); `erlcCommands` only with `COMMANDS` |

Catalog: modules with `order` roster 71, discipline 72, shifts 73, sessions 74, erlc 75 (after events at 70; none
has a message handler or an agent, so the place only keeps every order unique, [seams.md](seams.md)); combo
`rp-community` =
applications, roster, shifts, sessions, discipline (the founder's call: 35 of the 101 take applications). All have
`staff: true`. The four RP modules have no `message` handler; applications reads messages in its own threads (one
query a message, section 8). Each module works alone; together they share through core v2's event bus (section 8).
The plug-in's id is named for the game API it calls; every word people see says "your private server".

**Permissions the combo asks servers for:** Manage Roles (`roles`), the Server Members intent while Discord allows it
(`members`), and, for applications' private threads, Manage Channels and Manage Threads (`channels`). Nicknames
(`moderation`) and DMs (`messages`) are off in code (section 6).

Catalog summaries (one line each, for the builder's tool description):

- `roster`: "Departments whose ranks are Discord roles in role order (presets for police, sheriff, fire, medical,
  dispatch, military, staff), a live roster panel, callsigns, promotions, demotions and removals checked against the
  chain of command and posted, service records, a daily role check."
- `shifts`: "Duty clock in, break and out from a board, an on-duty role, a still-here check that clocks out forgotten
  shifts, hours per week and month, a leaderboard, weekly quotas and report, logged staff edits."
- `sessions`: "Roleplay sessions: start now or with a vote; a live post with the join code that pings who voted or
  asked; need players, full, attendance, end. Planned sessions with sign-ups are the events module's."
- `discipline`: "Staff discipline separate from moderation: notes, warnings, strikes and suspensions that take and
  give back ranks, with expiry, a notice in a staff channel, revoke, and records."
- `erlc`: "Opt-in live data from an ER:LC private server through camel, its key a bot secret: players, queue and
  join code on session posts, a status command, and its in-game commands and mod calls posted in channels. Read-only;
  in-game commands from Discord are a code switch."
- combo `rp-community`: applications, roster, shifts, sessions, discipline.

## 1. Who it's for

**From production** (1,721 published bots, 2026-10-28):

- 101 bots are roleplay community bots (`rp_community_ops`). 53 of them were used by people other than their owner
  in the last 7 days (836 people). 133 bots are tagged police roleplay (76 of them among the 101) and 22 military
  roleplay.
- 54 of the 101 are also staff management bots (`staff_mgmt`, 165 in all), 40 run tickets, 20 moderation, 19
  announcements, 16 verification and 10 game integrations. The template must sit next to those.
- **What people ask for** (the template report's shares of summaries, lower bounds): rosters and ranks 53%,
  applications 31–50%, live game data 25%, sessions 23%, promotions 22%, duty and shifts 11–14%, infractions 10%. My
  own keyword count over the 101 one-line summaries: tickets 40, applications 35, departments and
  factions 29, live game data 26, sessions 24, rosters and ranks 23, verification 19, duty and shifts 16,
  infractions 11, dispatch 8, training 8, leave of absence 3, callsigns 2.
- Outside roleplay, the same parts are asked for alone: duty time for admins "with automatic clock-outs after
  inactivity" (3 bots), guard and driver shifts, a mechanics' workshop with shifts and ranks (14 other users), and
  several staff teams' promotions and infractions.
- What these bots use: database 87, roles 84, channels 65, timers 55, members 51, moderation 46, web fetch 40,
  forms 37, AI agents 28 and AI 16 (mostly help and dispatch roleplay).
- 67 of the 101 run on their **own Discord app**, and 66 are in one server. The median bot's biggest server has 12
  members; the largest 1,615. So the bot's owner is usually the community's own staff, and it must work at 12 and at
  5,000.
- A roleplay bot's scheduled session post failed 1,791 times in 30 days ("this bot isn't added to channel
  #session"). Session posts go through `core.post`, which stops and says why.
- Bots asking for a safe place for an outside API key: issue #473, 4 people (Twitch, Gemini, an image API, a bot
  list). camel's bot secrets (`ctx.secrets`) closed it, and the plug-in's key is one (`ERLC_SERVER_KEY`).

**The jobs it does for a server**

1. Show who is in which department at which rank, with callsigns, always up to date.
2. Promote, demote, move and remove people fairly, with a reason and a record, and only within the chain of command.
3. Track duty time, make sure people do their hours, and catch forgotten clock-outs.
4. Gather players for a session, tell them when it's live, and record who came.
5. Keep staff discipline separate from member moderation: warnings, strikes and suspensions that expire.
6. Optionally show the game server's players and join code in Discord.

**Who touches it**

- **The owner** describes it to camel-builder ("a police RP bot with ranks, shifts and sessions"), sets up departments
  in about a minute each, and posts the roster and the duty board.
- **Department command** (the top ranks of a department, "Captain and above") promote, demote and discipline people
  below them in their own department.
- **Hosts** start sessions. **Staff** (the General page's staff roles, and the owner) do everything within their own
  place in the role list, and fix shifts.
- **Members** clock in and out, vote in and join sessions, and check their hours and record.

## 2. What's out there

At genre level, from bot listings, docs and our own bots' summaries:

- **All-in-one roleplay management bots.** A web dashboard for setup. Shifts with types, breaks, an on-duty role, a
  weekly or monthly leaderboard, quotas in hours per role, and staff tools to add time, force someone off duty or void
  a shift. Infractions with types (warning, strike, demotion, termination, "under investigation"), suspensions that
  take staff roles for a time, appeals, and "you can only punish ranks below you". Promotions with an announcement,
  where giving the role automatically is often **off by default** because supervisors promote friends. Leave of
  absence requests. Session commands (start-up, vote, full, boost for players, shut-down) that ping a role. Paid tiers
  for quotas, more types and branding.
- **Shift-only bots.** Hours leaderboards for the week, month and all time, an on-duty role, separate boards per
  department, pay rates per role, a ping for people who may have forgotten to clock out, an audit history of edits.
  Forgotten shifts are usually ended by a fixed cap (12 hours is common on free tiers), which still credits 12 hours
  to someone who clocked in and walked away. Staff bots add "activity checks" (press a button by Friday).
- **Roster bots.** Role-based rosters that update themselves, and game group rank sync.
- **Game integrations.** Player lists, join codes, kill, join and command logs, staff calls, in-game commands from
  Discord.

**What admins like:** one place for staff work, weekly leaderboards, quotas that make inactivity visible,
automatic role changes, session pings that bring players.

**What they complain about:** setup on a website takes long; key features are paid; forgotten clock-outs give people
10-hour shifts; a bot that "can't give that role" without saying why (role order); rosters that go stale when someone
changes roles by hand; supervisors abusing promotions; session pings to a whole role, many times a day; game
integrations that break silently when the key changes or the API rate-limits.

**Discord's own features.** Roles, their order and colours; hoisted roles group the member list, which is a basic
roster without ranks in order, callsigns, open spots or history. Scheduled Events have "Interested", no votes, no
live post and no attendance. Discord has no duty tracking and no staff records. So: ranks **are** Discord roles in
Discord's order (never a second list to keep in step), and everything else adds what Discord lacks.

**The game's server API** (apidocs.erlc.gg, read 2026-10-28; check again before building):

- `GET https://api.erlc.gg/v2/server` with the private server's key in the `server-key` header. Query flags add
  `Players` (team, `Name:Id`, in-game callsign, location, wanted level), `Staff`, `Queue`, `JoinLogs`, `KillLogs`,
  `CommandLogs`, `ModCalls`, `EmergencyCalls`, `Vehicles`. The base answer has `Name`, `CurrentPlayers`, `MaxPlayers`,
  `JoinKey`. In-game commands are a POST, 1 per 5 seconds.
- The key needs the game's paid API pack. Whoever holds it can run commands in the game server and read all its data.
- Without a global `Authorization` key, access is meant for a server owner calling the API for their own server, with
  much lower limits counted per IP and per server key at once. Serving several servers without authentication gets
  403 with code 2005, and shared hosts with many apps on one IP are not supported. **Every camel bot's `ctx.fetch`
  leaves through the same NAT addresses**, so reliable access needs camelBots registered as the game's public
  application. An app that serves more than one server must use one. camel is registered (below).
- A public application is made in the game's API dashboard. It must keep a description, a feature list, a privacy
  policy and terms up to date or risk suspension; its global key is shown once. GET requests with the global key share
  one rate limit across every server the app serves. In-game commands through a public app need the server owner to
  authorize it with a link.
- 429 answers carry `Retry-After`; repeated 400, 401, 403 or 404 answers block the app from that server, and in
  extreme cases from the whole API. Repeated 403s for one key usually mean its owner made a new one. Breaking the
  rules can mean API access revoked for good. When a bot leaves a Discord server, requests with that server's key must
  stop.
- Event webhooks (emergency calls, `;` commands) need an HTTPS endpoint that checks Ed25519 signatures, which
  `ctx.crypto` can't (HMAC only).

**camel does this for bots now** (main, e5cf5469, docs/operations/roblox.md): `ctx.roblox.erlc()` reads with the
private server's key from the bot's secret `ERLC_SERVER_KEY` and camel's own application key (ERLC_API_KEY) on
camel's side, one shared read every 5 s per server, PRC's limits kept per bucket, and a key PRC keeps refusing rested
10 minutes. The logs (joins, leaves, kills, commands, mod calls, emergency calls) reach bots as `erlc` events, read
every 10 s for every bot that hears them. In-game commands need the manifest's `erlcCommands`, one per 5 s per server,
with kicks and bans counted toward camel's runaway limit.

FiveM servers answer on plain `http://…:30120`, which `ctx.fetch` can't reach (https only). A public server list
answers by join code over https without a key, unofficially. That is a later plug-in (section 14).

## 3. Principles

1. **Ranks are Discord roles, in Discord's order.** A department's ranks are the roles staff pick (or the bot makes),
   ordered by where they sit in Server Settings › Roles. Rank order, promotion checks and the roster all read that
   order live, so moving a role in Discord re-orders the ranks, and a rank's name is its role's name.
2. **The chain of command is checked every time, the way Discord checks roles.** Department command can only change
   ranks below their own, to ranks below their own, in their own department, never their own. Staff can do anything
   in any department, but, like Discord's own Manage Roles, only with roles below their own highest role (the owner
   has no limit). Forms open before the bot runs, so every submit checks again with fresh roles.
3. **The roster can't go stale quietly, and the roles win.** Changes made through the bot update roles, the record
   and the panel in one go. Changes made by hand in Discord are found the next time the bot sees that member and by a
   daily check. When the roster and the roles disagree, the roster follows the roles and never undoes a hand change.
4. **Duty time is honest.** Breaks don't count. After 2 hours on duty the bot asks "still here?", and no answer in 15
   minutes clocks them out at the time it asked, so a forgotten clock-out counts 2 hours at most, not the 12 that
   common bots allow. One tap clocks them back in. Every staff edit to someone's time is logged and shown on their
   hours.
5. **Pings people asked for.** Bots ping people, not roles. Sessions ping those who voted or pressed 🔔 Ping me for
   sessions. Rank changes and discipline ping the person they're about, in a channel (never a DM by default).
6. **Records are exact, so no AI.** Ranks, hours, sessions and discipline are counted by code. The RP modules spend
   nothing from the AI budget, and nothing stops when it runs out (applications' optional AI notes are its own).
7. **Fewest permissions.** The RP modules ask for Manage Roles only, plus the members intent while Discord allows it
   (the combo adds applications' Manage Channels and Manage Threads). Nicknames (which ask for Kick, Ban, Timeout and
   Manage Nicknames) and DMs (Manage Messages) are code switches, off by default.
8. **A game key never goes in code, chat or the database.** It is the bot secret `ERLC_SERVER_KEY`, which the bot's
   owner saves on the bot's page and camel uses on its own side, so the bot's code never sees it (section 5.12).

## 4. Out of the box

**The moment it's added**, nothing is posted and nothing in the server changes. These commands work (`/…` is the
bot's command, `/mochi` on the camel app):

| Command | Who | What |
|---|---|---|
| `roster departments` | Manage Server (`requires`), private | The departments builder: presets, ranks, callsigns, who can change ranks; posts the roster. |
| `roster member [member]` | anyone, private | A service record. For department command and staff, also promote, demote, remove, callsign, add. |
| `duty clock` | anyone, private | Clock in, take a break or clock out; your time this week. |
| `duty hours [member]` | anyone, private | Duty time this week, last week, this month, all time; recent shifts. |
| `duty top` | anyone | The duty leaderboard. |
| `duty shifts member` | staff, private | End, remove or adjust someone's shifts. (Description starts "Staff:": shown to everyone, refused in code.) |
| `duty board` | Manage Server (`requires`) | Posts the duty board here. |
| `session host` | hosts, private | Start now or start with a vote. (Description starts "Staff:".) |
| `session pings` | anyone, private | Turn session pings on or off for yourself. |
| `discipline issue member` | issuers, private | Give a note, warning, strike or suspension. (Description starts "Staff:".) |
| `discipline record [member]` | anyone (own), staff (others), private | A discipline record, with revoke for the staff. |
| `erlc connect` | Manage Server (`requires`), private | Plug-in only: connect the private server, and pick where its logs go. |
| `erlc server` | anyone, private | Plug-in only: players, queue, staff in game, join code. |
| `erlc command` | Manage Server (`requires`), private | Plug-in only, with `COMMANDS` (off): run one in-game command. |

About 1,000 of Discord's 8,000 command characters for all five (roster 230, shifts 380, sessions 110, discipline 180,
erlc 130, or 190 with `COMMANDS`), plus applications'.

Out of the box: no departments exist; anyone may clock in (or, once departments exist, members of one); hosts and
discipline issuers are the server's staff; the duty check comes after 2 hours; there is no quota; weeks start Monday
in the server's time zone (UTC until core v2's time zone is set).

**Setup, about two minutes for one department**

1. In #roster, `/… roster departments` › **New department from…** › 🚓 Police. It's made at once with the preset's
   name, ranks and callsigns.
2. On the department page, either **Pick your rank roles** (roles the server has already; the bot finds who holds
   them) or **Make rank roles for me** (the department role and 9 rank roles, in order).
3. Pick **Post rank changes in…** (a channel), **Add members** if the bot made the roles (up to 25 at a time), then
   **Post the roster here** in #roster.
4. `/… duty board` in #duty.
5. `/settings` › General › Staff roles, so the staff can host and give discipline. Optional: Sessions › join code and
   hosts; Duty › weekly quota.

Most servers never change: the 2-hour check, 15 minutes to answer it, Monday weeks, 5 votes and a 1-hour vote,
sessions ending by themselves after 6 hours, a warning lasting 30 days and a strike 90.

**Day one: a 40-member server with three departments.** Ada runs a city roleplay community with a private game
server. Police, Sheriff and Fire roles are already in place (7, 6 and 5 ranks), and 28 of the 40 members hold them. She asks
camel-builder for "ranks, shifts and sessions for my RP server". camel-builder adds the combo and, on her own app,
tells her to switch on Server Members Intent in the Developer Portal (else rosters fill only as people use the bot).

- **Added, nothing done.** Nothing is posted. `/… duty clock` lets anyone clock in privately; Ada alone can host
  sessions and give discipline, because no staff roles are set. Nobody is pinged by anything.
- **Minutes 1 to 4.** Three times: New department from… (Police, Sheriff, Fire and rescue), **Pick your rank roles**
  with her own roles. Each pick reads Discord's order and finds the holders: `Found 12 members with Police ranks.
  They're on the roster now.` Members whose server name starts with a callsign (`P-12 | Cy`) keep it; the rest get
  none until command gives one, so nobody's known callsign changes. If the bot's role sits below her rank roles, the
  page says so before anything fails (5.2).
- **Minute 5.** Rank changes go to #promotions. **Post the roster here** in #roster: three panels. `/… duty board` in
  #duty. /settings: Staff roles "Staff Team", Hosts "Session Host", join code `CITYRP`, Sessions channel #sessions.
- **That evening.** A host runs `/… session host`. The private card says `Nobody has turned on session pings yet…`,
  so she announces the 🔔 button and presses Start with a vote. Five votes come in, the host is pinged, presses Go
  live, and the live post pings the five voters with the join code. Ten people press 🔔, so the next session pings
  them and its voters without anyone pinging a role.
- **Duty.** 9 people clock in for the session, picking their department when they're in two. Two hours in, the
  three still on duty get one ping each in #duty. Two press the button; one had left, and is clocked out at the
  two-hour mark. When the host ends the session, nothing else happens unless **Clock out when a session ends** is on.
- **Later that week.** `/… apply post-panel` in #join-us with the Roleplay department preset, one position per
  department, each giving that department's lowest rank role. An accepted applicant shows on the roster at once
  (section 8), with the next free callsign and a `👋 Joined Police` post.
- **Not there yet:** live player counts need the plug-in (section 5.12); planned trainings with sign-ups need the
  events module.

## 5. Members' side and staff's side

Copy below is exact. Every time shown is a Discord timestamp (`<t:X:R>` "in 2 hours", `<t:X:F>` the full date in the
reader's zone). Names in public lists are mentions only in messages that are edited (edits never ping) or that are
meant to ping; a public message that will list mentions is posted as a container with `Setting up…` and edited at
once in the same event, so its first send pings nobody. Durations use `formatDuration` ("1 h 42 m").

### 5.1 Who may press what

Buttons have no `requires`; each handler checks. Forms open before the bot runs, so their submits check again.

| Control | Who | Check | Refusal (private) |
|---|---|---|---|
| Departments builder | whoever ran it | private reply to a Manage Server command | — |
| Promote, demote, remove, callsign, add | staff, or department command above the member in that department | `authority.ts` `canChange` (5.4) | the reason, below |
| Delete a member's records | the server's owner | `event.user.id === server.owner` (`getServer`, cached for the event) | `Only the server's owner can delete records.` |
| Clock in, break, clock out | the member themselves | **Who can clock in**, and no module refuses (`shifts:may-clock-in`) | 5.6 |
| I'm still here, Clock in again | the person the check is about | `event.user.id === shift.user_id` | `This button is for {name}.` |
| `duty shifts` and its buttons | staff | `core.isStaff` | `Only the staff can change shifts.` |
| Host buttons (Start now, Go live, Need players, Full, End, Cancel) | hosts | **Hosts** roles, else `core.isStaff`; the session's own host always | `Only hosts can do that.` |
| Vote, I'm here, 🔔 Ping me for sessions | anyone | none | — |
| Issue discipline | issuers | `discipline/rules.ts` `canDiscipline` (5.11) | 5.11 |
| Revoke, End suspension now | the issuer, or staff | as issuing, for staff | `Only {issuer} or the staff can do that.` |
| Connect, Disconnect, the log channel selects | whoever ran `erlc connect` | private reply to a Manage Server command | — |
| A mod call's I'm on it | staff | `core.isStaff` | `Only the staff can do that.` |

"Staff" is `core.isStaff` (the General page's staff roles, or the server's owner), called with the roles the handler
already fetched (core v2). Deleting records is the owner's alone: it erases discipline too, and a staff member
mustn't be able to wipe a friend's record.

### 5.2 The departments builder (`roster departments`, private)

**List page** (layout, accent brand):

- Text: `## Departments`
- Text: `Each department is a set of ranks. Each rank is a Discord role, in the order your roles have in Server
  Settings › Roles.`
- One text per department: `{emoji} **{name}** · {n} ranks · {m} members{ · callsigns {P-01} to {P-99}}`, or `No
  departments yet. Start from one below.`
- Row (when there are departments): select `Change a department` (`roster:dept`), one option each. A department's
  id is a short slug of its name (`police`, `fire-2`), 12 characters at most, so customIds stay under 60.
- Row: select `New department from…` (`roster:new`; no form). Options, each with its description: `🚓 Police` (`9
  ranks, callsigns P-01 to P-99`), `⭐ Sheriff` (9, S-), `🛣️ State patrol` (9, T-), `🚒 Fire and rescue` (8, F-),
  `🚑 Medical` (6, M-), `📻 Dispatch` (5, D-), `🚧 Transportation` (5, R-), `🎖️ Army unit` (9, A-), `🛡️ Staff team`
  (5, no callsigns), `📄 Blank` (`Name it and pick your own rank roles`). Picking one makes the department at once
  with the preset's name, emoji, callsigns and rank names (Blank: `New department`, no callsigns) and opens its page.
  A name already taken gets ` 2`. With 10 departments the select is replaced by `10 departments is the most a server
  can have.`
- Row: channel select `Post rank changes in…` (text, min 0, max 1, starting on the setting; `roster:log`).
- Row: `Post the roster here` (primary, `roster:post`), `Done` (secondary, `roster:done`, deletes the reply).

**Department page** (the same message, edited):

- Text: `## {emoji} {name}`
- Text: `**Ranks**, highest first`, then one line each: `{i}. {role mention} · {k} members`; or, before any roles are
  picked, the preset's rank names greyed (`-# Chief, Deputy Chief, … Probationary Officer`) and `No rank roles yet.
  Pick the roles you have, or let me make them.`
- Text: `**Department role** {role|none} · **Callsigns** {P-01 to P-99|off} · **Can change ranks** {rank} and
  above, and the staff` (`Only the staff` when set so).
- Small text: `Rank roles shouldn't have admin powers. Department command can give every rank below their own.`
- The bot-role tip (section 11), when every bot or integration role in `listRoles` sits below the highest rank:
  `⚠️ The bot's role looks lower than {role}. Discord only lets a bot give roles below its own. Drag the bot's role
  above your rank roles in Server Settings › Roles.` Otherwise nothing.
- Row: role select `Pick your rank roles, in any order` (min 1, max 25, starting on the current ranks;
  `roster:ranks:{id}`). The order comes from Discord.
- Row: role select `Department role (optional)` (min 0, max 1; `roster:drole:{id}`).
- Row: select `Who can change ranks` (`roster:cmd:{id}`): `Only the staff`, then `{rank} and above` for each rank
  but the lowest (which has nobody below it), so 25 options at most. Presets start on the third rank from the top
  (Police: Captain and above); picked ranks on the second when there are 4 or more, else the top.
- Row: user select `Add members at {lowest rank}` (min 1, max 25; `roster:addmany:{id}`), once there are ranks.
- Row: `Make rank roles for me` (primary, only while there are no ranks; `roster:make:{id}`), `Name and callsigns`
  (secondary, opens `roster-department`, `roster:edit:{id}`), `Remove department` (danger, asks first), `Back`.
- With the applications module in the bot, small text: `-# Accepted applicants join here when their position gives
  {lowest rank} or {department role}.`

**What the picks do**

- **Pick your rank roles**: the ranks become those roles, ordered by `listRoles` position. Refused (nothing changes):
  `@everyone can't be a rank.` · `{role} is a bot's or an integration's role, so nobody can give it.` · `{role} is a
  rank in {dept} already. Each rank needs its own role.` · `{role} is this department's role. Pick a different one for
  the ranks.` · with the roblox module, a role in `roblox.boundRoles`: `{role} follows Roblox group ranks. A role
  follows either the roster or Roblox, not both.` Members whose rank role was dropped are left without a rank: `{k} members had {role}. They stay in the
  department with no rank until you give them one.` Then the bot **finds who holds them**: with the members intent it
  pages `listMembers` within the event's time (an `import:{dept}` timer for the rest), and each member holding a rank
  role joins at their highest one. No roles change and nothing is posted. Callsigns come from names: a server name
  that starts with the department's callsign start and a number in its range (`P-12 | Cy`, `[P-12] Cy`) gives that
  callsign, when it is free; everyone else has none until command gives one, so nobody's known callsign changes. The
  answer adds `Found {n} members with {name} ranks. They're on the roster now.` Without the intent: `I can't read the
  member list here, so people join the roster the next time they use the bot. You can also add them below.`
- **Make rank roles for me**: makes the department role (the preset's colour), then each rank from the highest down
  (no colour, not hoisted). Discord puts each new role at the bottom, so they land in order; the bot reads `listRoles`
  and calls `editRole` only if one is out of place. Up to 10 creates fit one event (camel allows 120 role actions a
  minute per bot); if camel says slow down, the rest are made by a queue job and the page says `Making the rest of
  the roles. They'll show here in a minute.` Then: `Made {n} roles for {name}. You can rename, recolour and move them
  in Server Settings. The ranks follow.` Past the 50 roles a bot may make in a server: `I can make 50 roles in a
  server, and I've made {k}. Pick your own roles for the rest.`
- **Add members**: each picked member joins at the lowest rank, with the department role, through the queue (lane
  `moderation`). Already in it: skipped. `Adding {n} members as {rank}. Their roles come over the next {minutes}.`
- **Remove department** asks: `Remove {name}? Its {m} members leave the roster, and their roles stay as they are.
  Their history stays.` (`Remove`, `Keep it`).
- **Post the roster here**: posts one panel per department (5.3) in this channel, each through the queue (lane
  `send`, so 10 departments of 5 messages never crowd one event), replacing any earlier panels (the old messages are
  deleted). The answer: `Posting {n} roster panels here.` Not added here: `I can't post here. The bot isn't added to
  this channel. Its owner adds it with /camel add here.`

**Form `roster-department`** (title `Department`), from Name and callsigns: `name` short optional 40, label `Name`,
description `Empty keeps the name it has.`; `emoji` short optional 8, label `Emoji`; `prefix` short optional 8, label
`Callsign start`, description `Like P- or 1A-. Empty for numbers only.`; `numbers` short optional 9, label `Callsign
numbers`, description `Like 1-99. Type off for no callsigns. Empty keeps what it has.` Refusals: `Callsign numbers
look like 1-99, up to 1-9999.` · `{name} is a department already. Pick another name.`

### 5.3 The roster panel (public)

One message per department, in the channel where it was posted. Layout, one container, accent the department role's
colour (else brand):

- Text: `## {emoji} {name}`
- Text: `-# {m} members · updated <t:R>`
- One text per rank, highest first: `**{rank}** · {k}` then one line per member, `` `{callsign}` <@user>{ · {Roblox
  name}}{ · ⏸️ suspended} `` (no callsign: `<@user>`), sorted by callsign number, then by time at the rank. A rank with
  nobody: `**{rank}** · open`. The Roblox name is there only with the roblox module in the bot, for linked members: one
  `roblox.namesOf(guild, users)` read a redraw, so staff can match players in game.
- Members with no rank (their rank role went): `**No rank** · {k}` at the end.
- Small text: `-# Ranks follow the server's roles. Department command changes them with /… roster member.`

A department over about 3,800 characters continues in more messages (`## {emoji} {name}, continued`), 5 at most; the
fifth ends `-# …and {n} more. See them with /… roster member.` Each panel is redrawn by a `panel:{dept}` timer 15
seconds after the first change since the last redraw, so a burst of changes is one edit. A panel message someone
deleted is dropped; Post the roster here posts it again.

### 5.4 A member's card (`roster member [member]`, private)

The service record, and for those allowed, the controls. Layout, accent brand:

- Section with the member's avatar: `## {name}`, then one line per department: `{emoji} {dept} · **{rank}** ·
  `{callsign}` · since <t:R>`; or `{name} isn't on the roster.` With the roblox module in the bot and the member
  linked (`roblox.account(guild, user)`), a line `🎮 Roblox **{displayName}** (@{name})`, and the section's picture is
  their Roblox headshot (`ctx.roblox.avatar(id, { type: "headshot", size: 150 })`, cached by camel) instead of their
  Discord avatar. Roblox busy, or no picture: the Discord avatar.
- Small text: `On the roster since <t:D>.`
- Lines other modules add (section 8, `roster:profile`), each one line: shifts `🕒 This week {6 h 10 m} · all time {120
  h}`; sessions `🎖️ {14} sessions attended · hosted {3}`; discipline, only to the member and those who may see
  their record, `⚖️ {1} active · {3} in all{ · ⏸️ suspended until <t:R>}`.
- Text: `### History` and up to 8 changes, newest first: `<t:d> 📈 {Officer} → {Sergeant} · by {name}`, `<t:d> 👋
  Joined {dept} as {rank} · by {name}`, `<t:d> 🔄 {rank} in Discord · seen by the bot`, … Reasons show to the member
  and to those who may change their rank. A pager past 8.

For someone allowed to change this member (5.1), and not on their own card:

A row holds one select or up to 5 buttons, so each select has its own row:

- With more than one department: a select `Department` (`roster:focus:{user}`) that redraws the card on one. Only
  departments where the presser may change this member are offered.
- Select `Promote to…` (`roster:up:{user}:{dept}`, opens `roster-note`): the ranks above theirs and below the
  presser's (for staff, below the presser's highest role). Shown when there is one.
- Select `Demote to…` (`roster:down:{user}:{dept}`, opens `roster-reason`): the ranks below theirs.
- Buttons: `Callsign` (opens `roster-callsign`), `Remove from {dept}` (danger, opens `roster-reason`), and for the
  server's owner `Delete {name}'s records` (danger). Delete asks: `Delete everything about {name}? Their roster
  history, shifts, sessions attended and discipline go, and they leave the roster. Their roles stay. This can't be
  undone.`
- Not on the roster, or to add them to another department: a select `Add to a department` (`roster:add:{user}`) of
  the departments where the presser may add, then a select `Starting rank` (`roster:addrank:{user}:{dept}`, opens
  `roster-note`) of the ranks the presser may give.

A transfer is two steps on purpose: the old department's command removes, the new one's adds (staff can do both).
Each side stays in charge of its own ranks. A one-step Move is later (section 14).

At most about 22 components. A select that opens a form keeps its customId, the form's name and a role id within
Discord's 90 characters (`roster:down:{user}:{dept}` + `roster-reason` + a role id is about 76).

**Forms.** `roster-note` (title `Rank change`): `note` paragraph optional 500, label `Note for the log (optional)`.
`roster-reason` (title `Reason`): `reason` paragraph required 500, label `Reason`, description `Shown in the log and
to them.` `roster-callsign` (title `Callsign`): `callsign` short optional 12, label `Callsign`, description `Empty
gives the next free one.`

**`canChange(actor, member, dept, toRank)`** in `authority.ts`, run when the card is drawn and again on submit, with
ranks and positions from a fresh `listRoles` and both people from `fetchMember`. `toRank` is null for a removal and a
callsign. The first rule that fails answers:

1. **Not yourself**: `You can't change your own rank.`
2. **Not the server's owner** as the member (camel lets no bot act on the owner): `The bot can't change the server
   owner's roles. Change them in Server Settings, and the roster follows.`
3. **The server's owner** as the actor: allowed. Stop here.
4. **Staff** (`core.isStaff`): the role they would give (`toRank`) must sit below the actor's own highest role, as
   Discord's own Manage Roles rule asks: else `{role} is at or above your own highest role, so only someone higher up
   can give it.` A removal or callsign needs nothing more. Allowed. Stop here.
5. **Department command**: the actor holds a rank in `dept` at or above **Can change ranks**: else `Only {dept}'s
   {rank} and above, and the staff, can change ranks there.` A rank in another department never counts.
6. The member's current rank in `dept` must be below the actor's (no rank there counts as lowest): else `{name} is
   {rank}, the same as you or above, so you can't change their rank.`
7. `toRank` must be below the actor's: else `You can only give ranks below your own ({rank}).`

Ranks compare by role position within one department only, so two departments' roles may sit in any order in the
role list. A tie (two roles at one position, which Discord allows for old roles) counts as the same rank. Discord's
own rule still applies on top, for everyone: the bot's role must be above every role it gives or takes.

**On submit**, in this order:

1. Check again. The member's rank is read fresh; the change is from what it is now.
2. Give the new rank role (and the department role on a join), then take every other rank role of that department
   they hold, with reason `{Promoted|Demoted|Added|Removed} by {actor}.{ note}` (cut to 400). If giving fails, nothing
   is stored: `I couldn't give {role}. The bot's role must be above it in Server Settings › Roles. Discord said
   "{reason}".` If only a take fails: stored, and `They still have {role}. I couldn't take it away.`
3. Store the rank and `rank_since`, and a `roster_changes` row (`#{n}`, from the server's counter).
4. Callsigns: a join gets the next free number; a removal frees it.
5. Post the change (5.5), mark the panel for a redraw, emit `roster:changed`.
6. Answer: `Done. {name} is {rank} in {dept} now.` (`…isn't in {dept} any more.` for a removal), plus any warning.

Callsign refusals: `{callsign} is {name}'s callsign. Pick another.` · `{dept} has no free callsigns between {from}
and {to}. Widen the numbers in /… roster departments.`

### 5.5 Rank change posts (public, in **Rank changes channel**)

`core.post({ purpose: "changes" })`, one container. It pings the member (it's news for them) and names, not mentions,
whoever made the change:

```
## 📈 Promoted
<@cy> · 🚓 Police
**Officer** → **Sergeant**
> Great work on patrol this month.
-# By Bo · Change #14
```

Titles and accents: `📈 Promoted` and `👋 Joined {dept}` (good), `📉 Demoted` and `🚪 Removed from {dept}` (bad). A
join shows `**{rank}**{ · callsign `{P-12}`}`; one from an accepted application ends `-# Accepted by {name} ·
Application #{n} · Change #{m}`. Changes found in Discord, imports, leaves, callsigns and suspensions are recorded but
not posted (discipline posts its own notice). No channel set: nothing is posted, and the
first change's answer adds `-# Rank changes aren't posted anywhere. Pick a channel in /… roster departments.`

### 5.6 The duty board and clocking

**The board** (`duty board`, posted where it ran; one per server, posting again deletes the old one). Layout, accent
brand:

- Text: `## 🕒 On duty`
- Text: `{k} on duty now`, then one line each, grouped under `**{emoji} {dept}** · {k}` when departments exist:
  `🟢 `{callsign}` <@user> · <t:start:R>` or `☕ <@user> · on break`. 40 lines at most, then `…and {n} more.` Nobody:
  `Nobody's on duty right now.`
- Separator.
- Row: `Clock in` (success, `shifts:in`), `Break` (secondary, `shifts:break`), `Clock out` (danger, `shifts:out`),
  `My time` (secondary, `shifts:me`).
- Small text: `-# After {2 hours} on duty, I'll check you're still here.`

It is redrawn by a `board` timer 10 seconds after the first change since the last redraw.

**`duty clock`** answers privately with the same four buttons and `You're on duty since <t:R>.` or `You're off duty.`,
then `This week {6 h 10 m}{ of your {4 h} quota}`.

**Clock in.** Checks, the first that fails answers:

| Check | Answer |
|---|---|
| **Who can clock in** set, and none of those roles | `Only {roles} can clock in here.` |
| Not set, departments exist, and not in one | `Only members of a department can clock in. Ask your department's command to add you.` |
| A module refuses (`shifts:may-clock-in`; discipline while suspended from that department, or from all) | `You're suspended from {dept} until <t:R>, so you can't clock in for it.` (`You're suspended until <t:R>, so you can't clock in.` when from all) |
| On duty already | `You're on duty already, since <t:R>.` |
| Clocked out under 30 seconds ago (`core.cooldown`) | `One moment. Try again in {s} seconds.` |
| In more than one department | a select `Clock in for…` of their departments (`shifts:in-dept`) |

Then: `🟢 You're on duty. Your shift started <t:t>.` and `-# I'll check on you in {2 hours}.` The **On-duty role** is
given when set (a refusal adds `I couldn't give you {role}. Staff can fix the bot's role order.` and a /settings
problem `duty-role`). The shift log gets `🟢 **{name}** clocked in{ · 🚓 Police}` (names, not mentions).

**Break.** `☕ On break. Press Break again when you're back.` · `Welcome back. Break time doesn't count.` · `You're not
on duty.`

**Clock out.** `🔴 Clocked out. This shift was {1 h 42 m}.` then `This week {6 h 10 m}{ of your {4 h} quota} {✅ |
progressBar} {left} to go`. A shift under a minute: `Clocked out. Shifts under a minute don't count.` The on-duty
role is taken. The shift log gets `🔴 **{name}** clocked out · {1 h 42 m}`.

**My time** is `duty hours` for yourself (5.8).

### 5.7 Still here? and auto clock-out

The check exists to catch forgotten clock-outs, not to police people. So it comes rarely (a real 90-minute patrol
never sees one), asks for one tap, cleans up after itself, and never costs anyone time they really did.

At **Check after** (2 hours) on duty, counted from the clock-in or the last answer, a `check:{shift}` timer posts with
`core.post({ purpose: "check" })` in the first of these that works: the duty board's channel (people on duty watch
it), the channel they clocked in from, the shift log. Bots can't post ephemeral messages from a timer, so it is a
public ping:

`<@cy> You've been on duty for {2 hours}. Still on duty? Press the button in the next 15 minutes, or I'll clock you
out.` with `I'm still here` (primary, `shifts:here:{shift}`).

- **Pressed**: the message is deleted, the answer is `Thanks. I'll check again in {2 hours}.`, and the next check is
  set from now.
- **No answer in 15 minutes** (`out:{shift}` timer): clocked out with the end at the check's time (the 15 minutes
  don't count), and the message is edited to `**{name}** was clocked out at <t:check:t>, with no answer to the check.`
  with `Clock in again` (secondary, `shifts:again:{shift}`; the same checks as Clock in), so someone who was busy in
  the game is back on duty in one tap. Their next `duty clock` and their hours say `Ended by the bot (no answer to
  the check).`
- **The check can't be posted anywhere**: the shift ends at the check's time, a /settings problem `check` says where
  to add the bot, and their next `duty clock` says why.
- Clocking out by hand cancels both timers. A timer that finds no shift, or a different shift, does nothing.
- A late `out` timer (bot downtime) still ends the shift at the check's time, never later.

**Why 2 hours and 15 minutes.** A forgotten clock-out counts at most **Check after**. Common bots stop forgotten
shifts at 12 hours, so one forgotten clock-in can meet a whole weekly quota; in servers whose quota is 2 or 3 hours,
even 4 hours would. Two hours catches that while letting most real shifts finish with no ping, and 15 minutes is
long enough to see a phone notification mid-scene. A server with long shifts sets 4 hours; it's one setting.

With the sessions module, **Clock out when a session ends** (off by default; the README suggests it for servers whose
duty only happens in sessions) clocks everyone out at `sessions:ended`: `🔴 Session over, so everyone on duty was
clocked out.` in the shift log.

### 5.8 Hours, the leaderboard and the weekly report

**`duty hours [member]`** (anyone for anyone; time on duty isn't private in these communities):

- Text: `## {name}'s duty time`
- Text: `**This week** {6 h 10 m} · {4} shifts{ · quota {4 h} ✅ met | {progressBar} {1 h 50 m} to go}`
- Text: `**Last week** {…} · **This month** {…} · **All time** {…}`
- Small text: `On duty now, since <t:R>.` when so; `Includes {+1 h 30 m} added and {−20 m} taken by staff.` when so.
- Text: `### Last shifts`, up to 5: `<t:start:f> · {1 h 42 m}{ · 🚓 Police}{ · ended by the bot (no answer to the
  check) | ended by {staff} | ended by the session | ended by a suspension}`.

A shift counts in the week it started; a shift still going counts up to now.

**`duty top`** (public): `## Duty leaderboard · {This week}`, `-# <t:from:d> to now`, then 10 a page:
`**{place}.** {name} · {12 h 4 m} · {7} shifts` (names, not mentions). A row of `This week`, `Last week`, `This
month`, `All time` (`shifts:top:{period}:{dept}:{page}`, the current one disabled), a row with the pager, and with two
or more departments a select `All departments` / each department. Empty: `Nobody has duty time {this week} yet.`

**The weekly report** (a `week` timer at the start of each week, posted to **Weekly report**, else nowhere):

- Text: `## Duty · week of <t:from:D>`
- Text: `{120 h} on duty · {64} shifts · {18} people`
- Text: `### Most time` and the top 5.
- With a quota: `### Quota {4 h}` then `✅ {12} did it · ❌ {6} didn't`, then up to 25 who didn't, fewest hours first:
  `{name} · {1 h 10 m}`, then `…and {n} more.` Who counts: department members (with roster) or everyone who clocked in
  during the last 30 days (without), minus **No quota for**.
- Small text, when any: `-# {k} shifts were ended by the bot after no answer to the check.` so staff can spot a
  pattern.
- Later (section 14): with the discipline module, a select to warn those who missed the quota.

### 5.9 Staff shift tools (`duty shifts member`, staff, private)

- Text: `## {name}'s shifts`
- On duty: `On duty since <t:R>{, on break}.` Row: `End shift` (counts to now), `End without counting` (danger).
- Text: `### Last 10`: `#{id} · <t:start:f> · {1 h 42 m}`.
- Row: select `Remove a shift` (asks: `Remove shift #{id} ({1 h 42 m})? It stops counting.` `Remove`, `Keep it`).
- Row: `Add time`, `Take time` (both open `shifts-time`).
- Small text: `Changes are logged and shown on {name}'s hours.`

Form `shifts-time` (title `Change duty time`): `amount` short required 10, label `How much`, description `Like 1h 30m.`;
`reason` paragraph required 300, label `Why`, description `Shown on their hours.` Refusals: `I couldn't read that.
Write it like 1h 30m.` · `Up to 24 hours at a time.` Every change is a `shifts_adjust` row and a shift log line
`✏️ {staff} {added|took} {1 h} {to|from} **{name}**.`

### 5.10 Sessions

Sessions are for the session that starts when people are ready: now, or once enough vote. A session planned for a
time, with sign-ups and a reminder, is an **event** (the events module's card: Going, Maybe, spots, a waiting list,
reminder pings, the server's time zone). With both in the bot, the host starts the planned one with `session host` ›
Start now when it's time (section 12, seams).

**`session host`** (hosts, private), layout:

- Text: `## New session`
- Text: `Posts in #{channel}. Join code **{code}**.` or `Posts in #{channel}. No join code is set, so add one in the form
  or in /settings.`
- Small text: `-# {k} people get session pings.` or `-# Nobody has turned on session pings yet. Ask your members to
  press 🔔 Ping me for sessions on the post, so they're pinged next time.`
- Row: `Start now` (success, `sessions:now`), `Start with a vote` (primary, `sessions:vote`), `Add details first`
  (secondary, opens `sessions-now`).

Form `sessions-now` (title `Session`): `title` short optional 60, label `Name (optional)`, placeholder `Session`;
`code` short optional 100, label `Join code or link (optional)`, description `Empty uses the one in /settings.`;
`details` paragraph optional 500, label `Details (optional)`; `start` radio, label `How to start`, options `Start now`
(default) and `Start with a vote`.

**The vote card** (public, `core.post({ purpose: "session" })`, accent brand):

```
## 🗳️ Session vote
Press Vote if you'd play. At 5 votes the host starts the session.
▰▰▰▱▱ 3 of 5 votes
Voted · @a, @b, @c
-# Hosted by Bo · Closes <t:R> · Session #7
[🗳️ Vote] [🔔 Ping me for sessions] [Start now] [Cancel]
```

- Vote: `Voted. You'll be pinged when it starts.` · again: `Vote taken back.`
- At the needed votes: the card says `✅ The vote passed! Waiting for {host} to start.`, and a new message pings the
  host: `<@bo> The vote passed with {5} votes. Press Go live when the server's up.` with `Go live` (success,
  `sessions:live:{n}`). Votes stay open, so late voters are pinged too.
- Closed with too few (`vote:{n}` timer): `The vote closed with {3} of {5} votes. No session this time.` Buttons go.
- **Cancel** (hosts) asks first (`Cancel the vote?` · `Cancel it`, `Keep it`), then the card says `❌ Cancelled by
  {name}.` No pings.

Card redraws after presses use a `card:{n}` timer 3 seconds after the first press since the last redraw, so twenty
votes in ten seconds are a few edits, not twenty.

**The live post** (Start now, or Go live; a **new** message so it notifies; accent good):

```
## 🟢 Session is live
Join code **ABCD**
Bring your radios.
👥 23/40 players · 3 waiting · updated <t:R>        (plug-in)
🔴 Full right now. Wait for a spot.                  (while Full)
-# Hosted by Bo · started <t:R> · Session #7
[✋ I'm here] [🔔 Ping me for sessions] [📣 Need players] [Full] [End]
```

- Then the pings, as separate messages: `-# 🔔 <@a> <@b> …`, for everyone who voted or is on the session pings list,
  each once, 80 a message and 5 messages at most, then `-# …and {n} more.`
- A code that is a link shows `[Join here]({link})` instead.
- The vote card is edited to `🟢 Live now. [Jump to it]({link})` with its buttons gone.
- **I'm here** (anyone): `Marked as here. Have fun!` · `You're marked as here already.` It is attendance.
- **Need players** (hosts, once per 15 minutes): a new message `📣 The session needs players! Join code **{code}**.
  [Jump to it]({link})` pinging the session pings list. Too soon: `You can ask again <t:R>.`
- **Full** (hosts) turns the Full line on and off.
- **End** (hosts) asks `End the session?` (`End it`, `Keep going`). After **Ends by itself after** (6 hours) it ends
  on its own (`end:{n}`).

**Ended** (the live post edited, accent muted):

```
## 🔴 Session ended
Ran 2 h 15 m · hosted by Bo
✋ Attended (12) · @a, @b, … and 2 more
👥 Most players 31                                   (plug-in)
-# Session #7 · ended <t:R>
```

With **Say when a session ends** on, a new message `🔴 The session has ended. Thanks for playing!` (no pings).
`sessions:ended` is emitted. Ended by itself adds `Ended by itself after {6 hours}.`

**🔔 Ping me for sessions** (`sessions:pings`, or `session pings`): `🔔 You'll be pinged when a session starts.
Press again to stop.` · `🔕 No more session pings.` This list is the session module's own. The events module's
`🔔 Ping me for posts` is a separate list for announcements, as RP servers keep a "session ping" and an "announcement
ping" apart.

### 5.11 Discipline

Staff records, apart from moderation's member warnings. Demotions and removals are rank changes, so they're made on
the member card (5.4) with a required reason, and show in the service history next to the discipline line; discipline
doesn't make them a second time.

**Kinds** (`TYPES` in `config.ts`):

| Kind | Label and description in the select | Lasts by default |
|---|---|---|
| `note` | `📝 Note` · `On their record. Not a punishment.` | 30 days |
| `warning` | `⚠️ Warning` · `Lasts 30 days unless you say.` | 30 days |
| `strike` | `❗ Strike` · `Lasts 90 days unless you say.` | 90 days |
| `suspension` | `⏸️ Suspension` · `Takes their ranks for a while. 7 days unless you say.` | suspended 7 days, on record 90 days after |

**Whose case it is.** A case given by department command belongs to that department (`dept`). One given by the staff
(or a **Who can give discipline** role) covers the whole server (`dept` null). It decides what a suspension takes and
which clock-ins it blocks, so a Police captain can suspend someone from Police but never take their Fire ranks.

**`discipline issue member`** (private). First, when **Discipline channel** isn't set: `Where should discipline
notices go? Members are told there with a ping, so they must be able to see it. A staff channel that department
members can also see is best.` and a channel select (`discipline:channel`), which sets it. Then the card:

- Section with avatar: `## {name}`, their departments and ranks (with roster), and `**Record** {1} active · {2}
  warnings · {1} strike{ · ⏸️ suspended until <t:R>}`; the last 3 cases as lines.
- For department command who outranks them in more than one department: a select `Department` first
  (`discipline:dept:{user}`).
- Row: select `What happened?` (`discipline:kind:{user}:{dept|all}`).
- After picking, the card adds `**{⚠️ Warning}** for {name}{ · 🚓 Police}` and `Write the reason` (primary,
  `discipline:w:{user}:{dept|all}:{kind}`, opens `discipline-issue`; at most 56 characters).

Form `discipline-issue` (title `Discipline`): `reason` paragraph required 1,000, label `What happened`, description
`They see this.`; `length` short optional 10, label `How long (optional)`, description `Like 7d or 30d. Empty uses the
usual for this kind.`; `proof` short optional 300, label `Link to proof (optional)`, description `Only the staff see
it.`; `note` paragraph optional 500, label `Note for the staff (optional)`.

**`canDiscipline(actor, member)`** in `rules.ts`, on the card and again on submit (fresh `listRoles` and
`fetchMember`), answers the departments the actor may act in, or a refusal. The first rule that fails answers:

1. Not themselves: `You can't give yourself discipline.`
2. Not the server's owner: `The server's owner can't be given discipline.`
3. The server's owner as the actor: the whole server.
4. Staff, or a **Who can give discipline** role: the member's highest role must be below the actor's, as moderation's
   checks ask: else `You can only give discipline to members whose highest role is below yours.` Then the whole
   server.
5. Department command (with roster): each department the member is in where the actor holds a rank at or above
   **Can change ranks** and above the member's. None: `Only the staff, and department command above {name}, can give
   them discipline.`

Then `length`: `I couldn't read that length. Write it like 7d or 30d.` · `Up to 365 days.` A suspension while one is
running: `{name} is suspended already, until <t:R>. End it first, or give a different kind.`

On submit: store case `#{n}` (from the server's counter); apply what the kind does; post the notice; answer `Done.
Case #{n} is on {name}'s record.` plus `⚠️ This is their {3rd} active strike.` when strikes reach **Strikes to flag**.
Nothing automatic follows from a count; the staff decide.

**Suspension** (`effects.ts`):

- They are clocked out (`discipline:suspended` → shifts) if on duty for that department (or for any, server-wide).
- With **Suspension takes ranks** on and the roster module: discipline emits `roster:suspend` `{ user, dept, until,
  case }`, and the roster takes that department's role and rank roles (every department's, server-wide) through the
  queue, keeps what it took on the member's row, and shows `⏸️ suspended` on the panel. The daily check skips them.
- The **Suspended role** is given when set.
- An `unsuspend:{n}` timer at the end emits `roster:restore`: the roster gives back a department's roles unless they
  hold one of its ranks again by now (roles win), and takes the Suspended role. Then `▶️ <@cy> Your suspension is
  over. Your ranks are back.` in the discipline channel. A member who left meanwhile gets nothing back; the case just
  ends.

**The notice** (public, in **Discipline channel**, `core.post({ purpose: "notice" })`; pings the member). Accent warn
for notes, warnings and strikes, bad for suspensions:

```
## ⚠️ Warning · Case #12
<@cy> · 🚓 Police · Sergeant
**What happened** Left a scene without telling dispatch, twice this week.
**Lasts until** <t:D:D>
-# Given by Bo. Think it's wrong? Talk to the staff.
```

`**Suspended until** <t:D:F>` and `**Ranks taken** 🚓 Police` for a suspension. Proof and the staff note never show
here. A case is changed in one place, the record (below), and the notice is edited to match: `-# Revoked by {name}
<t:R>.` or `-# Suspension ended early by {name} <t:R>.`

**`discipline record [member]`** (private). Your own: `## Your record`. Someone else's: the staff, **Who can give
discipline** roles, and department command above them; others get `You can see your own record. Only the staff and
your command can see others'.`

- Text: `{1} active · {4} in all`
- One line per case, newest first, 10 a page: `⚠️ Warning · #12 · <t:d>{ · 🚓 Police} · {active until <t:d> | ended
  <t:d> | revoked}` then `> {what happened}`; for those who may act, also `-# Given by {name}{ · [proof]({link})}{ ·
  {note}}`.
- For the issuer and the staff: select `Open a case` (`discipline:case`, active cases' numbers as values), then
  `Revoke` (opens `discipline-revoke`) and, for a running suspension, `End suspension now` (asks `End {name}'s
  suspension now? Their ranks come back.` · `End it`, `Keep it`).

Form `discipline-revoke` (title `Revoke`): `why` paragraph optional 300, label `Why (optional)`. Revoking ends the
case now (a suspension's ranks come back), edits the notice, and pings the member in the discipline channel: `<@cy>
Case #12 was revoked, so it's off your record.` then `> {why}` when given.

Appeals (a button on the notice, a form, a card decided by someone other than the issuer) are later (section 14).
Until then the notice says to talk to the staff, and a server with the tickets module can point there in `copy.ts`.

### 5.12 Live server plug-in (`erlc`, opt-in)

The plug-in reads one ER:LC private server through camel's `ctx.roblox.erlc()` (main, e5cf5469). camel keeps the key,
shares one read every 5 seconds per private server between every bot that asks, and keeps the game's rate limits. New
log entries reach the bot as `erlc` events. So the plug-in polls nothing, stores no key and never sees one.

**The key** is the bot secret `ERLC_SERVER_KEY`. When camel-builder adds the plug-in, it asks the bot's owner for it
with `request_bot_secret`. They copy it from the private server's settings (ER:LC API) and save it on the bot's page.
It never goes in a chat, the code, a form or the database. The manifest's `erlc` names one secret, so one bot follows
one private server.

**`erlc connect`** (Manage Server, private), layout:

- Text: `## Live server data`
- Text: `Connect your private server so session posts show players and the join code, and anyone can check the server
  with /… erlc server.`
- No key yet (`ctx.secrets.ERLC_SERVER_KEY` undefined): `The bot's owner adds your private server's key first. They
  copy it from the private server's settings, under ER:LC API, and save it on the bot's page as ERLC_SERVER_KEY. Never
  paste the key in a chat.`
- Connected instead: `Connected to **{server}** since <t:R>. {23}/{40} players now.`; a problem instead: its sentence
  (below).
- Row: channel select `Post in-game commands in…` (`erlc:log`, text, min 0, max 1).
- Row: channel select `Post mod calls in…` (`erlc:calls`, text, min 0, max 1).
- Row: `Connect` (primary, `erlc:connect`; `Check again` before there's a key), `Disconnect` (danger, when connected;
  asks `Disconnect? Session posts stop showing players.`).

**Connect** reads `server()` once. On success it ties the private server's id and name to this Discord server
(`erlc_servers`): `Connected to **City RP**. 23/40 players now.` Already tied to another
Discord server: `This bot already shows **City RP** in another Discord server. One bot follows one private server.`
camel's errors, in plain words, with nothing stored:

- The secret doesn't hold a key: `That key doesn't look right. The bot's owner copies it again from the private
  server's settings and saves it on the bot's page.`
- The game kept refusing it (camel rests the key 10 minutes): `The game didn't accept the key. Someone may have made a
  new one in the game. The bot's owner saves the new key on the bot's page.`
- The game's limit: `The game is busy right now. Try again in {n} seconds.`
- No answer: `I couldn't reach the game. Try again in a minute.`

**`erlc server`** (anyone, private; 10 s cooldown): `## {server}`, `👥 {23}/{40} players{ · {3} waiting}`, `🛡️ {2}
staff in the game`, `Join code **{code}**`, `-# Updated <t:R>.` One `server()`, `queue()` and `staff()` read, which
camel serves from its shared read. Not connected: `This server isn't connected. The staff connect it with /… erlc
connect.`

**Sessions**: while a session is live, `erlc` answers `erlc:status` (`{ players, max, queue, code }`), and sessions
redraws the live post's players line every 2 minutes (`refresh:{n}` timer), keeps the highest count for the ended
card, and fills the join code from the game when none was given.

**The logs** (the `erlc` handler). The manifest asks for `erlc: { events: ["command", "modcall"] }`, plus `join` and
`leave` with `LOG_JOINS`. Each event brings up to 50 new entries of one private server (`event.server.id`), oldest
first, and no Discord server. The plug-in finds the Discord server tied to it (one query) and drops the event when
there is none. A private server's first read delivers nothing, so connecting never floods a channel.

- **In-game commands**, in **In-game commands channel**: one message an event (`core.post` purpose `log`), one line an
  entry, in an embed so nothing pings: `⌨️ builderman ran :h Shift starting · <t:R>`. With `LOG_JOINS`, `➡️ builderman
  joined` and `⬅️ builderman left` too. Past 4,000 characters: `…and {n} more.`
- **Mod calls**, in **Mod calls channel**: a card each (`core.post` purpose `calls`), pinging nobody: `### 🚨 Mod call`
  and `**builderman** called for a moderator <t:R>.`, or `Answered in game by **mod_x**.` when the entry has one. A
  button `I'm on it` (staff, `erlc:on`) edits the card: `👀 {name} is on it.` 10 cards an event at most, then one
  `…and {n} more mod calls.`
- Players are Roblox accounts. With the roblox module in the bot, a linked player shows their member too:
  `builderman (@Cy) ran :h …` (`roblox.discordOf(guild, id)`). Without it, Roblox names only.
- No channel picked: those entries are dropped. Nothing about players is stored.

**In-game commands from Discord** (`COMMANDS` in `config.ts`, false; decision 12 ships read-only). With it on, the
manifest asks for `erlcCommands` (shown to the bot's owner on the publish card), and `erlc command` (Manage Server,
`requires`; options `command`, like `:h Shift starting`, and `reason`) runs one command through `command()`. The
answer is the game's own message, or `The game allows one command every 5 seconds. Try again in a moment.` Kicks and
bans count toward camel's `erlc` limit (20 in 10 minutes, then 30 minutes off), and camel keeps a record of every
command. The README says how to turn it on, in three steps. camel-builder sets `COMMANDS = true`. The bot's owner
publishes and accepts the publish card's line. The private server's owner authorizes camel's ER:LC application on the
game's site, which the game asks for before an application's commands run.

**Rules**: the module never sees the key and never polls. It reads only at connect, at `erlc server`, and every 2
minutes per live session. Disconnect, or the bot leaving that Discord server (`getServer` throws), deletes the tie,
and with no tie the `erlc` events are dropped.

## 6. Settings

**In /settings** (one page a module):

**Roster**

| Key | Kind | Default | Why |
|---|---|---|---|
| `logChannel` | channel (text) | empty: not posted | "Rank changes channel". `Promotions, demotions, joins and removals are posted here.` Also picked in the builder. |
| `callsigns` | toggle | on | "Callsigns". `Members get a callsign in departments with callsign numbers.` |
| `dailyCheck` | toggle | on | "Daily role check". `Once a day, the roster is matched to members' roles, so changes made in Discord show.` |

Departments are set in the builder, not /settings: name, emoji, ranks, department role, callsign start and numbers,
and who can change ranks.

**Duty**

| Key | Kind | Default | Why |
|---|---|---|---|
| `clockRoles` | roles (10) | empty: department members, or everyone without departments | "Who can clock in". |
| `onDutyRole` | role | empty: none | "On-duty role". `Given while on duty, so the member list shows who's on.` |
| `checkAfter` | duration, 30 m to 24 h | 2 h | "Check after". `After this long on duty, the bot asks if they're still here. No answer in 15 minutes clocks them out at that time.` A forgotten clock-out counts this much at most, so it stays under a typical weekly quota (5.7). |
| `quota` | duration, 0 to 100 h | 0: none | "Weekly quota". `Duty time each person should do a week.` |
| `quotaExempt` | roles (10) | empty | "No quota for". `Leave of absence or senior roles, say.` |
| `logChannel` | channel (text) | empty: none | "Shift log". |
| `reportChannel` | channel (text) | empty: none | "Weekly report". |
| `weekStart` | choice | `monday` (`monday`, `sunday`, `saturday`) | "Weeks start on". |
| `endWithSession` | toggle | off | "Clock out when a session ends". `Only with the sessions part of this bot. Good when duty only happens during sessions.` |

**Sessions**

| Key | Kind | Default | Why |
|---|---|---|---|
| `channel` | channel (text, announcement) | empty: where the host runs the command | "Sessions channel". |
| `hosts` | roles (10) | empty: the staff | "Hosts". |
| `joinCode` | text, 100 | empty | "Join code or link". `Shown on live posts. Hosts can change it each time.` |
| `votes` | number 1–100 | 5 | "Votes to start". |
| `voteTime` | duration, 5 m to 24 h | 1 h | "Vote stays open for". |
| `maxLength` | duration, 30 m to 24 h | 6 h | "Ends by itself after". |
| `pingButton` | toggle | on | "🔔 Ping me for sessions button". `Lets members choose to be pinged when a session starts.` The only way to ping many people here. |
| `endPost` | toggle | on | "Say when a session ends". |

**Discipline**

| Key | Kind | Default | Why |
|---|---|---|---|
| `channel` | channel (text) | empty: asked at the first issue | "Discipline channel". `Members are told here with a ping, so they must be able to see it. A staff channel that department members can also see is best.` |
| `issuers` | roles (10) | empty: the staff only | "Who can give discipline". `Roles that can give discipline anywhere, besides the staff. Department command can always give it in their own department.` |
| `suspendedRole` | role | empty: none | "Suspended role". `Given while suspended.` |
| `suspendTakesRanks` | toggle | on | "Suspension takes ranks". `Takes their department's roles while suspended, and gives them back when it ends.` |
| `strikeFlag` | number 0–10 | 3 | "Strikes to flag". `Says so when someone reaches this many active strikes. 0 is off.` |

**Live server**

| Key | Kind | Default | Why |
|---|---|---|---|
| `logChannel` | channel (text) | empty: not posted | "In-game commands channel". `In-game commands are posted here, so the staff see who ran what.` Also picked on the connect card. |
| `callsChannel` | channel (text) | empty: not posted | "Mod calls channel". `Players' calls for a moderator are posted here, pinging nobody.` |

Its page's `panelText` says `Connected to **{server}**.` or `Not connected. Use /… erlc connect.` The key is never a
setting: it is the bot secret `ERLC_SERVER_KEY`.

**In code** (camel-builder), each module's `config.ts`: roster `PRESETS` (names, emoji, colours, ranks, callsigns),
`DEFAULT_DEPARTMENTS` (none), `MAX_DEPARTMENTS` 10, `PANEL_DELAY` 15 s, `NICKNAMES` false (and kept off when roblox's
`NICKNAMES` is on), `NICK_FORMAT` `{callsign} | {name}`, `CALLSIGN_FROM_NAME` (the pattern read on import),
`KEEP_CHANGES_DAYS` 730. Shifts `CHECK_WAIT` 15 m, `MIN_SHIFT` 1 m, `CLOCK_COOLDOWN` 30 s, `BOARD_DELAY` 10 s,
`KEEP_SHIFTS_DAYS` 400, `quotaFor(member)` (one quota for all by default). Sessions `NEED_PLAYERS_COOLDOWN` 15 m,
`PINGS_PER_MESSAGE` 80, `PING_MESSAGES` 5, `SCHEDULE` (repeating votes, empty), `KEEP_DAYS` 365. Discipline `TYPES`,
`DM_NOTICES` false, `KEEP_DAYS` 730. Erlc `REFRESH_MS` 2 m, `COMMANDS` false, `LOG_JOINS` false, `MAX_CALL_CARDS` 10.
Words people see are in each module's `copy.ts`.

## 7. Data

Every table has `guild_id` first in its key; Discord ids are TEXT; values go in `?`.

| Table | Key | Columns | Kept |
|---|---|---|---|
| `roster_departments` | guild_id, id | name, emoji, color, role_id, prefix, num_from, num_to, command_role (null: staff only), preset, sort | while the server has it |
| `roster_ranks` | guild_id, dept, role_id | short (optional), added_at | with the department |
| `roster_members` | guild_id, dept, user_id | name, rank_role (null: no rank), callsign, callsign_n, joined_at, rank_since, suspended_until, suspended_case, roles_taken (JSON) | while on the roster |
| `roster_changes` | guild_id, n | user_id, user_name, dept, kind (join, promote, demote, remove, left, drift, import, callsign, suspend, restore), from_rank, to_rank, by_id, by_name, reason, source (`card`, `application:{n}`, `case:{n}`, `discord`), at | `KEEP_CHANGES_DAYS` (2 years) |
| `roster_panels` | guild_id, dept | channel_id, message_ids (JSON), dirty_at | until deleted or reposted |
| `shifts_active` | guild_id, user_id | dept, started_at, confirmed_at (clock-in or last answer), channel_id, break_started, break_ms, check_message | while on duty |
| `shifts_done` | guild_id, id | user_id, user_name, dept, started_at, ended_at, break_ms, ms, ended_by (`self`, `bot`, `staff:<id>`, `session`, `suspension`, `left`) | `KEEP_SHIFTS_DAYS` (400 days) |
| `shifts_adjust` | guild_id, id | user_id, ms (±), reason, by_id, at | 400 days |
| `shifts_totals` | guild_id, user_id | all_ms, shifts, name | while the server has the bot (all-time survives pruning) |
| `shifts_board` | guild_id | channel_id, message_id, dirty_at | until reposted |
| `sessions_sessions` | guild_id, n | title, details, code, host_id, host_name, state (vote, passed, live, ended, cancelled, failed), live_at, ended_at, votes_needed, closes_at, card_channel, card_message, live_message, full, peak_players, need_at, dirty_at | `KEEP_DAYS` (a year) |
| `sessions_people` | guild_id, n, user_id | voted, here (attended), at | votes 30 days after the session; attendance a year |
| `sessions_pings` | guild_id, user_id | at | until turned off |
| `discipline_cases` | guild_id, n | user_id, user_name, kind, dept (null: the whole server), reason, proof, note, by_id, by_name, at, ends_at, suspended_until, status (active, ended, revoked), ended_by, ended_at, revoke_reason, notice_channel, notice_message | `KEEP_DAYS` (2 years) after it ends or is revoked |
| `<module>_counters` | guild_id, name | n | while the server has the bot |
| `erlc_servers` | guild_id | server_id (the private server's, unique), server_name, connected_by, connected_at, last_ok_at, problem | until disconnected, or the bot leaves the server; no key, no player names |

Indexes: `roster_members (guild_id, user_id)`, `shifts_done (guild_id, user_id, started_at)` and `(guild_id,
started_at)`, `sessions_sessions (guild_id, state)`, `discipline_cases (guild_id, user_id)`.

- Numbers (`Change #14`, `Session #7`, `Case #12`) come from a per-server counter row, never `max(n) + 1`, so a
  deleted or pruned row never hands its number to a new one.
- A daily `sweep` timer per module per server prunes by the "Kept" column, and (roster, with **Daily role check**)
  starts the role check (section 8).
- **A member leaves** the server: they leave the roster (a `left` change), an active shift ends at the leave. Their
  shifts, attendance and discipline stay for the periods above, so a returning member keeps their record.
- **Delete a member's records** (5.4, the owner) emits `roster:forget`; each module deletes its rows for them at
  once, and one `roster_changes` row without their name says `Records deleted by {owner}` so the gap is explained.
  Without the roster module, `duty shifts` and `discipline record` each have a `Delete {name}'s {shifts|record}`
  button for the owner (danger, asks first) for their own rows.
- Reasons are people's words about people: they go with the case or the change. The roster holds only people who
  have a department's roles or used the bot; nothing is kept about anyone else.

## 8. Using the platform well

**No message handler in the RP modules.** None of roster, shifts, sessions, discipline or erlc reads chat. A bot
made only of them can set `messageEvents: "addressed"`, and a message costs nothing. The combo includes applications,
whose handler reads messages in its own threads (`messageEvents: "all"`): core's two queries and its one lookup a
message, no Discord call and no AI unless it's an answer in an application thread. camel-builder shouldn't switch the
combo to "addressed" (applications' README says why).

**The event bus** (core v2, as [seams.md](seams.md) sets out: `core.emit(name, data)` and `on: { name: handler }`, in
the same event and transaction; `emit` gives back the listeners' answers, in compose order). A listener's throw is
undone and logged, and never undoes the emitter's change. Every event's data also has `guild`.

| Event | Emitted by | Listened to by | Data → answer |
|---|---|---|---|
| `roster:changed` | roster | shifts; roblox, outside the combo | `{ user, dept, kind }`. Removed from the department they're on duty for: clocked out. roblox checks the nickname when its Nickname uses `{callsign}`. |
| `roster:left` | roster | shifts | `{ user, at }`. Their shift ends at the leave. |
| `roster:profile` | roster (the member card) | shifts, sessions, discipline | `{ user, viewer }` → one line for the service record, or null (discipline answers only the member and those who may see their record). |
| `roster:suspend` | discipline | roster | `{ user, dept \| null, until, case }` → `{ taken, text }`: roster takes and keeps that department's roles (all, when null). |
| `roster:restore` | discipline | roster | `{ user, case }` → `{ given, text }`: gives back what it kept, unless they hold one of that department's ranks again. |
| `shifts:may-clock-in` | shifts | discipline | `{ user, dept }` → a refusal sentence while suspended from that department (or all), or null. |
| `discipline:suspended` | discipline | shifts | `{ user, dept \| null }`. Clock them out if on duty there. |
| `shifts:ended` | shifts | none here; pay is the bot's `custom` module, emitting `economy:reward` | `{ user, name, dept, ms, endedBy }`. |
| `sessions:started` | sessions, when a session goes live | none in v1 | `{ n, host }`. |
| `sessions:ended` | sessions | shifts | `{ n }`. With **Clock out when a session ends**, everyone on duty is clocked out. |
| `erlc:status` | sessions, at its `refresh:{n}` timer while a session is live | erlc | `{}` → `{ players, max, queue, code }`, or null (not connected, or the game didn't answer). |
| `applications:decided` | applications (its own spec) | roster | `{ number, user, name, position, outcome, by, gaveRoles, tookRoles }`. Accepted, and `gaveRoles` holds a department's role or rank roles: they join that department at the rank given, or at the lowest rank (the roster gives it) when only the department role was, with the next free callsign and a `👋 Joined` post. |
| `roster:forget` | roster's Delete records, or the module whose own delete button was pressed in a bot without roster | every RP module | `{ user, by }`. Delete that member's rows. |

The application link needs no setting: a position that gives Police's lowest rank role is the Police application.
Roles win here too, so a reopened or reversed application that takes the role away takes them off the roster at the
next check, and a position that gives a rank by hand-picked role is followed the same way. Each module works alone;
a seam is on only when both of its modules are in the bot.

**Timers** (core's, never `ctx.schedule`): roster `panel:{dept}` (15 s debounce), `import:{dept}`, `check` (the daily
role check, continuing), `sweep` (daily); shifts `board` (10 s debounce), `check:{shift}`, `out:{shift}`, `week`
(each week start), `sweep`; sessions `vote:{n}`, `end:{n}`, `card:{n}` (3 s debounce), `refresh:{n}` (plug-in),
`schedule` (from `SCHEDULE`), `sweep`; discipline `unsuspend:{n}`, `sweep`. A debounce timer is set only when the
row's `dirty_at` was empty, so a stream of changes can't keep pushing it back (core's `sooner` does the same). Each
module's `sweep` is core v2's hourly hook, bot-wide over its own tables, on its `daily` run, in place of a per-server
sweep timer. The `week` timer is armed by a server's first use of the module and set again each time it runs; a `settingsChanged` handler (core v2) moves
the `week` timer when **Weeks start on** or the time zone changes.

**The queue**: role changes for many members (Add members, a removed department, suspension roles) in lane
`moderation` (100 a minute, under camel's 120 role actions a minute per bot); roster panels in lane `send`; without the
members intent, the daily check's `fetchMember` calls in lane `other`, one job per member (60 a minute, so a roster of
1,000 takes about 17 minutes); nicknames (code switch) in `moderation`.

**The daily role check** (roster). With the members intent: page `listMembers` (1,000 a call, so 50 calls for a
50,000-member server), continuing from the `check` timer when `core.timeLeft()` runs low. Without it: `fetchMember`
for each member on the roster, through the queue. For each member: gone, a `left` change; for each department, the
highest rank role they hold is their rank (a `drift` change when it differs; no rank role left: `No rank`); a rank
role of a department they're not in, they join it (`drift`). Suspended members are skipped. Nothing is ever given or
taken back to match the roster: the roles win. The same check runs for a member whenever the bot fetches them anyway
(their own command or button, or a card about them). With the members intent, the `member` leave event does the
leave part at once.

**`core.post` purposes**: roster `roster` (panels), `changes`; shifts `board`, `log`, `check`, `report`; sessions
`session`; discipline `notice`. A refusal shows on the module's /settings page and is told to whoever pressed.

**Forms**: 8 of the bot's 25 (roster 4, shifts 1, sessions 1, discipline 2; erlc has none). With applications (5)
that is 13, and with events (about 6) 19.

**`ctx.decide`, `ctx.ai`, agents**: none in the RP modules. Nothing here is a judgement a model should make: ranks,
hours, votes and discipline are counted, and staff decide. When the AI budget runs out, they don't change. In the
combo, applications' AI notes (its `ctx.decide` and a short `ctx.ai` summary, about $0.0005 an application by its
spec's estimate) are the only AI spend.

**`ctx.roblox.erlc`**: the plug-in only. It reads at connect, at `erlc server`, and every 2 minutes per live
session, and camel serves those from one shared read every 5 s per private server. The logs come as `erlc` events,
at most one every 10 s, each one query to find its Discord server and at most one post per channel (10 mod-call cards
at most). Nothing here uses `ctx.fetch`.

**The registry** (`core.module(id)`, reads only). Roster's `api`: `rankRoles(guild)` (every department's rank roles,
which the roblox module refuses as binds) and `callsignOf(guild, user)` (their callsign in their first department, or
null, for roblox's `{callsign}`). With the roblox module in the bot, roster reads `roblox.boundRoles` (refused as
ranks), `roblox.namesOf` (the panel) and `roblox.account` (the member card), and erlc reads `roblox.discordOf` (its
players as members). Nothing here reads roblox's tables.

**Cost per day** (Discord calls; no AI):

| Server | Typical day | Discord calls |
|---|---|---|
| 100 members, roster 15 | 10 shifts, 4 checks, 1 session, 2 rank changes | about 90 |
| 5,000 members, roster 150 | 120 shifts, 50 checks, 4 sessions (pings to 300), 10 rank changes, daily check (5 pages) | about 1,100 |
| 50,000 members, roster 1,000 | 800 shifts, 300 checks, 8 sessions, 30 changes, daily check (50 pages, or 1,000 queued fetches without the intent) | about 5,500, the bulk queued |

A clock-in is 2 core queries, 3 of its own, one `fetchMember` (whose roles go to `core.isStaff`), the reply and at
most a role and a log line. A still-here check is one post and a delete or an edit. The plug-in adds 30 reads an
hour per live session (served from camel's shared read, outside Discord) and, with log channels picked, about one post
a minute while the game is busy. Applications' messages are on top (its spec).

## 9. Changes people will ask for

Files, one job each. Roster: `index.ts`, `settings.ts`, `config.ts`, `copy.ts`, `presets.ts`, `store.ts`,
`builder.ts`, `panel.ts`, `card.ts`, `authority.ts`, `change.ts`, `callsigns.ts`, `check.ts`, `bus.ts`. Shifts:
`index.ts`, `settings.ts`, `config.ts`, `copy.ts`, `store.ts`, `clock.ts`, `board.ts`, `check.ts`, `hours.ts`,
`report.ts`, `quota.ts`, `admin.ts`, `bus.ts`. Sessions: `index.ts`, `settings.ts`, `config.ts`, `copy.ts`, `store.ts`,
`host.ts`, `cards.ts`, `live.ts`, `pings.ts`, `bus.ts`. Discipline: `index.ts`, `settings.ts`, `config.ts`, `copy.ts`,
`store.ts`, `issue.ts`, `notice.ts`, `record.ts`, `effects.ts`, `rules.ts`, `bus.ts`. Erlc: `index.ts`, `config.ts`,
`copy.ts`, `store.ts`, `connect.ts`, `status.ts`, `logs.ts`.

1. **"Our departments and ranks are …"** In Discord with `roster departments`. For every server, camel-builder adds
   a preset or a `DEFAULT_DEPARTMENTS` entry in `presets.ts` (rank names; staff still pick or make the roles).
2. **"Put the callsign in their nickname."** With the roblox module in the bot, its Nickname setting
   (`{callsign} | {roblox}`) does it, and roster's `NICKNAMES` stays off (one nickname writer). Otherwise
   `NICKNAMES = true` and `NICK_FORMAT` in roster's `config.ts`, and
   `moderation: true` in its manifest (servers are asked for Kick, Ban, Timeout and Manage Nicknames; the README says
   so, and that with the moderation module in the bot nothing more is asked). `callsigns.ts` sets it on every change
   through the queue; Discord can't rename the owner or anyone above the bot's role. When moderation's nickname
   policing comes (later in its spec), it must skip names in `NICK_FORMAT`.
3. **"Callsign blocks by rank (command 1–9, supervisors 10–29)."** A `blocks` map per department in `presets.ts`, read
   by `nextCallsign` in `callsigns.ts`.
4. **"Different quotas for different ranks or departments."** `quotaFor(member)` in shifts' `quota.ts`.
5. **"Pay coins for duty time" / "a salary per rank."** With economy: a `shifts:ended` listener emitting
   `economy:reward` (per hour, `from: "custom"`), or a weekly timer per rank, in a `custom` module.
6. **"Sessions every Saturday at 6 PM."** Planned with sign-ups: add the events module (its weekly repeat). Just a
   vote at that time: `SCHEDULE` in sessions' `config.ts` (`{ day: "sat", time: "18:00", title }`): a `schedule` timer
   posts the vote card then, in the server's time zone.
7. **"3 strikes is an automatic suspension."** `afterIssue` in discipline's `rules.ts`, empty by default; the README
   says the staff decide by default on purpose.
8. **"DM them their discipline / promotion."** `DM_NOTICES = true` and `messages: true` (servers are asked for Manage
   Messages), `ctx.discord.dm` in a try in `notice.ts`; the channel post stays.
9. **"Accepted applicants join the department."** Nothing to change: the position gives the department's lowest rank
   role (or its department role) in `apply positions`, and the roster follows (section 8).
10. **"A promotion needs 10 hours of duty / a training."** A check in roster's `authority.ts` reading `roster:profile`
    answers, or a new `roster:may-promote` bus event shifts and sessions answer.
11. **"Leave of absence."** Later (14). Now: an "On leave" role in **No quota for**.
12. **"Kick or message players in game from Discord."** `COMMANDS = true` in erlc's `config.ts` (the README's steps,
    5.12). Say that it asks the bot's owner on the publish card, and the private server's owner to authorize camel's
    application. Kills and 911 calls to a channel: add `kill` or `emergency` to erlc's manifest `events` and a line in
    `logs.ts`.
13. **"Change the words."** Each module's `copy.ts`. RP flavour (`📻 Radio check` for the still-here ping, `10-8`
    and `10-7` for clock in and out) goes there; the defaults stay plain because shifts is also used alone by cafes
    and staff teams.

## 10. Edge cases and abuse

- **Role order.** Ranks are read from `listRoles` each time, so a role moved in Discord re-orders the ranks. The bot's
  own role below a rank role: Discord refuses, the change isn't stored, the answer says what to drag where, and
  /settings shows `roles`. The department page warns ahead when every bot or integration role is below the top rank
  (section 11 says why that's only a hint).
- **Staff low in the role list.** A staff role near the bottom can't give a rank above it through the bot, exactly as
  Discord wouldn't let it by hand (5.4, rule 4). The refusal names the role.
- **Promotion abuse.** Command can only give ranks below their own, in their own department; nobody changes their
  own rank; every change has who and when, a reason for demotions and removals, and a public post. Staff and the owner
  can undo any change from the member card. Rank roles with admin powers are warned about on the department page.
- **Reaching across departments.** A rank in one department gives no power in another: command adds, promotes,
  disciplines and suspends only in departments where they outrank the member, and a department-command suspension
  takes only that department's roles.
- **Two people at once.** Rank changes read the rank fresh at submit; case changes and session state changes are
  guarded updates (`… where status = 'active'`, `… where state = 'live'`), so one wins and the other is told who
  did it first.
- **Deleted roles.** A deleted rank role drops out of the ranks; its members show under `No rank`, and /settings says
  `{k} members of {dept} lost their rank role.` A deleted department role: as none. A deleted on-duty or suspended
  role: a problem, and the feature skips it. A suspension whose taken role was deleted gives back the rest.
- **Deleted channels and messages.** Panels, the board and session cards that are gone are dropped (10008), and the
  next post makes new ones; a refusing channel goes through `core.post`'s stop and /settings. A session whose card is
  gone still runs its timers and posts its live post.
- **The member left.** Found by the leave event (intent) or the daily check; at any rank change or issue,
  `fetchMember` null answers `{name} isn't in the server any more.` Their open shift ends at the leave or at the check.
- **Forgotten clock-outs.** The still-here check (5.7). Bot downtime: a late `out` timer still ends the shift at the
  check's time, never later. Unless someone answers a check, no shift counts more than **Check after**.
- **Clocking games.** A 30 s cooldown; shifts under a minute don't count; one active shift per member across
  departments; breaks don't count; staff adjustments are logged and shown to the member; the weekly report counts
  shifts the bot ended. Someone who answers every check while away from the game isn't caught; that needs the
  roblox module's links and the plug-in's players (later).
- **Check pings in a busy duty channel.** Answered checks are deleted at once; unanswered ones shrink to one line.
  With ten people on duty, a two-hour session gives at most a handful of pings.
- **Session spam.** Only hosts start sessions; one live session and one open vote per server at a time (`A session
  is live already. End it first.` · `A vote is open already.`); Need players once per 15 minutes; pings at most 400
  people (5 messages of 80), each once.
- **Votes from alts.** A vote is one per account, and the host still decides when to go live. The README suggests
  verification for servers that care.
- **Discipline on equals or above.** Refused for command at or above in that department; staff only on members whose
  highest role is below theirs; the owner can't be given discipline.
- **Notices in a channel the member can't see.** Discord doesn't notify someone of a mention in a channel they can't
  see. The channel question and its help say so, and `discipline record` always shows a member their own record.
- **Wiping records.** Only the owner can delete a member's records, and the roster keeps a nameless line saying who
  did. Revoking a case is logged on the notice with who and why.
- **Raids.** Nothing here reacts to joins; buttons need a role or the roster, and votes only start a host's decision.
- **Many servers.** Everything is keyed by server; the queue and timers are per server; the daily check is spread by
  starting at a random minute per server.
- **Rate limits.** Camel allows 120 role actions a minute per bot, across all its servers: role changes past one or
  two go through the queue (100 a minute); Make rank roles (10 creates) fits one event and hands any rest to the
  queue; pings are 5 messages at most.
- **Time zones.** Weeks and the `SCHEDULE` vote time follow core v2's server time zone, so a week starting Monday
  stays Monday across daylight saving; until v2, UTC, and the hours card says `Weeks start Monday 00:00 UTC.`
- **Big rosters.** Panels continue in up to 5 messages per department (about 500 members); the member card pages the
  history; the leaderboard pages by 10.
- **Game key leaks or changes.** The bot never sees the key, so nothing it posts or logs can leak it. A new key made
  in the game stops the old one at once; camel rests a key the game keeps refusing for 10 minutes, and the connect card
  and /settings say to save the new one on the bot's page. The README says to make a new key in the game if it may
  have leaked.
- **One private server, two Discord servers.** The first Discord server to connect gets it; another gets `This bot
  already shows **City RP** in another Discord server…`. An `erlc` event for a private server tied to no Discord
  server is dropped.
- **Log floods.** A busy server's commands are one message an event (at most one every 10 s), and mod calls 10 cards
  an event; joins and leaves are off (`LOG_JOINS`).

## 11. Platform gaps

| Gap | Workaround |
|---|---|
| **One ER:LC private server a bot, and only the bot's owner adds its key.** The manifest's `erlc` names one secret, and bot secrets are per bot, not per Discord server. | The plug-in ties the private server to the first Discord server that connects and refuses another with a sentence. Ask camel: per-server ER:LC keys, saved by that server's Manage Server staff on a camel page, as roblox.md asks for ranking keys. |
| **`ctx.fetch` is https only.** Game servers like FiveM answer on plain http. | Later: the public https server list by join code, best effort. |
| **Role pings.** Bots ping users only. | The 🔔 session pings list, those who voted, and the member a post is about. |
| **Which role is the bot's own**, and a role's permissions: `listRoles` says neither. | Try, catch Discord's refusal, explain it. Ahead of time, a hint: the bot's own role is one of the bot and integration roles (`managed`), so when all of those sit below a rank, the bot's role does too. It can be wrong only when a server gave the bot a higher plain role as well, so the page says "looks lower". A tip about admin powers on rank roles. Ask camel: the bot's highest role position in `getServer`. |
| **Members intent isn't guaranteed** on the shared app. | `fetchMember` for every check, the daily check through the queue for leavers and hand changes, Add members instead of finding holders. camel-builder tells own-app owners to switch it on. |
| **Command forms don't reach the bot live** (#275). | Every form opens from a button or select. |

## 12. Out of scope

- **Member moderation** (warns, timeouts, bans for members): the moderation template. Discipline is staff records.
- **Applications**: the applications template, in this combo by default; accepted applicants join departments by
  the roles their position gives (section 8). No second application flow here.
- **Roblox accounts, group ranks and nicknames**: the roblox module's (roblox.md). With it in the bot, the roster
  shows members' Roblox names and pictures and the plug-in names players as members (seams below). Setting group ranks
  from roster promotions and suspensions, and "on duty but not in the game", are later in both specs.
- **Dispatch, calls for service, unit status boards, arrest and citation reports** (8 and 9 bots): case-by-case
  roleplay tools, better as their own module or an AI dispatcher (ai-character); not every RP server wants them.
- **Characters, money, jobs and vehicles**: economy and story templates.
- **In-game commands on by default**: one misclick reaches the game server, so they're `COMMANDS` in code, off
  (decision 12), and the README says how to turn them on (5.12).
- **Automatic punishments** from strike counts or missed quotas: by design, staff decide (a code hook exists).
- **Planned sessions with sign-ups**: the events module's events (below).
- **Web dashboards and exports**: camel bots have no web pages; records live in Discord.
- **Network-wide blacklists across servers** (1 bot): a moderation feature.

**Seams with other templates**

- **applications**: departments are positions (its Roleplay department preset). The roster listens to
  `applications:decided` and follows the roles the position gave (section 8); applications calls nothing here and
  keeps no roster data. applications.md's rp-community bullet already says this.
- **events**: sessions are not events, and events are not sessions. Sessions owns the session that starts when people
  are ready (start now, a vote, live, full, need players, attendance, end), whose states and pings an event doesn't
  have; it has no planned card, no RSVPs and no time parser of its own. Events owns anything at a set time with
  sign-ups (a Saturday session, a training, a patrol night): Going, Maybe, spots, a waiting list, the reminder ping.
  When it's time, the host starts the session with `session host` › Start now. They share core v2's time zone and the
  ping message format (80 mentions, 5 messages), and keep separate 🔔 lists (session pings and post pings). Later,
  sessions could listen to events' `events:started` to ping the host with Go live and fold those going into the live
  post's pings. events.md says the same now. `SCHEDULE`'s repeating votes use core's `time.ts` repeats, so sessions
  keeps no time parser.
- **moderation**: separate records and command names (`discipline`, not `warn`); the same rule for staff acting on
  others (highest role below yours). Nicknames for callsigns use moderation's `moderation` flag, so a bot with both
  asks for nothing more; moderation's nickname policing (later) skips names in roster's `NICK_FORMAT`. A member's
  card may show moderation's warning count later.
- **roblox** (roblox.md): departments live in Discord, ranks in Roblox, and the two never fight over a role. The
  roster's rank picker refuses `roblox.boundRoles` (`{role} follows Roblox group ranks. A role follows either the
  roster or Roblox, not both.`), and roblox refuses roster's `rankRoles` as binds. With roblox in the bot, the roster
  panel adds each linked member's Roblox username (`roblox.namesOf`, one query a redraw), and the member card their
  Roblox name and headshot (`roblox.account`, then `ctx.roblox.avatar`). The plug-in names players as members with
  `roblox.discordOf`. roblox's Nickname may use the roster's callsign (`callsignOf`, `{callsign}`) and checks the name
  on `roster:changed`; with roblox's `NICKNAMES` on, roster's stays off, so one module writes nicknames. Later in both
  specs: group ranks from roster promotions, demotions and suspensions (a Suspended rank, `heldRoles`, a `rank` field on
  `roster:changed`), and shifts' "on duty but not in game" with `roblox.account` and the plug-in's players.
- **verification**: "verified to clock in" is a **Who can clock in** role.
- **tickets**: appeals later can open a ticket; until then the notice says to talk to the staff.
- **economy**: pay for duty or rank (change 5, an `economy:reward` from `custom`); fines are economy's staff takes.
- **welcome**: its card can point to the roster or sessions channel.
- **leveling, games, giveaways, store, collecting, ai-character, ai-helpdesk, voice-character**: none. An
  ai-helpdesk can answer "how do I clock in" from the board's text.

## 13. Acceptance scenarios

People: Ada owns the server; Bo is Police Sergeant; Cy is Police Officer (and, where said, Fire Firefighter); Fi is
Police Lieutenant; Gus is Fire Captain; Di is a member; Ed is staff (the General staff role "Staff", above every rank
role); Hal is staff through "Helper", a role that sits below Police's Captain and above its Senior Officer. The Police
preset's ranks are made; **Can change ranks** is Sergeant and above in Police and Captain and above in Fire, unless
said. The rig's `listRoles` puts the bot's managed role above all of these unless said.

**Roster**

1. **Make a department.** Given no departments, when Ada picks Police in New department from…, then a department
   "Police" exists at once with callsigns P-01 to P-99 and no rank roles, and no form opens; when she presses Make
   rank roles for me, then 10 roles are made with "Police" highest and Chief to Probationary Officer below it in
   order, no `editRole` is called, and the page lists 9 ranks.
2. **Ranks follow Discord.** Given ranks picked as roles A, B, C, when role C is moved above A in Discord, then the
   next member card lists C first.
3. **Bad rank roles.** Picking @everyone, a managed role or another department's rank is refused with its sentence
   and nothing changes.
4. **Picking roles finds who holds them.** Given the members intent and three members holding Police rank roles, one
   named `P-12 | Cy`, when Ada picks those roles, then all three are on the roster at their highest rank, Cy has
   callsign P-12 and the others none, no role is given or taken, and nothing is posted. Given `listMembers` throws
   (no intent), the answer says `I can't read the member list here…` and nobody is added.
5. **The bot-role hint.** Given every managed role sits below Police's Chief, then the department page shows `⚠️ The
   bot's role looks lower than @Chief…`; given one managed role above every rank, it shows nothing.
6. **Add members.** When Ada adds Cy and Di at Probationary Officer, then their role changes are queued in lane
   `moderation`, each gets the rank and the department role, they get P-01 and P-02, and `roster_changes` has two
   `join` rows.
7. **Promote within command.** When Bo promotes Cy from Officer to Senior Officer with note "Great work", then Cy
   holds Senior Officer and not Officer, the rank changes channel gets a post pinging Cy with `**Officer** → **Senior
   Officer**` and `> Great work`, and the panel is redrawn once within 15 s.
8. **Chain of command.** Bo can't promote Cy to Sergeant (`You can only give ranks below your own (Sergeant).`),
   can't change Lieutenant Fi (`…the same as you or above…`), and can't change himself (`You can't change your own
   rank.`). Cy (Officer) is told `Only Police's Sergeant and above, and the staff, can change ranks there.` Ed can
   do all of these.
9. **Staff go only as high as their own role.** When Hal promotes Cy to Captain, then nothing changes and Hal is told
   `@Captain is at or above your own highest role, so only someone higher up can give it.`; when Hal promotes Cy to
   Senior Officer, it's done.
10. **Departments are separate.** Given Cy is also Fire Firefighter, when Bo opens Cy's card, then only Police is
    offered; when a forged `roster:up:{cy}:fire` submit comes from Bo, then it is refused with `Only Fire's Captain
    and above, and the staff, can change ranks there.` and nothing changes. Gus can promote Cy in Fire and can't touch
    Cy's Police rank.
11. **The owner's roles.** When Ed opens Ada's card, then it has no controls; a forged change for Ada answers `The
    bot can't change the server owner's roles…` and calls no role action.
12. **Form submitted after losing rank.** Given Bo opened Cy's card, when Bo is demoted and then submits the promote
    form, then nothing changes and Bo gets the refusal.
13. **Role refused.** Given `refuseRoles` refuses Sergeant, when Ed promotes Cy to Sergeant, then Cy's rank is
    unchanged, nothing is posted, Ed is told `I couldn't give @Sergeant…`, and /settings' Roster page shows the problem.
14. **Demotion needs a reason.** Choosing Demote to… opens `roster-reason`, whose reason is required.
15. **Callsigns.** Given P-01 to P-99 with Cy P-01, when Ed sets Di's callsign to `P-01`, then it's refused naming Cy;
    empty gives the next free one; removing Cy frees P-01 for the next join.
16. **Drift, and the roles win.** Given Cy is Officer on the roster, when someone gives Cy Sergeant by hand and the
    daily check runs, then Cy is Sergeant on the roster with a `drift` change, nothing is posted, and no role is given
    or taken (Cy keeps Officer too).
17. **Leave.** Given Cy is on duty, when Cy leaves the server (member event), then Cy is off the roster, the shift ends
    at the leave, and the panel redraws.
18. **Panel without pings.** When Ada presses Post the roster here, then each panel's first send has no mentions and
    the edit that follows lists the members.
19. **Accepted applicant joins.** Given a position that gives Police's Probationary Officer role, when
    `applications:decided` comes with outcome accepted and that role in `gaveRoles`, then Di is on the Police roster
    at Probationary Officer with the next free callsign, the rank changes post ends `Application #4`, and the change's
    `source` is `application:4`. Given `gaveRoles` holds only the Police department role, the roster gives Di
    Probationary Officer. Given outcome denied, nothing changes.
20. **Deleting records is the owner's.** Ed's card for Cy has no delete button, and a forged press answers `Only the
    server's owner can delete records.`; when Ada deletes Cy's records, then every module's rows for Cy are gone and
    one `roster_changes` row without Cy's name says who deleted them.

**Duty**

21. **Clock in and out.** When Cy presses Clock in, then `shifts_active` has Cy and the board lists Cy within 10 s;
    after a 20-minute break and 2 hours in all, Clock out answers `This shift was 1 h 40 m.`
22. **Who can clock in.** Given departments exist, when Di (no department) presses Clock in, then `Only members of a
    department can clock in…`.
23. **Still here.** Given Cy clocked in at 12:00 from the board, when the `check` timer fires at 14:00, then a message
    in the board's channel pings Cy; when Cy presses I'm still here, the message is deleted and the next check is at
    16:00. If nobody presses, at 14:15 Cy is clocked out with the shift ending 14:00 and `ended_by` `bot`, and the
    message reads `**Cy** was clocked out at 14:00, with no answer to the check.` with Clock in again. Di pressing it
    is told `This button is for Cy.`; Cy pressing it starts a new shift from now.
24. **Where the check goes.** Given the board's channel refuses (`refuse`), the check posts in the channel Cy clocked
    in from; given every channel refuses, the shift ends at the check's time and /settings' Duty page shows the
    `check` problem.
25. **Quota and report.** Given a 4 h quota, Cy with 5 h and Di with 1 h this week, one of Di's shifts ended by the
    bot, when the week timer fires, then the report shows `✅ 1 did it · ❌ 1 didn't`, Di at `1 h`, and `1 shift was
    ended by the bot…`.
26. **Staff edits.** When Ed adds 1 h to Cy with reason "Radio outage", then Cy's hours include it and say `Includes
    +1 h added by staff.`, and `shifts_adjust` has the row. When Cy runs `duty shifts`, the answer is `Only the staff
    can change shifts.`
27. **Leaderboard.** `duty top` lists names (no mentions); This week includes Cy's running shift.

**Sessions**

28. **Start now.** Given join code ABCD and Di on the session pings list, when Bo (host) presses Start now, then a
    live post shows `Join code **ABCD**`, a ping message mentions Di, and a second Start now answers `A session is live
    already…`.
29. **Vote passes.** Given 5 votes needed, when 5 members press Vote, then the card says the vote passed and the host
    is pinged with Go live; when Bo presses Go live, the live post pings all 5 voters once each and the card links it.
30. **Vote fails.** Given 3 votes when the vote timer fires, then the card says `…3 of 5 votes. No session this
    time.` and its buttons are gone.
31. **Details first.** When Bo submits `sessions-now` with title "Training" and How to start "Start with a vote", then
    the vote card's title is Training.
32. **Attendance and end.** When Cy and Di press I'm here and Bo ends the session, then the ended card shows
    `Attended (2)`, `sessions:ended` is emitted, and with **Clock out when a session ends** on, Cy's shift ends.
33. **Hosts only.** When Di presses End, then `Only hosts can do that.` and the session stays live.
34. **Nobody on the pings list.** Given an empty list, the host card says `Nobody has turned on session pings yet…`;
    given 12 on it, `12 people get session pings.`

**Discipline**

35. **First issue asks for a channel.** Given no discipline channel, when Ed runs `discipline issue member:Cy`, then the
    card asks where notices go; after picking #staff-notices, the kind select shows.
36. **Warning.** When Ed gives Cy a Warning with reason "Left a scene", then case #1 is active for 30 days, the notice
    in #staff-notices pings Cy with no proof, and Cy's member card shows `⚖️ 1 active`.
37. **Equal rank refused.** When Bo (Sergeant, not staff) issues to Lieutenant Fi, then `Only the staff, and
    department command above Fi, can give them discipline.`
38. **Staff and role order.** When Hal gives Ed a warning, then `You can only give discipline to members whose
    highest role is below yours.`
39. **A department's suspension stays in its department.** Given Cy is Police Officer and Fire Firefighter, when Bo
    suspends Cy for 7d, then the case's `dept` is police, Cy loses the Police and Officer roles and keeps the Fire
    ones, Cy's Police shift ends, Clock in for Police answers `You're suspended from Police until…` while Clock in for
    Fire works, and the Police panel shows ⏸️. When `unsuspend` fires, the Police roles come back and Cy is pinged.
40. **A server-wide suspension.** Given a Suspended role is set, when Ed suspends Cy, then every department's roles are
    taken and the Suspended role given; when Ed presses End suspension now, they come back and the Suspended role goes.
41. **Restoring follows the roles.** Given Cy was suspended from Police, when someone gives Cy Sergeant by hand before
    the end, then at `unsuspend` Officer isn't given back and Cy stays Sergeant.
42. **Revoke.** When Bo revokes his case with "Wrong person", then the case is revoked, the notice ends `Revoked by
    Bo…`, and Cy is pinged `Case #… was revoked, so it's off your record.` with the reason. When Di runs `discipline
    record member:Cy`, then `You can see your own record…`.
43. **Expiry.** Given Cy's warning given 31 days ago, then `discipline record` shows it as ended and `0 active`.

**Plug-in and platform**

44. **Connect.** Given `ERLC_SERVER_KEY` and a stubbed `ctx.roblox.erlc` answering server "City RP", 23 of 40, when
    Ada presses Connect, then `erlc_servers` ties City RP's id to the server and the card says `Connected to **City
    RP**…`. Given no `ERLC_SERVER_KEY`, the card says the bot's owner adds it first and no read is made. Given the stub
    throws camel's refused-key error, nothing is stored and the card says `The game didn't accept the key…`.
45. **Logs.** Given City RP connected and an In-game commands channel, when `rig.erlc([{ type: "command", at, player:
    { name: "builderman", id: 20 }, command: ":h hi" }], { id: <City RP's id>, name: "City RP" })` arrives, then one
    message in that channel says `⌨️ builderman ran :h hi`; with the roblox module and Bo linked to 20, it says
    `builderman (@Bo) ran :h hi`. Given an `erlc` event for a private server tied to no Discord server, nothing posts.
46. **Mod calls.** Given a Mod calls channel and 12 `modcall` entries in one event, then 10 cards and one `…and 2 more
    mod calls.` line, pinging nobody; Ed's I'm on it edits a card to `👀 Ed is on it.`; Di's press gets `Only the
    staff can do that.`
47. **Read-only by default.** Given the default config, the assembled manifest has `erlc: { events: ["command",
    "modcall"] }`, no `erlcCommands` and no `erlc command`; with `COMMANDS`, `erlcCommands: true` and the command.
48. **Roblox names on the roster.** Given the roblox module and Cy linked as `cy_rbx`, then the Police panel's line for
    Cy ends `· cy_rbx`, and Cy's card shows `🎮 Roblox **cy_rbx**` with the Roblox headshot; with Cy unlinked, or
    without roblox, neither.
49. **Bound roles aren't ranks.** Given roblox binds @Sergeant to a group rank, when Ada picks @Sergeant as a Police
    rank, then `@Sergeant follows Roblox group ranks…` and nothing changes.
50. **No AI, no message cost.** The four RP modules composed alone have no message handler and run nothing on a
    message; with applications in the combo, a message outside its threads runs no Discord call and no AI. `ctx.ai`
    and `ctx.decide` are never called by an RP module in any scenario.
51. **Alone.** Each module bundled alone (core + one) passes the catalog checks; shifts alone lets anyone clock in;
    discipline alone suspends with only the Suspended role and the clock-in block.

**Builder-eval tasks** (camel-builder changes the copied code; the tests above still pass):

- "Day one": given the combo and a rig server with Police, Sheriff and Fire roles held by 28 members, a scripted
  owner follows section 4's day one, and each step answers as written.
- "Add a Transportation preset with these 5 ranks" (`presets.ts`).
- "Put callsigns in nicknames" (`NICKNAMES`, `moderation: true`; the README line about permissions).
- "Fire's weekly quota is 3 hours, everyone else 2" (`quotaFor` in `quota.ts`).
- "Start a session vote every Saturday at 6 PM" (`SCHEDULE`).
- "Three active strikes suspend for 3 days" (`afterIssue` in `rules.ts`).
- "Say 10-8 and 10-7 instead of clock in and out" (`copy.ts` only).

## 14. Scope

Tier 3 means the smallest version that is excellent, not the most features. So v1 is four lean modules plus
applications (already specced), built and shipped in this order, each useful alone:

1. **roster** (rosters and ranks are asked for by 53% of these bots, promotions by 22%);
2. **sessions** (23%; the thing that gets people into the game tonight);
3. **shifts** (11–14%, and asked for alone outside roleplay);
4. **discipline** (10%; staff records).

**The smallest excellent v1** an RP server would love is roster + sessions + applications: who's who and at what
rank, kept true to Discord's roles; promotions that respect the chain of command; a vote that becomes a live post
with the join code and pings the people who asked. If the build has to stop early, it stops there, and the combo
ships with what's done.

**v1 must have**

- **roster**: the builder with 10 presets made in one pick, picked (with holders found and callsigns read from names)
  or made rank roles in Discord's order, the bot-role hint, department role, who can change ranks, Add members; the
  live panel; the member card with promote, demote, remove, add, callsigns and history, checked by `canChange` (7
  rules); rank change posts; accepted applicants joining by role; the daily check and leave handling; Delete records
  for the owner.
- **sessions**: start now, vote (with the details form's radio), live post with pings, the 🔔 session pings list,
  Need players, Full, attendance, end and auto-end.
- **shifts**: board, clock card, breaks, on-duty role, the still-here check (2 hours, 15 minutes, Clock in again),
  hours card, leaderboard (4 periods, departments), weekly report with quota, staff tools with logged adjustments,
  Clock out when a session ends.
- **discipline**: note, warning, strike and suspension with expiry, department-scoped cases, the notice in a staff
  channel, suspension with roles taken and given back through the roster, revoke, end suspension now, records.
- The bus seams of section 8, and every refusal explained and shown in /settings.

**v1, opt-in** (decision 12: read-only): the `erlc` plug-in as specified: connect, server status, players on live
posts, the in-game commands and mod calls channels. In-game commands from Discord behind `COMMANDS`, off.

**v1, with the roblox module in the bot**: Roblox names on the roster panel and the member card's Roblox line and
headshot; bound roles refused as ranks; roster's `rankRoles` and `callsignOf`; erlc's players named as members.

**Later**

- **Appeals**: an Appeal button on the notice, a form, a card in an appeals channel decided by someone other than the
  issuer (or a ticket, with tickets in the bot). Cut from v1 as the biggest piece of discipline that most servers
  already handle in tickets or DMs.
- **A one-step Move** between departments, checked on both sides.
- **Planned sessions**: with events in the bot, an `events:started` bus event that pings the host with Go live and
  adds those going to the live post's pings.
- **Quota warnings** from the weekly report through discipline.
- Leave of absence requests with approval and quota exemption; activity checks ("press I'm active by Friday").
- Rank-based callsign blocks in the builder; nicknames on by a setting once the moderation flag is cheaper to ask.
- Per-rank quotas in the builder; pay per hour with economy; a points ladder for discipline (code hook now).
- Session stats per host; `Change how long` on a case.
- Plug-in: skip the still-here check for people the game shows in the server (with the roblox module's links), kill
  and emergency-call logs, in-game messages for Need players (with `COMMANDS`), per-server keys once camel has
  them; a FiveM status plug-in by join code.
- With the roblox module: group ranks from roster promotions, demotions and suspensions (roblox.md's later list too).

**If v1 must be smaller still, cut in this order**: discipline (whole module); the weekly report; callsigns read from
names (keep numbering); the leaderboard's departments select; Clock out when a session ends. Never cut the
chain-of-command checks, the still-here check, role-order handling or the refusal messages: they are why this
template beats what people build themselves.

**The game plug-in, settled** (decision 12, 2026-10-29): register with the game, and ship read-only with the key in
camel's secret store. camel did both on main (e5cf5469): its own ER:LC application key, `ctx.roblox.erlc` with the
server's key in `ERLC_SERVER_KEY`, and the logs as `erlc` events. What the README says about the key: it reads
everything about the private server and, with in-game commands on, runs them as server management; the game's paid
API pack is needed; a new key made in the game stops the old one at once; and only the bot's owner can save it, so a
server should only connect a bot whose owner it trusts.

Settled by the lead (no longer open): the combo includes applications; discipline pings go in a staff channel, not by
DM; when the roster and Discord's roles disagree, the roles win; core v2's `emit` returns the listeners' answers.

## Review

Second author's pass, 2026-10-28.

**What changed, and why**

- **Scope cut to tier 3.** Five modules with every feature was a tier-1 build. Now: a build order (roster, sessions,
  shifts, discipline), the smallest excellent v1 named (roster + sessions + applications), and four cuts. Planned
  sessions went to the events module, taking a time parser, a planned card, RSVPs and four timers with them.
  Discipline lost its demotion and removal kinds (the roster card already does both with a required reason) and its
  appeals (later; most of these servers appeal in tickets). One-step Move went (a transfer is a removal and an add,
  each by that department's command). The quota-warning seam went to later.
- **Chain of command made correct with Discord's role order.** The old rules let staff short-circuit everything, so a
  staff role at the bottom of the list could hand out a Captain role Discord itself wouldn't let it give, and the
  self-change rule came after the staff shortcut. Now seven ordered rules: not yourself, not the owner (camel lets no
  bot act on the owner), staff only below their own highest role (Discord's Manage Roles rule, and moderation's
  `mayActOn` for discipline), command only in departments where they outrank. Suspensions by command take only that
  department's roles; before, a Police captain could strip someone's Fire ranks. Deleting records is the owner's
  alone, with a trace.
- **Still-here check.** 4 hours with 10 minutes became 2 hours with 15 minutes, counted from the last answer, with
  Clock in again after an auto clock-out and the check posted where on-duty people look (the board's channel), deleted
  when answered. A forgotten clock-out used to be worth 4 hours, more than many servers' weekly quota; real 90-minute
  patrols still never see a ping.
- **Day one.** Presets make a department in one pick (no empty form). Picking existing roles finds their holders at
  once, and callsigns are read from names like `P-12 | Cy`, so a running server's known callsigns don't change. A
  hint warns when the bot's role is plainly below the ranks, before the first promotion fails. The session host card
  says when nobody is on the pings list. A walk-through for a 40-member, three-department server is in section 4 and
  is a builder-eval task.
- **Seams.** Applications: `applications:decided` and the roles a position gives, no position link or cross-table
  read (code-only positions have no row to read). Events: sessions isn't events; events.md's rp-community line
  ("sessions are events…") needs changing to match section 12. The session list is "🔔 Ping me for sessions", apart
  from events' post list. Moderation: same staff-versus-role rule; nicknames reuse its flag. The bus uses v2's
  answers (no `data.out`), and v2's `settingsChanged`.
- **Seams pass** ([seams.md](seams.md), 2026-10-28): orders 71-75 (unique across the catalog); `sessions:live` is
  `sessions:started` (it was also a customId prefix) and `records:delete` is `roster:forget` (every event starts with
  a module id); sessions owns the live refresh and asks `erlc:status`, so erlc listens to nothing; `erlc` needs no
  `roles` (`core.isStaff` needs no flag); the sweeps are core's hook; staff-role commands' descriptions start
  "Staff:"; shift pay is an `economy:reward`; events.md now matches section 12.
- **Feasibility.** Panels post through the queue Panels post through the queue (50 sends don't fit 30 s in
  one channel). Make rank roles respects camel's 120 role actions a minute. The daily check pages `listMembers` when it
  can (50 calls for 50,000 members, not 1,000). Counters replace `max(n) + 1`. The details form uses a radio, not a
  drafts table. The combo's message cost and permissions now count applications.
- **The game API.** Re-read the docs: public applications, the shared rate limit, the read-only boundary of
  authorization links, and the blocks for repeated 4xx. The founder question in section 14 now has the facts and a
  recommendation. Key deletion after two refusals, not three, because every camel bot shares the address that gets
  blocked.
- **Copy.** The game-facing errors lost "API" and "shared address"; discipline's channel question asks for a staff
  channel members can see; RP flavour (`📻 Radio check`, `10-8`) is a `copy.ts` change, as shifts is also used by cafes.

**Disagreements with the original author, for the founder**

- **Appeals in v1.** The original had appeals with a second decider. I moved them to later to keep tier 3 small. If
  the founder sees fair appeals as the point of staff discipline, they come back as specified there, about a fifth of
  the discipline module.
- **Check after 2 hours, not 4.** The original wanted a session to finish without a ping. I weighed the forgotten
  clock-in that meets a weekly quota as worse. It's one setting either way.
- **Demotion and removal as discipline kinds.** The original logged them as cases too. I think one place for rank
  changes (the roster card, with a reason, in the service history) beats two records of the same act.

**ER:LC on camel, and the roblox seams** (2026-10-29). The plug-in moved from hand-made `ctx.fetch` calls and a key
in the database to main's `ctx.roblox.erlc` (e5cf5469): the key is the bot secret `ERLC_SERVER_KEY`, so the key form,
its submit rules and the key column went; reads are camel's shared ones, so `erlc_cache`, the minute cache and the
backoff went; the logs arrive as `erlc` events, so in-game commands and mod calls now post in channels without
polling. It ships read-only (decision 12), with `COMMANDS` off. Four platform gaps closed (secret storage, secret form
fields, the shared address, inbound events); one opened (one private server a bot). The founder question went. With
the roblox module, the roster shows Roblox names and headshots, refuses bound roles as ranks and gives roblox
`rankRoles` and `callsignOf`; group ranks from roster promotions stay later, as roblox.md's review left them.

**Asks for camel (platform), from this spec:** the bot's own highest role position in `getServer`; per-server ER:LC
keys. And for core v2: moderation's `mayActOn` as a shared helper, since two modules now use the same rule.
