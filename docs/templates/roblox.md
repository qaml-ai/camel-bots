# Roblox

Members link their Roblox account once, on camel's own link page, with **Link with Roblox** (Roblox's own sign-in),
and every camel bot in every server they share can use it. This module turns that link into a server's Roblox life:
roles from Roblox group ranks that keep themselves up to date, `/roblox whois`, staff rank changes in the group from
Discord (with an Open Cloud key in a bot secret, logged), account-age and group requirements, and a live game status
post. Switched on in code: nicknames from the Roblox name or rank, and reports and game pass purchases sent from the
server's own game.

Module id `roblox`, command group `roblox`, tables `roblox_…`, customIds `roblox:…`, forms `roblox-…`, webhook
`roblox`. Catalog order 25: after verification (20), whose gate it serves, and before welcome (30). Tier 1 (90 KB).
Needs nothing. It has a passive message handler (section 8), which never answers and never returns `STOP`.

It is built on main's `ctx.roblox` (commit 303484f2): cached reads (`user`, `users`, `avatar`, `groups`, `rank`,
`group`, `game`), camel's link page (`linked(user)`, `linkUrl()`), and `setRank` with the key in the bot's secret
ROBLOX_API_KEY (`robloxRanks: true`). In-game events use main's inbound webhooks (fbd1474c: the `webhook` handler,
`ctx.webhooks`, `ctx.crypto`), which core routes to the module whose hook is named `roblox` or `roblox-…` (af0ce75f).
It never calls roblox.com with `ctx.fetch` and never checks a profile code itself. ER:LC (`ctx.roblox.erlc`, the
`erlc` feed, main e5cf5469) is rp-community's `erlc` module, not this one (section 12).

## 1. Who it's for

**In production.** 245 of 1,836 published bots are Roblox bots (13%), the biggest kind after moderation, welcome and
tickets. 127 of them call Roblox's web APIs by hand, which fails when camel's nodes are busy, since every bot on a node
shares its addresses and Roblox limits each address. In final.json (1,721 bots, 2026-10-28), 219 carry the `roblox`
tag or name Roblox or ER:LC in their summary. 124 of those are used by people other than their owner (1,858 such
people in 7 days, counted per bot); 88 run on the shared camel app and the rest on their own apps (police and city RP
servers, shops, military groups). The biggest server using one has 1,115 members; most have under 100.

By final category: all_in_one 61, rp_community_ops 20, commerce_store 20, tickets 12, moderation 11, games 8,
assistant 8, economy 8, character 7. Their components: tickets 85, moderation 57, staff tools 52, RP operations 51,
store 44, mini-games 43, verification 36, announcements 32, welcome 26, game integration 25. So a Roblox module is
nearly always one part of an all-in-one bot, beside tickets and moderation.

What their summaries ask for (the founder's count, and mine on final.json):

| Ask | Mentions | What it means here |
|---|---|---|
| Verify or link a Roblox account | 39 (43) | The link, the Role for linked members, requirements, the verification seam |
| Group ranks to roles, rank sync, promotions | 25 | Binds kept up to date; `/roblox rank` with the key |
| ER:LC or private servers | 21 (16) | rp-community's `erlc` module (`ctx.roblox.erlc`); here, `discordOf` names its players |
| Game stats, player counts, server status | 14 | The game status post |
| Shops, Robux, game passes | 26 | Game pass roles from the game (in-game events, off); never selling Robux (decision 10) |
| Applications, shifts, sessions | 28, 11, 23 | Applications and rp-community; with Rank from accepted applications on, accepting someone sets their group rank |

Summaries also name: nicknames from the Roblox name, `/update`, "syncs military ranks and roles", "requirements",
blacklists by Roblox account (later), UGC sales alerts (out of scope), in-game reports, and "checks Roblox group
affiliations".

**The jobs.**
- Know which Roblox account each member is, honestly proven, without codes or passwords in Discord.
- Give the right roles for that account (group rank, group membership, being linked), and keep them right when ranks
  change, people unlink or leave the group.
- Let staff change group ranks from Discord within their own rank, with a log.
- Keep new accounts and shared accounts out where the server asks.
- Show the game's life in Discord: players now, visits, and (opt-in) reports and purchases from the game.
- Name people so staff can find them in game (when nicknames are on).

**Who touches it.**
- *The owner* runs `/roblox setup` once (about two minutes: pick the group, pick what the server is for, post the
  panel). The bot's owner adds the ranking key on the bot's page if staff should rank from Discord.
- *Staff* rank people, look people up, update someone's roles, and let someone in past a requirement.
- *Members* press Verify with Roblox once (or never, if they linked for another camel bot), and get their roles.

## 2. What's out there

**Roblox verification bots.** The big ones send members to their own website, where the member signs in with Roblox
(its OAuth) or puts a code in their Roblox profile. Then they give a Verified role, an Unverified role until then,
and roles from "binds": a group rank or a range of ranks, being in a group at all, not being in it (rank 0, the
guest), owning a game pass, an asset or a badge. A nickname template has placeholders for the Roblox username, the
display name, the rank in the main group, the Discord name, and the account's age. An update command re-checks one
member, a role, or everyone. Restrictions: a minimum Roblox account age, "must be in our group", blocked users and
groups, and kicking people who don't verify. Some add a reverse lookup (Roblox name to Discord member) and logs. Setup
is a dashboard plus `/setup`, which makes the Verified and Unverified roles.

What admins like: one link that works in every server, so most members are already verified; rank binds by range;
"bind the whole group" so each rank gets the role of the same name; nickname templates; free core features.

What they complain about:
- Ranks don't update by themselves. Updating someone's roles when they start typing is a paid extra in one of the big
  bots, and "update everyone" often is too.
- Numbers in profile codes hidden by Roblox's filter as ###.
- Bind setup by rank numbers is confusing (rank numbers versus role ids), and one role in two binds fights.
- A bot takes away roles staff gave by hand (binds remove "roles that don't fit").
- Nicknames cut at 32 characters in the wrong place.
- Outages when Roblox limits the bot ("Roblox is having issues").
- Linking pages that look like phishing.

**Ranking bots.** `promote`, `demote`, `setrank`, sometimes `exile`, `shout` and join-request acceptance, with
per-command role permissions, "you can only rank people below you", ranking cooldowns, and a log channel. Many still
ask for a Roblox account's browser cookie, which gives the bot the whole account. The better ones use an Open Cloud
API key with the Groups API's read and write, made on a Roblox account that may change ranks in the group. Roblox only
accepts rank changes that account could make itself. Group-owned keys are reported not to work for ranking (Roblox's
developer forum, 2025), so the key is a user's. Military groups add XP-for-promotion systems and timed "suspended"
ranks.

**Game stats bots.** A message or a channel name with players now, visits and favourites, refreshed every few
minutes; milestone posts; "the game was updated" notices; public server lists.

**In-game bridges.** A Roblox server script posts to a Discord webhook: reports, mod calls, kill and join logs,
purchases. Plain Discord webhooks can't give roles or check anything, and busy games hit Discord's limits.

**What Discord does itself** (complement it):
- *Connections*: people can show their Roblox account on their profile. Bots can't read it.
- *Discord's Roblox integration (Social SDK)*: for games whose developer built it in, the game's official server can
  give a Verified role to people who authorized the game. It needs the game's own engineering and gives no ranks.
- *Linked Roles*: apps can set role requirements from their own data. camel bots can't (section 11).
- *Onboarding, Rules Screening, verification levels*: verification's (verification.md section 2).

**What Roblox does itself.** Groups (Roblox's app now calls them communities) have ranks 0 to 255: 0 is a guest,
255 the owner. A user's own groups and ranks are public; a group may hide its member list from non-members (reported
in 2026), so the module never lists a rank's members and always reads a user's own groups.

## 3. Principles

1. **One proven link, made by the person, on camel's page.** **Link with Roblox** (Roblox's sign-in) is the main path.
   The page also offers a few words in the Roblox profile, for anyone the sign-in turns away. Both prove the account
   once, for every camel bot, and the module treats them alike: whois and the log say which was used, nothing else
   differs. Members never type a code into Discord and the bot never reads a profile. Many members of a new server are
   already linked, so the first time they talk, join or press anything, they get their roles with no step at all.
2. **The group decides, Discord follows.** A bound role follows the member's rank in the Roblox group. Ranks move in
   Roblox through one door: a staff action here (`/roblox rank`), and, when the server switches it on, an accepted
   application or the bot's own code (`roblox:set-rank`). After each change, Discord follows. The check never changes
   a rank because of a Discord role, so there are no loops and one truth.
3. **Up to date without anyone pressing anything.** Members are checked when they talk (at most every 12 hours), join,
   press a button, get verified, or are ranked, and everyone else in an hourly trickle. Update everyone is a button,
   not a paid tier. The trickle is gentle, because Roblox's limits are shared by every bot on camel's nodes.
4. **Ranks only below your own, with an Open Cloud key, logged.** A staff member can change ranks only below their own
   Roblox rank, never their own, never the owner's. Owning the Discord server doesn't count: group ranks are the
   group's. The key is Roblox's own Open Cloud key in camel's secret store. The bot never asks for a password or a
   cookie, and camel-builder refuses to build one that does.
5. **Verification keeps the human gate; this module owns the Roblox account.** With verification in the bot, its
   panel, raid mode and staff review decide who gets in, and it asks this module whether the Roblox account passes.
   Alone, this module is a complete Roblox verification bot: the link is the check.
6. **Nothing changes by surprise, and nobody loses a role until they link.** Before setup it only reads. Setup makes
   roles only when staff press a button that says so. A member who has never linked is never touched, so a server
   moving from another bot keeps everyone's roles and names until each person links here. A bound role is never one
   another module gives (the Verified role, level rewards, roster ranks).
7. **No AI where facts exist.** Ranks, links and requirements are counted by code. `ctx.decide` only suggests which
   Discord role matches a rank's name at setup, for staff to confirm.

## 4. Out of the box

**Added with no setup**, nothing in the server changes. `/roblox whois` works for anyone and any Roblox account.
`/roblox verify` shows a member their own linked account ("Staff haven't set up roles here yet.") or the link card.
`/roblox game` says "No game is set yet." The Roblox page of /settings starts with "Not set up yet. Run /roblox
setup." The message handler does nothing until setup (no query of its own).

**What it asks Discord for** (manifest):
- `roles` (Manage Roles): binds and the Role for linked members.
- `members`: joins, and listing members for Update everyone (it asks servers for nothing; the module works without it).
- `robloxRanks` with `RANKING` (on): shown to the bot's owner on the publish card; it asks servers for nothing.
  Without the key nothing ranks.
- `moderation` only with `NICKNAMES` (off). `setNickname` needs it, and it asks servers for Kick Members, Ban Members,
  Moderate Members and Manage Nicknames. camel-builder sets `NICKNAMES = true` when the bot already asks for
  `moderation` (the moderation module, or another module's switch that adds it), since it then costs nothing more.
  Section 11 asks camel for a Manage Nicknames flag on its own, after which the default can flip to on.
- `webhooks: [{ name: "roblox" }]` only with `GAME_EVENTS` (off).
- Never `messages`, `channels`, `manageRoles` or `manageChannels`.
- On the module: `staff: true` (staff buttons) and `timezone: true` (the game post's peak of the day).

**config.ts** (camel-builder changes these for the bot as a whole): `NICKNAMES` false, `RANKING` true,
`SYNC_ON_CHAT` true, `GAME_EVENTS` false, `PRESETS` (below), `MAX_BINDS` 50, `MAX_GROUPS` 5, `SWEEP_PER_HOUR` 100,
`UNLINKED_RECHECK` 1 day, `NAME_REFRESH` 7 days, `GAME_EVERY` 5 minutes, `PENDING_DAYS` 30, `READBACK_HOLD` 10
minutes, `REQUIREMENTS_ONGOING` false, `REPORTS_PER_HOUR` 20, `GAME_SECRET` "ROBLOX_GAME_SECRET", `PASS_NAMES`,
`ERLC_PLACE` 2534724415, and every text.

### Day one

- **Added and left alone.** Nothing changes. Members who try `/roblox verify` see their own account. Staff who try
  `/roblox whois` see anyone's.
- **A military group, two minutes of setup.** Pick the group (it's in the owner's own list), press **A military or
  staff group**. Ranks match the server's roles by name, the rest are offered as new roles, @Verified is made, 30-day
  accounts are the minimum. Post the panel. Members press Verify with Roblox and get @Verified and their rank role.
  Ranking from Discord waits for the bot's owner to add the key (the Ranking page says how, in three steps).
- **A police or city roleplay server (often ER:LC).** Pick the server's group if it has one, or **No group**, then **A
  roleplay server**. Members get @Verified (and @Group Member with a group); departments stay on the roster. With
  nicknames on (most RP bots have moderation, so camel-builder turns them on), names become "builderman", then "P-12 |
  builderman" once the roster gives a callsign, so staff can match players in game. The private server's players and
  logs are the `erlc` module's.
- **A game studio's community.** Pick the studio's group, press **A game's community**, and paste the game's link.
  Members get @Verified and @Group Member, with no age limit, and a status post shows players now and visits. Game
  pass roles and in-game reports need the bot's owner to switch on in-game events and add a script to the game.

### The setup flow (`/roblox setup`, Manage Server, private)

About two minutes: pick the group, pick what the server is for, post the panel. Everything is one private layout that
edits in place. Its buttons carry the id of whoever ran setup (`roblox:setup:<step>:<caller>`), since staff roles may
not exist yet: a press by anyone else gets "This setup isn't yours. Run /roblox setup to get your own."

**Step 1. The group.**

```
### Which Roblox group is this server for?
You're in these groups on Roblox. Pick yours, or type another group's link.
[select: Ace Military · you're the owner | Ace Military Police · Commander (250) | …]
[Type a group link]  [No group]
```

The list is the runner's own memberships (`ctx.roblox.linked(event.user)`, then `groups()`), owners first, then by
rank, 25 at most. Not linked: "Link your Roblox account to pick from your groups, or type the group's link." with
**Link Roblox** (a link button to `linkUrl()`) and **Type a group link**. **Type a group link** opens `roblox-group`
(one field, "Group link or id", 3 to 120 characters): any roblox.com group or community link, or the number. Not
found: "There's no Roblox group with that link. Copy it from the group's page and try again." **No group**: linking
only (a game community without a group, or an RP server whose departments live in Discord).

**Step 2. What the server is for.**

```
### What is this server for?
[🎖️ A military or staff group]  Ranks in the group decide roles.
[🚓 A roleplay server]          Police, fire or a city. Departments live in Discord.
[🎮 A game's community]         Players of your game. A Group member role and the game's live status.
```

Each is a section with its button as the accessory. Pressing one applies its preset (all of it can be changed later):

| | Military or staff group | Roleplay server | Game's community |
|---|---|---|---|
| Role for linked members | made: "Verified" | made: "Verified" | made: "Verified" |
| Rank roles | every rank matched to a role of the same name, for staff to confirm, and **Make roles for them** offered for the rest | same-name matches only, confirmed | same-name matches only, confirmed |
| Any rank in the group | none | made: "Group Member" (with a group) | made: "Group Member" (with a group) |
| Nickname (used when nicknames are on) | `{rank} \| {roblox}` | `{callsign} \| {roblox}` | `{roblox}` |
| Roblox account at least | 30 days | 30 days | 0 (none) |
| Must be in our group | off | off | off |
| Game status | off | off | asks for the game |

Why: military and staff groups run on ranks, and want "Sergeant | builderman" so ranks show in the member list; 30
days stops most throwaway accounts, while a real recruit's account is nearly always older. Roleplay servers keep
departments in Discord (rp-community's roster), want the Roblox username in the name so staff can match players in
game, and the callsign in front once the roster gives one (empty parts drop out: "builderman" until then). A game's
community wants everyone in, the group's members marked, and the game's numbers; age limits would turn new players
away. "Must be in our group" is off everywhere: recruits often join the Discord before the group.

The Role for linked members is made only when verification isn't in the bot (with it, verification's Verified role
opens the server), just above @everyone, with View Channels on, as verification makes its own. Setup then checks the
runner as a test: a role Discord refuses shows "I couldn't give you @Verified. In Server Settings > Roles, drag the
bot's role above the roles it gives." and the step stays ⬜.

**Matching by name.** For each rank, a Discord role whose name is the same after lowercasing, dropping emoji,
punctuation, a leading bracketed tag and a leading number ("[E-5] Sergeant", "5 | Sergeant" and "Sergeant 🎖️" all
match "Sergeant"). A name match is a guess, so it is shown for staff to confirm like a suggestion, and nothing is bound
until they press **Use these**. A role carrying Administrator, Manage Server, Manage Roles, Ban Members or Kick Members
is never matched by name (a new group's "Admin" isn't the server's): staff add it on the Roles page if they mean to, and
neither is another module's role. Ranks left over go to one `ctx.decide` call (`items`: one per rank, a choice of the
leftover roles' names plus "none"); answers at 0.8 or more are shown for staff to confirm too:

```
### These look like the same rank
`200` Lieutenant → @Lt.
`150` Staff Sergeant → @SSgt
[Use these]  [Not these]
```

Then: "Matched 9 of 12 ranks to roles. 3 ranks have no role yet (Holder, Recruit, Cadet)." with **Make roles for them** (each
named as the rank, made highest first so Discord's order follows the ranks, below the bot's role; a bot may make 50
roles in a server) and **Leave them**. With the AI budget used up, only exact matches. Rank 255 (the owner) and rank
0 (guests) are never offered: nobody can be given them from Discord, and "Not being in the group" covers guests.

**Step 3. The panel** (without verification): **Post the verify panel here** posts it in the channel setup was run in
(`ctx.discord.send` to the event's channel). With verification: "Verification's panel links Roblox. Set it up with
/verify setup." and no button.

**The setup card after the first run** (what `/roblox setup` shows from then on):

```
## Roblox setup
Members link their Roblox account once on camel's page. This bot gives them roles from it.
✅ **Group** Ace Military · 12 ranks · 4,210 members
✅ **Roles** 9 ranks give a role · @Verified for everyone linked
⬜ **Nicknames** Off in this bot. The bot's owner can turn them on.
⬜ **Verify panel** Not posted yet.
⬜ **Ranking from Discord** Needs a key. See Ranking.
⬜ **Game status** Off.
-# Everything else is in /settings, Roblox page.
[Group] [Roles] [Ranking] [Game] [In-game]
[Post the verify panel here] [Test it on me] [Update everyone]
```

With `NICKNAMES`: "✅ **Nicknames** Yours would be **Sergeant | builderman**." **In-game** shows only with
`GAME_EVENTS`. **Test it on me** checks the runner and answers with the member result card (5.3). **Update everyone**
is 5.5's confirm card.

**Roles page.**

```
### Roles from Roblox
Everyone linked gets @Verified.
**Ace Military**
`254` High Command → @High Command
`200` Lieutenant → @Lieutenant
`50` Sergeant → @Sergeant
… one line a rank
**More roles** Ranks 100-254 → @Officers · Any rank → @Group Member · Not in the group → @Visitor
-# A rank's role goes to members at exactly that rank. Ranges and "any rank" add to it.
[Match by name again] [Make roles for the 3 missing] [Add a role] [Remove a role]
```

**Add a role** answers privately with a role picker (`roblox:bind:role:<caller>`). Then "What gives @Officers?" (a
select, `roblox:bind:kind:<role>:<caller>`): **One rank or a range of ranks…** (opens `roblox-bind`: "From rank" 1 to
254, "To rank" optional, "Another group's link or id" optional, empty for the main group), **Any rank in Ace
Military**, **Not being in Ace Military**, **Being linked**, and with `GAME_EVENTS` **Owning a game pass…** (opens
`roblox-pass`: "Game pass link or id", "Its name"). Refused, nothing saved:
- "@everyone can't be given."
- "@Bots is a bot's or an integration's role, so nobody can give it."
- "@Verified is verification's role. It opens the server, so it stays verification's."
- "@Level 10 is a leveling reward. A role follows either levels or Roblox, not both."
- "@Sergeant is a Police rank on the roster. A role follows either the roster or Roblox, not both."
- "That's 50 roles already. Remove one first." / "That's 5 groups already."

**Remove a role**: a select of the binds (25 a page, with a pager). Removing one never takes the role from anyone; the
next check stops managing it.

**Ranking page** and **Game page**: 5.6 and 5.7. **In-game page**: 5.8.

### Without the Server Members intent

| | With it | Without it |
|---|---|---|
| Linking, binds, nicknames, whois, ranks | Works | Works |
| Roles at join for people already linked | At once | At their first message or press |
| Update everyone | Every member (it finds people linked for other camel bots) | Members this server has seen (pressed, talked, joined) |
| A member leaving | Marked at once | Noticed at their next check |

## 5. Members' side and staff's side

### 5.1 Who may press what

| What | Who | Checked by |
|---|---|---|
| The panel, Update, Done, `verify`, `whois`, `game` | anyone | each step only for the presser's own account |
| Setup's buttons and selects | whoever ran setup, with Manage Server | the caller id in the customId, and `event.permissions` on every press |
| `setup` | Manage Server | `requires` |
| `update`, whois's Update roles and Let in anyway, Update everyone | staff | `core.isStaff` (`staff: true`), or the click's Discord permissions (Admin, Manage Server, Manage Messages, Kick, Ban, Timeout); `core.mayActOn` on a member |
| `rank`, whois's Change rank, the rank card | staff, and members with a Can change ranks role | `canRank` (5.6), when drawing and on every press |
| In-game page's Show this server's key and Make a new key | Manage Server | the caller id, and `ctx.discord.memberPermissions` on every press |
| Report cards' buttons | staff | `core.isStaff` |

customIds on private cards are checked against the presser anyway: "This isn't yours." Staff refusals: "Only staff
can do that."

### 5.2 The panel (without verification)

Posted by setup. A layout, a container in the brand colour, the server's icon as thumbnail:

```
## Verify with Roblox
Link your Roblox account to get your roles here. You do it once, and it works in every server with camel bots.
-# camel's page asks you to sign in with Discord, then with Roblox. Nobody here sees your passwords.
[✅ Verify with Roblox]
```

The button is `roblox:me`, the same customId as `/roblox verify` and every Update button. With tickets in the bot,
camel-builder may add tickets' own **I need help** (`tickets:open:roblox-help`), as verification does.

### 5.3 Verify with Roblox, Update, `/roblox verify`

One press: a 5-second cooldown (`core.cooldown`, "One moment. Press again in a few seconds."), then
`ctx.roblox.linked(event.user)` (free for the event's person) and, when linked, a check of that member (8.1).

**Not linked:**

```
### Link your Roblox account
1. Press **Link Roblox**. camel's page opens in your browser.
2. Sign in with Discord there, then press **Link with Roblox** and sign in to Roblox.
3. Come back here and press **Done**.
-# You do this once for every server with camel bots. If Roblox's sign-in doesn't work for you, the page also lets you use a few words in your Roblox profile.
[Link Roblox ↗]  [Done]
```

The last line covers both a member Roblox turns away and the time before Roblox reviews camel's sign-in, when it may
let only a few accounts use it: camel's page then offers the words, and nothing here changes. **Done** with no link
yet: "I can't see a linked account yet. Finish on camel's page, then press Done again."

**Linked, and it passes:**

```
### You're verified 🎉                                                  [headshot]
**Builder Man** (@builderman). Sergeant in **Ace Military**.
You got @Verified and @Sergeant.
-# Wrong account? Change it on camel's page, then press Update.
[🔄 Update]  [Change account ↗]
```

With nicknames on, the third line goes on "Your nickname is now **Sergeant | builderman**." Later presses: "### Your
roles are up to date" and either "Nothing needed changing." or what changed ("You got @Staff Sergeant. @Sergeant was
taken."). Not in the group, with rank binds: "You're not in **Ace Military** on Roblox, so you have no rank roles.
Join it to get them." with **Open the group ↗** (`https://www.roblox.com/communities/{id}`). Nickname not changed:
"I couldn't change your nickname. Your highest role is above mine." (the owner: "I can't change the server owner's
nickname.").

**Linked, and a requirement stops it** (a new link gets none of this module's roles; someone who changed to an
account that fails loses them; roles from other modules are never touched):
- Young: "Your Roblox account is 12 days old. This server asks for accounts at least 30 days old. You can verify from
  November 10."
- Group (with Must be in our group): "You need to be in **Ace Military** on Roblox first. Join it, then press Update."
  with **Open the group ↗**.
- Banned on Roblox: "That Roblox account is banned on Roblox, so it can't be used here."
- Shared (One Roblox account per member): "This Roblox account is already linked to another member here. If that's
  wrong, ask a staff member."

Each ends "-# If you think this is a mistake, ask a staff member." and is logged (5.9).

**Before setup:** "### Your Roblox account" "**Builder Man** (@builderman)." "Staff haven't set up roles here yet."

**With verification in the bot and not verified yet:** "Press **Verify** on the server's verify panel to get in.
Your Roblox account is linked already, so it's quick."

**Roblox busy** (`ctx.roblox` threw "try again in N s"): "Roblox is busy right now. Try again in a minute." Nothing
is recorded as a failure.

### 5.4 `/roblox whois [member] [username]` (anyone, private)

One of the two; neither: yourself. A 5-second cooldown. Reads: the member's row (or `linked` for the presser),
`user(id)` for the date and ban, `groups(id)`, `avatar(id)`.

```
### Builder Man (@builderman)                                          [headshot]
On Roblox since March 2006 (20 years).
**Ace Military** · Sergeant (50)
Also in Ace Military Police (Officer) and 3 more groups.
Linked to @Cy here, 3 days ago, with Roblox's sign-in.
-# Promoted to Sergeant by @Ada, 2 days ago.
[Profile ↗]
```

Variants: "Not in Ace Military." / "Banned on Roblox." / "Nobody here has linked this account." / "Linked to @Cy
here, 3 days ago, with words in their Roblox profile." / "⚠️ Also linked to @Bo here." (shared) / "Let in past
the age limit by @Ada." For a member who hasn't linked: "{member} hasn't linked a Roblox account." An unknown
username: "There's no Roblox account called “{name}”."

The small line is the last rank change the bot made or saw. Staff also see **Update roles** (a check now), **Let in
anyway** (on a held member: sets `allowed_by` for that link, then checks), and **Change rank** (opens 5.6's card,
with a key). They act on the member asked about, not on whichever account holder was seen first: `/roblox whois @Cy`
updates, lets in and ranks Cy, even when @Bo's row about the same account is older. A member's Discord is shown only for
members of this server (the module's own rows), never for the rest of camel; `discordOf` skips holders a requirement
holds.

### 5.5 `/roblox update [member]` (staff, private)

"Staff: update someone's Roblox roles" (a staff-role command, refused in code: "Only staff can update other people.").

- With a member: a check now. "Updated {mention}. They got @Sergeant. @Corporal was taken." (with nicknames:
  "Their nickname is now Sergeant | builderman.") / "Nothing needed changing for {mention}." / "{mention} hasn't
  linked a Roblox account."
- Without: the confirm card.

```
### Update everyone?
I'll check the 412 members who linked Roblox here, about 60 a minute, so it takes about 7 minutes.
I'll also look at the other 1,788 members for anyone who linked for another camel bot. That takes about 30 minutes more.
Roles that don't fit get fixed. The log channel gets a summary at the end.
[Update everyone]  [Cancel]
```

(The second line only with the intent.) While one runs: "Update everyone is already running. 120 of 412 done."
Raid mode on: "Raid mode is on, so this waits until it ends." End, in the log channel (or a /settings line without
one): "✅ Update everyone finished. 412 checked, 37 changed, 3 left the group, 5 unlinked."

### 5.6 Rank changes (`/roblox rank`, the rank card, the rank log)

`/roblox rank [member] [username] [reason]`: "Staff: change someone's rank in the Roblox group". `reason` is "Shown
in the rank log". Shown to everyone (a staff-role command), checked in code. The card is private and lives 15
minutes (`roblox_cards`, its id in the customIds, so the reason needs no form):

```
### builderman · Sergeant (50)                                         [headshot]
In **Ace Military**. Linked to @Cy here.
[⬆️ Promote to Staff Sergeant]  [⬇️ Demote to Corporal]
[select: Set another rank… ]
-# You can give ranks below Lieutenant (200). Changes go to #rank-log.
```

Promote and demote move one rank (the next role by rank in `group(id).roles`, skipping 0 and 255). The select lists
the ranks the presser may give, 25 at most, nearest to the member's rank first. Every press runs `canRank` again and
acts at once; the card then shows the new rank, so promoting twice is two presses. Result: "✅ builderman is now
**Staff Sergeant**. Their Discord roles are updated." (the member is checked at once when they're in the server). A
card pressed after 15 minutes: "This card expired. Run /roblox rank again."

**`canRank(actor, target, to)`** in `authority.ts`. The first rule that fails answers:
1. Staff (`core.isStaff`) or a Can change ranks role, else "Only staff can change ranks."
2. The key: `RANKING` false: "Ranking from Discord is off in this bot." No secret by the server's Key name
   (`ctx.secrets[name]` undefined): "Ranking from Discord isn't set up yet. The bot's owner adds a key on the bot's
   page. Setup's Ranking page says how."
3. Not yourself (the same Discord member, or the same Roblox account): "You can't change your own rank."
4. The actor's own Roblox rank in the group, read at each press (cached a minute at most), must be above the
   member's rank now and above the new one. The Discord server's owner gets no pass: group ranks are the group's.
   "You can only change ranks below your own (Lieutenant, 200)." Not linked: "Link your Roblox account first with /roblox verify, so I can check your rank."
   Not in the group: "You're not in Ace Military, so you can't change ranks in it."
5. Never to or from the owner's rank (255), never to rank 0: "Nobody can be given the owner's rank from Discord." /
   "To remove someone from the group, do it on Roblox."
6. The member must be in the group: "builderman isn't in Ace Military. They join the group first, then you can rank
   them."

`setRank(group, robloxId, roleId, { reason: "{actor}: {reason}", secret: <Key name>, guild })` (it reads the
member's rank fresh before changing it). What Roblox or camel says, in plain words:
- 401: "Roblox didn't accept the key. The bot's owner makes a new one and saves it on the bot's page." and the
  problem `roblox-key` on /settings.
- 403, or Roblox's "request was invalid": "Roblox refused this change. The key's account can only give ranks below
  its own, and it needs permission to change ranks in Ace Military."
- The breaker (camel's "stopped this bot's … Roblox rank changes"): "Rank changes are paused for 30 minutes because
  this bot changed many ranks, or removed many members, in a short time. The bot's owner can raise the limit under
  Safety limits on the bot's page."
- Busy: "Roblox is busy right now. Try again in a minute."

**After a change.** The bot trusts what `setRank` returned (`to`), not a new read: Roblox's public pages can lag
behind a change, so for `READBACK_HOLD` (10 minutes) a check that still reads the old rank keeps the new one and logs
nothing. After that, Roblox's own answer wins again.

**The rank log** (Rank log channel, `core.post` purpose `ranks`, one embed a line so mentions don't ping):
- "📈 **Promoted** builderman (@Cy) from **Corporal** to **Sergeant** in Ace Military. By @Ada. “Passed NCO training”"
- "📉 **Demoted** builderman (@Cy) from **Sergeant** to **Corporal** in Ace Military. By @Ada."
- "🔄 @Cy is now **Sergeant** in Ace Military (was Corporal). Changed on Roblox." (a rank seen at a check, with Show
  rank changes made on Roblox on)
- "📝 @Cy was accepted (application #12), so they're now **Private** in Ace Military." (8.5)
- "📝 @Cy was accepted (application #12). They'll be made **Private** in Ace Military once they link and join the
  group."
- "↩️ Application #12 was reopened. @Cy stays **Private** in Ace Military until staff change it, and their roles
  follow the group."
- "⚠️ Application #12 gave @Private, which follows ranks in Ace Military. Rank from accepted applications is off, so
  @Private goes at their next check."
- "⌛ @Cy's rank from application #12 was dropped. They didn't join Ace Military within 30 days."

Every change made by the bot is also a `roblox_ranks` row (whois's "Last rank change") and `roblox:rank-changed` on
the bus.

**The Ranking page of setup**:

```
### Ranking from Discord
Staff change ranks in Ace Military with /roblox rank. The bot uses a Roblox Open Cloud key, never a password.
⬜ No key yet.   (✅ A key is saved as ROBLOX_API_KEY. It's checked on the first rank change.)
For the bot's owner:
1. Sign in to create.roblox.com as the account that should do the ranking. It can only give ranks below its own, so the group's owner is simplest.
2. Open Open Cloud, then API Keys, and make a key. Add the Groups API with read and write. Under allowed IP addresses, add 0.0.0.0/0.
3. On the bot's page at bots.camelai.com, add the key as a secret named ROBLOX_API_KEY.
The staff roles and members with Can change ranks may change ranks. Change who in /settings.
[channel select: Post rank changes in…]
[Rank from accepted applications: Off]
```

The toggle's help: "When an accepted application gives a role that stands for one rank, the bot sets that rank in
the group too." (shown only with applications in the bot). The IP line is there because camel's addresses change.

### 5.7 The game status post

Set from setup's Game page: **Pick the game** opens `roblox-game` ("Game link or id": a roblox.com/games link, a place
id or a universe id; read with `game(id, { place: true })`, then by universe), then a channel select "Post it in…".
`/roblox game` (anyone, private) shows the same card. ER:LC's own place (`ERLC_PLACE`) is refused: "That's ER:LC
itself, which thousands play at once. Your private server's players show with the bot's ER:LC part. Ask the bot's
owner to add it."

```
## 🎮 Ace Military Base
🟢 **1,234** playing now
👀 **12,345,678** visits · ⭐ **45,678** favourites
📈 Today's peak **2,100** at 6:00 PM
-# Updated <t:…:R>. The game was last updated <t:…:R>.
[▶️ Play]
```

**Play** is a link button to `https://www.roblox.com/games/{rootPlaceId}`. The post is edited every 5 minutes (a core
timer, `game`), only when a number changed. Today's peak is in the server's time zone (`timezone: true`), reset at
local midnight. The post deleted or refused: core's problem, and setup's Game page shows **Post it again**.

### 5.8 In-game events (`GAME_EVENTS`, off)

The first thing cut if the module goes over its 90 KB. The server's own game sends things to the bot through the
bot's inbound webhook: reports from players, game pass purchases, and which listed passes a joining player owns. It
is for a game the server's people make; ER:LC servers use the `erlc` feed instead (section 12). The webhook is the
manifest's `roblox` hook (one for the bot; its address is on the bot's page, Settings, Webhooks). camel's budget for
it: 30 requests a minute for the hook, 60 a minute and 2,000 a day for the bot, 20 waiting, and 120 a minute from one
address. So the game batches: one request a minute at most from each game server, only when there's something to
send, and reports at once but at most one each 10 seconds. camel answers 202 once a request is queued, before the bot
reads it, so the game never learns whether its key was right; the In-game page says so instead.

**How it's authenticated.**
1. *The secret address.* The hook's URL is a password. It lives in the game's Secrets Store on Roblox's Creator
   Dashboard (`camel_url`, domain `bots.camelai.com`), never in the place file, a log or Discord.
2. *This server's key*, sent as the `x-camel-key` header. It is
   `hmac("sha256", ctx.secrets.ROBLOX_GAME_SECRET, "game-key:{guild}:{n}")`, cut to 40 hex characters, where `n` is
   the server's key number. The bot's owner adds ROBLOX_GAME_SECRET once (any long random text; it never goes in the
   game); each server's key is made from it, shown only to that server's Manage Server staff, kept in the game's
   Secrets Store as `camel_key`, and replaced with **Make a new key** (n + 1; the old one stops at once). The bot
   recomputes it and compares with `ctx.crypto.timingSafeEqual`. So one bot in several servers keeps each server's
   events apart, which per-bot secrets alone can't (section 11).
3. *Each batch's id* (`HttpService:GenerateGUID`), kept 7 days, so a retried request isn't counted twice.
4. *A body signature* is later. Roblox's Secrets Store can't sign (a secret's value can't be read in Luau), so signing
   would put the key in the script itself, which is weaker than the two secrets above.

**The In-game page of setup:**

```
### In-game events
Your game can send reports and purchases here. It takes about 10 minutes, in Roblox Studio and on the Creator Dashboard.
1. The bot's owner adds a secret named ROBLOX_GAME_SECRET on the bot's page. Any long random text works. It never goes in your game.
2. The bot's owner copies the bot's “roblox” webhook address from the bot's page (Settings, Webhooks).
3. On the Creator Dashboard, open your experience, then Secrets. Add camel_url with that address (domain bots.camelai.com), and camel_key with this server's key.
4. In Studio, turn on Allow HTTP Requests (Game Settings, Security). Put the script in ServerScriptService.
⬜ Nothing heard from your game yet.
[Show this server's key] [Make a new key] [Get the script]
[channel select: Reports go to…]  [channel select: Purchases go to…]
```

The status line, once heard: "✅ Heard 2 minutes ago from 3 game servers. 340 sends today of the bot's 2,000." With
requests for this server that had the wrong key in the last hour: "⚠️ 3 sends in the last hour had the wrong key.
Copy this server's key into camel_key again." **Show this server's key** (private, Manage Server): "This server's key
is `{key}`. Keep it secret. Put it in your game's Secrets as camel_key." Without ROBLOX_GAME_SECRET: "The bot's owner
hasn't added ROBLOX_GAME_SECRET on the bot's page yet." **Get the script** answers privately with
`CamelEvents.server.lua` attached (a `BotFile` from text), its two constants filled in:

```lua
-- camel bots: sends reports and purchases to your Discord server. A Script in ServerScriptService.
local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")
local Marketplace = game:GetService("MarketplaceService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")

local SERVER = "{guild}"      -- your Discord server
local PASSES = { {passes} }   -- game passes that give Discord roles
local EVERY = 60              -- seconds between sends from one game server

local url, key = HttpService:GetSecret("camel_url"), HttpService:GetSecret("camel_key")
local queue, interval, lastNow, reported = {}, EVERY, 0, {}

local function add(event)
	event.at = os.time()
	if #queue < 50 then table.insert(queue, event) end
end

local function send()
	if #queue == 0 then return end
	local batch = queue
	queue = {}
	local ok, result = pcall(function()
		return HttpService:RequestAsync({
			Url = url, Method = "POST",
			Headers = { ["Content-Type"] = "application/json", ["x-camel-key"] = key },
			Body = HttpService:JSONEncode({ v = 1, server = SERVER, id = HttpService:GenerateGUID(false),
				place = game.PlaceId, job = game.JobId, players = #Players:GetPlayers(), events = batch }),
		})
	end)
	if ok and result.StatusCode == 202 then interval = EVERY return end
	interval = math.min(interval * 2, 600) -- busy: wait longer, keep reports and purchases
	for _, event in ipairs(batch) do if event.type ~= "owns" then add(event) end end
end

-- Your report button calls: ReplicatedStorage.CamelReport:FireServer(targetUserId, reason)
local report = Instance.new("RemoteEvent")
report.Name = "CamelReport"
report.Parent = ReplicatedStorage
report.OnServerEvent:Connect(function(player, target, reason)
	if typeof(target) ~= "number" or typeof(reason) ~= "string" then return end
	if os.time() - (reported[player.UserId] or 0) < 60 then return end
	reported[player.UserId] = os.time()
	add({ type = "report", by = player.UserId, target = target, reason = string.sub(reason, 1, 300) })
	if os.time() - lastNow >= 10 then lastNow = os.time() task.spawn(send) end
end)

Marketplace.PromptGamePassPurchaseFinished:Connect(function(player, pass, bought)
	if bought then add({ type = "purchase", user = player.UserId, pass = pass }) end
end)

Players.PlayerAdded:Connect(function(player)
	local owned = {}
	for _, pass in ipairs(PASSES) do
		local ok, has = pcall(Marketplace.UserOwnsGamePassAsync, Marketplace, player.UserId, pass)
		if ok and has then table.insert(owned, pass) end
	end
	if #owned > 0 then add({ type = "owns", user = player.UserId, passes = owned }) end
end)
Players.PlayerRemoving:Connect(function(player) reported[player.UserId] = nil end)

task.spawn(function() while true do task.wait(interval) send() end end)
game:BindToClose(send)
```

`{passes}` is the server's pass binds' ids. The README says what a report button looks like (a TextButton whose
LocalScript fires `CamelReport`), and that busy games with many servers should raise `EVERY` (2,000 a day is about
one send a minute from one game server, all day) or leave `PASSES` empty.

**What the bot does with a request** (its `webhook` handler, for the hook named `roblox`): the body at most 64 KB and
JSON, `v` 1, `server` one of the bot's servers with in-game set up, the key matches (else the server's wrong-key
count goes up, and nothing else happens), the id is new, at most 50 events. Unknown types are skipped (later versions
of the script). The event has no server of its own, so every Discord call passes `guild`. Then:
- **report** → a card in Reports go to (`core.post` purpose `reports`), 10 cards a request at most and
  `REPORTS_PER_HOUR` (20) an hour per server; the rest fold into "and 12 more reports in the last hour" on the latest
  card. `users([by, target])` names them, `avatar` the target, `discordOf` their members:

  ```
  ### 🚩 In-game report                                                [target's headshot]
  **Noob123** was reported by **builderman** (@Cy).
  “He's flying around the map”
  In a server of 14 players, <t:…:R>.
  [Join their server ↗]  [I'm on it]  [Whois Noob123]
  ```

  **Join their server** links `https://www.roblox.com/games/start?placeId={place}&gameInstanceId={job}`. **I'm on it**
  (staff): "👀 @Ada is on it." and the button becomes **Done** ("✅ @Ada handled it."). A target linked here shows
  their mention too. Reasons are the players' words: kept 30 days.
- **purchase** → "🛒 **builderman** (@Cy) bought **VIP**." in Purchases go to (when set; the pass's name from
  `PASS_NAMES`, filled when the pass bind was added, else "game pass 1234567"), and an ownership row. A buyer linked
  here is queued for a check (lane `other`), so a pass bind gives the role within a minute.
- **owns** → ownership rows (refreshed). Linked members among them are checked when their row is due.

Ownership is kept by Roblox id, so a purchase made before someone links gives the role the moment they do.

### 5.9 The log (Log channel)

One small embed a line (`core.post` purpose `log`), so mentions don't ping:
- "🔗 @Cy linked Roblox **builderman** with Roblox's sign-in." (or "with words in their Roblox profile")
- "🔁 @Cy changed their Roblox account from **builderman** to **builderwoman**."
- "✂️ @Cy unlinked Roblox **builderman**. Their Roblox roles were taken."
- "🚪 @Cy left Ace Military on Roblox. Their rank roles were taken."
- "⏳ @Cy's Roblox account is 3 days old. This server asks for 30 days, so they didn't get roles."
- "⚠️ @Bo linked **builderman**, which is already linked to @Cy. They didn't get Roblox roles."
- "✅ @Ada let @Bo in anyway."
- "✅ Update everyone finished. 412 checked, 37 changed, 3 left the group, 5 unlinked."

### 5.10 Unlinking, changing account, leaving the group, leaving the server

camel's page sends no event when someone unlinks or relinks (section 11), so the module notices at that member's next
check (talking, a press, a join, the hourly trickle, Update).

- **Unlinked.** "When someone unlinks" (default **Take their Roblox roles**): every role this module manages is
  taken, the nickname reset when it's still the one the bot set, the row's Roblox fields cleared, and the log line.
  **Leave them until staff update** keeps everything and logs "… unlinked. Their roles stay until staff update them."
  With verification in the bot, its Verified role stays: they proved they're a person.
- **Never linked.** Nothing is taken or renamed, ever: roles staff gave by hand, or another bot gave, stay.
- **Changed account.** Treated as a new link: requirements and the one-account check run again, the roles follow the
  new account, and the log shows both names (a common alt sign, so staff see it).
- **Left the group.** At the next check, their rank and "any rank" roles go and "not in the group" roles come;
  `{rank}` drops out of the nickname. Requirements are checked when someone links, not after
  (`REQUIREMENTS_ONGOING` false): leaving the group later doesn't take the Role for linked members. With it true,
  Must be in our group is kept.
- **Left the server.** With joins, the row is marked at once; otherwise at the next check (`core.member` null). The
  row is kept 30 days, so someone who comes back in that time is put back without a lookup, then deleted. Coming back
  later is one tap anyway: camel's link is global.

## 6. Settings

The Roblox page of /settings, in this order. Defaults are what most servers keep. Binds aren't settings: they're
rows, edited on setup's Roles page, and `panelText` shows "Ace Military · 9 rank roles · 412 members linked here".

| Setting | Kind | Default | Why |
|---|---|---|---|
| Your Roblox group | number | 0 (none) | Set by setup. Rank roles, `{rank}`, requirements and ranking read it. |
| Role for linked members | role | made by setup ("Verified") | The simple gate when this module is alone. Hidden with verification (its Verified role opens the server). |
| Roblox account at least | duration | 0s (presets: 30d) | Throwaway accounts are days old. 0s: no limit. |
| Must be in our group | toggle | off | Recruits often join Discord first. |
| One Roblox account per member | toggle | on | The strongest alt sign a bot inside Discord has. |
| Nickname | text (32) | `{roblox}` (presets above) | Placeholders below. Empty: no nicknames. Hidden without `NICKNAMES`. |
| Leave these nicknames alone | roles | none | Staff who keep their own names. Hidden without `NICKNAMES`. |
| Check ranks every | duration (1h-7d) | 12h | How stale a member's roles may get before a message or the trickle checks them. |
| Take roles that no longer fit | toggle | on | Off: binds only add (a server moving from another bot, or staff who give rank roles by hand). |
| Show rank changes made on Roblox | toggle | on | A rank line in the rank log when a check sees a new rank. |
| When someone unlinks | choice | Take their Roblox roles | Also "Leave them until staff update". |
| Log channel | channel | none | Links, unlinks, held members, Update everyone. |
| Can change ranks | roles | none | Beyond the staff roles: trainers, HR. They still rank only below their own Roblox rank. |
| Rank log channel | channel | none | Every rank change. |
| Rank from accepted applications | toggle | off | Accepting an application sets the group rank its role stands for (8.5). Changes Roblox, outside Discord, so it starts off. Hidden without applications. |
| Key name | text (64) | `ROBLOX_API_KEY` | The bot secret holding this server's ranking key, for a bot in two servers with two groups (section 11). |
| Game | text (120) | empty | A game link or id. Set in setup. |
| Game status channel | channel | none | Where the status post lives. |
| Reports go to | channel | none | Only with `GAME_EVENTS`. |
| Purchases go to | channel | none | Only with `GAME_EVENTS`. Empty: ownership is kept but nothing is posted. |

Plus `ready` (a toggle that `hidden()` always leaves out), which setup turns on: the message handler's free "is this
server set up" check.

**Nickname placeholders.** `{roblox}` (username), `{display}` (display name), `{rank}` (rank name in the main group),
`{callsign}` (the roster's, when rp-community's roster is in the bot), `{discord}` (their Discord display name). An
empty placeholder drops out with the separator next to it (" | ", " - ", " · ", brackets), so "{rank} | {roblox}"
is "builderman" outside the group. Over 32 characters: `{rank}` becomes its short form (a bracketed tag in the rank's
name, "[SGT] Sergeant" → "SGT", else its initials), then `{display}` is cut, never `{roblox}`, then the end is cut.
Help text: "{roblox} is the Roblox username, {display} the display name, {rank} their rank in your group."

**In code (config.ts)**: section 4's list, plus the matching rules, the 5-second cooldowns, and every text members
and staff see.

## 7. Data

All keys start with `guild_id`; Discord ids are TEXT; Roblox ids are INTEGER (they fit 53 bits).

| Table | Key | Columns | Kept |
|---|---|---|---|
| `roblox_servers` | guild_id | setup_at, setup_by, preset, panel_channel, panel_message, game_universe, game_place, game_channel, game_message, game_peak, game_peak_at, game_peak_day, everyone (JSON: Update everyone's progress); with `GAME_EVENTS`: key_n, heard_at, heard_jobs (JSON, the last 30 minutes), sends_day, sends, bad_key_at, bad_keys | While the bot is in the server |
| `roblox_people` | guild_id, user_id | status (`linked`, `none`, `left`), roblox_id, roblox_name, display_name, via, account_at, ranks (JSON: rank and name in each bound group), main_rank, ranked_group, ranked_to, ranked_at (the read-back hold), checked_at, named_at, linked_at (first seen here), account_linked_at (when they linked this account), flag (`young`, `group`, `banned`, `shared`, or null), allowed_by, nick (the last nickname the bot set), nick_blocked, left_at | Linked rows while linked; Roblox fields cleared at unlink; `none` rows 30 days after their last check; `left` rows 30 days |
| `roblox_binds` | guild_id, id | kind (`rank`, `group`, `guest`, `linked`, `pass`), group_id, min_rank, max_rank, pass_id, role_id, made (0/1), by, at | Until removed |
| `roblox_ranks` | guild_id, n | roblox_id, user_id, group_id, from_rank, from_name, to_rank, to_name, by (a staff id, `applications:12`, a module id, or "" seen on Roblox), reason, at | 1 year |
| `roblox_pending` | guild_id, user_id | group_id, rank, role_id, application, by, at | Until applied, the application is reopened, or `PENDING_DAYS` (30) |
| `roblox_cards` | guild_id, id | actor, target_roblox, target_user, reason, made_at | 15 minutes |
| `roblox_counters` | guild_id, name | n | While the server has the bot |
| `roblox_owned` (`GAME_EVENTS`) | guild_id, roblox_id, pass_id | how (`bought`, `owns`), at, seen_at | 1 year after last seen |
| `roblox_reports` (`GAME_EVENTS`) | guild_id, n | by_id, target_id, reason, place, job, players, status (`open`, `claimed`, `done`), claimed_by, card_channel, card_message, at | 30 days (players' words) |
| `roblox_batches` (`GAME_EVENTS`) | guild_id, id | at | 7 days |

Indexes: `roblox_people (guild_id, roblox_id)` (one account per member, `discordOf`), `roblox_people (guild_id,
status, checked_at)` (the trickle), `roblox_owned (guild_id, roblox_id)`.

- Numbers (`roblox_ranks.n`, report numbers) come from `roblox_counters`, never `max(n) + 1`.
- What the module keeps about a person is what Roblox shows publicly (id, names, ranks, the account's date), tied to
  their Discord id only while linked. Camel's own link (`roblox_links`) is camel's; this table is the server's mirror
  of it.
- The hourly `sweep` deletes by the "Kept" column on its daily run.

## 8. Using the platform well

### 8.1 The check (`sync.ts`, `checkMember(guild, user, why)`)

Every way of being up to date runs this one function, safe to run twice:

1. `core.member(guild, user)`. Null: mark `left`, stop.
2. `ctx.roblox.linked(user)`. Null: the unlink steps (5.10) if they were linked, status `none`, stop. A member who was
   never linked is left exactly as they are.
3. A new or changed account: `user(id)` (date, ban), the one-account check (`roblox_people` by Roblox id, members not
   `left`), then `flag`; the log line; `roblox:linked`.
4. `groups(id)`: their rank in each bound group (one read covers every group).
5. A pending rank (8.5), with Rank from accepted applications on and the key: `setRank`, then use its `to` as their
   rank; the pending row goes; the "📝" line. A held member's waits: staff let them in first.
6. **The read-back hold.** Within `READBACK_HOLD` of a rank the bot set (`ranked_at`), a read showing another rank in
   that group counts as `ranked_to`.
7. **The gate.** With verification in the bot, only members holding its Verified role get Roblox roles or a nickname
   (so a rank role can't open the server early; `verification:verified` brings them here again). Alone, a `flag`
   without `allowed_by` gives none.
8. **Wanted roles**: the Role for linked members, each bind that fits (a rank in its range, any rank, not in the group,
   linked, a pass they own), and the role of a pending rank (so an accepted application's role stays while they join
   the group). **Managed roles**: every bind's role and the Role for linked members.
9. Add wanted roles they lack; take managed roles they hold that aren't wanted (with Take roles that no longer fit).
   A held member gets nothing, and one who passed at their last check on the same account and is held or gated now
   loses every managed role (losing verification's Verified role takes their rank roles, whatever Take roles says).
   Each a role action; a refusal is the `roblox-roles` problem and the rest go on; Discord's "slow down" re-queues the
   member a minute later.
10. The nickname (6), only with `NICKNAMES`, a template, no Leave these nicknames alone role, no `nick_blocked`, and a
    new name different from `member.name`. A refusal sets `nick_blocked` (cleared when their roles change) so it isn't
    tried at every check.
11. A main rank different from the row's, not set by the bot: the rank log line (with Show rank changes made on Roblox)
    and `roblox:rank-changed` with `by: ""`.
12. The row: ranks, `checked_at`, `nick`. It returns what changed, which the member, staff and logs read.

No step calls `setRank` except step 5, and no step reads a Discord role to decide a rank: that is what stops loops.

It costs, for someone already linked and right: 1 `linked` (free for the event's person, else one Discord call, since
camel checks they're a member), 1 `groups` (cached a minute on camel's node), and core's 1 `fetchMember`. Names are
refreshed with `users(ids)` (100 a call) in the sweep after `NAME_REFRESH` (7 days), not in each check, since
`user(id)` is Roblox's scarcest read.

### 8.2 When checks happen, and the cheap path

- **Messages** (`SYNC_ON_CHAT`, a passive handler: it reads every message to notice members who are due; it never
  answers, so it checks no `forOtherBot`). A bot's message, or a server not set up (`ready`, read with core's
  settings query), returns at once with no query of its own. Otherwise one query: the author's `checked_at` and
  status. Due (linked and older than Check ranks every; or no row; or `none` older than `UNLINKED_RECHECK`, 1 day):
  one upsert claiming it (`checked_at` now) and one `core.queue.add(guild, "check", [{ user }], "other")`. So a
  message costs one query, and at most a few a day per member cost three. No Roblox or Discord call in a message
  event. With `SYNC_ON_CHAT` false there's no message handler, and a bot made of this module alone sets
  `messageEvents: "addressed"`.
- **Joins** (`member` handler, with the intent): the joiner is the event's person, so `linked` is free; checked at once,
  inline, so someone linked for another camel bot has roles before they've read the rules. Bots are skipped.
- **Presses and commands**: their own check, inline, when due or asked (Update, Done, verify).
- **`verification:verified`**: a check at once.
- **The trickle** (`sweep`, hourly): the oldest due linked rows, `SWEEP_PER_HOUR` (100) per server, queued in lane
  `other`; names past `NAME_REFRESH` in `users()` batches. It stops early for this hour when Roblox says busy.
- **Raid mode** (`core.raid.get`): the trickle and Update everyone wait until it ends, so moderation's actions get the
  shared role budget first.

### 8.3 Timers, queue, posting

- **Timers** (core's): `game` (each server with a game, every `GAME_EVERY`, set again by itself; `settingsChanged`
  re-arms it), `everyone` (Update everyone's next page of `listMembers`, 1,000 a call, while `core.timeLeft()`
  allows).
- **Queue**: kind `check` in lane `other` (60 a minute; role changes past camel's 30 a minute wait without counting).
  Update everyone queues one job per member; a job that finds Roblox busy re-queues itself a minute later.
- **`core.post`** purposes: `log`, `ranks`, `game`, and with `GAME_EVENTS` `reports`, `purchases`.
  `ctx.discord.send` only for setup's panel in the event's channel; `ctx.reply` and `ctx.discord.edit` for private
  cards.
- **Problems** on /settings: `roblox-roles` ("I couldn't give @Sergeant. In Server Settings > Roles, drag the bot's
  role above your rank roles."), `roblox-nick` ("I can't change nicknames. The bot needs Manage Nicknames."),
  `roblox-group` ("Roblox has no group 1234567 any more. Pick the group again in /roblox setup."), `roblox-key`
  (5.6), `roblox-bind` ("@Sergeant was deleted. Remove it on setup's Roles page.").
- **Layouts**: every card is under 25 components; the Roles page lists 40 ranks in about 2,500 characters, and pages
  past that.
- **Forms**: `roblox-group`, `roblox-bind`, `roblox-game`, and with `GAME_EVENTS` `roblox-pass`. Four of the bot's 25.
- **customIds** (under 60 characters): `roblox:me`, `roblox:setup:<step>:<caller>`,
  `roblox:bind:role:<caller>`, `roblox:bind:kind:<role>:<caller>`, `roblox:bind:del:<page>:<caller>`,
  `roblox:who:<a>:<user>` (`a`: u update, l let in, r rank), `roblox:rk:<card>:<a>` (u up, d down, s set),
  `roblox:all:<caller>`, `roblox:rep:<n>:<a>` (c claim, d done), `roblox:key:<a>:<caller>`.
- **Commands**: `verify`, `whois`, `game`, `update`, `rank`, `setup`, about 550 characters with their options. A bot
  of this module alone has them without the group (decision 6): `/verify`, `/whois`, `/rank`.

### 8.4 `ctx.decide`, AI, and the budget

Only setup's name matching: one `items` call with up to 40 ranks. At $0.042 per million input tokens and about 100 to
150 tokens an item (the rank and the role names), that is about $0.0002 a setup (an estimate). Nothing else uses AI,
so when the AI budget runs out only the suggestions stop (exact matches still work), and the module keeps working.

### 8.5 The bus and the registry

- **Emits** `roblox:linked` `{ guild, user: { id, name, avatar }, account: { id, name, displayName }, first }` when a
  member's link is new here or changed (nobody listens in v1; the bot's `custom` may reward it), and
  `roblox:rank-changed` `{ guild, user, account, group, from: { rank, name }, to: { rank, name }, by, reason }` after
  every rank the bot set or saw (nobody in v1).
- **Answers** `roblox:set-rank` `{ guild, user, rank, by, reason, from }` → `{ ok: true, from, to }` or
  `{ ok: false, text }`: the bot's `custom` asks for a group rank ("promote after 20 hours on duty"). It needs
  `RANKING` and a key; rules 5 and 6 of `canRank` apply and the emitter answers for who may ask (`by` is shown in
  the log). It reads camel's `linked` before writing (never a row that can be a check behind), refuses a member held
  by a requirement, and sets no rank above `MODULE_RANK_CAP` (100): officer ranks are staff's on the rank card. And
  `roblox:sync` `{ guild, user }` → `{ text }`: a check now.
- **Listens**:
  - `verification:verified`: a check now (any `via`).
  - `applications:decided`, accepted: for each of `gaveRoles` that a `rank` bind ties to exactly one rank, with Rank
    from accepted applications on and a key, set that rank when it's higher than theirs (an application never lowers a
    rank). It ranks the account camel has now, not this server's row. Not linked, not in the group yet, or held by a
    requirement: a `roblox_pending` row, applied at their first check that can (once staff let a held member in). With
    the toggle off, a bound role among `gaveRoles` gets the "⚠️" line, once per application.
  - `applications:reopened`, was accepted: delete that application's pending row. A rank already set stays (the "↩️"
    line); staff change it with `/roblox rank`.
  - `roster:changed` (any kind): with `NICKNAMES` and `{callsign}` in the template, queue a check (the nickname).
- **Reads**: `core.module("verification")?.verifiedRole(guild)` (the gate, refused as a bind),
  `leveling.rewardRoles` (refused as binds), `roster.rankRoles` (refused as binds), `roster.callsignOf`
  (`{callsign}`); the last two are new (section 12).
- **`api`** (`core.module("roblox")`):
  - `account(guild, user, { live? })` → `{ id, name, displayName, via, inGroup, rank, rankName, checkedAt }` or null
    (not linked). From the row; `live: true` reads `linked` and `groups` now (cheap for the event's person).
  - `check(guild, user)` → `{ ok: true, account }` or `{ ok: false, why, text, staffText }`, `why` one of
    `unlinked`, `young`, `group`, `banned`, `shared`, `busy`. For verification's gate; it reads only (it keeps nothing),
    and changes nothing in Discord.
  - `discordOf(guild, robloxId)` → the member linked to that Roblox account here, or null: the first holder a
    requirement doesn't hold, so a shared account's held second member isn't it. For `erlc`.
  - `namesOf(guild, users)` → `{ [user]: Roblox username }` for those of `users` linked here, in one query. For
    roster's panel lines.
  - `boundRoles(guild)` → every role it keeps in sync (binds and the Role for linked members).
  - `group(guild)` → `{ id, name, url }` or null.
  - `ranksFromDiscord(guild)` → true when Rank from accepted applications is on and a key is saved.

### 8.6 Cost a day

No AI. Roblox reads are outside Discord and cached per node; the figures assume 40% of members link and a quarter of
those talk on a given day.

| Server | Checks | Roblox reads | Discord calls |
|---|---|---|---|
| 100 members (40 linked) | about 60 | about 70 (+ 288 game reads, cached) | about 100, plus up to 288 status edits when numbers move |
| 5,000 members (2,000 linked) | about 3,400 (1,000 from chat, 2,400 trickle) | about 3,500 | about 3,800 |
| 50,000 members (20,000 linked) | about 12,400 (10,000 chat, 2,400 trickle) | about 12,500 (9 a minute) | about 13,000, the bulk queued |

At 50,000 a member who never talks is checked about every 8 days; anyone active, every 12 hours. Update everyone at
50,000 takes several hours through the queue and is the one heavy thing; the confirm card says how long. Rank changes
are whatever staff do, at camel's 30 a minute; in-game events (when on) add at most the bot's 2,000 webhook sends.

**Speed.** A check is about 0.2 to 0.6 s (a Discord read, a Roblox read, maybe a role). A message is one query. A
burst of 300 joins with the intent is 300 inline checks, a few minutes of the bot's time; the rest of an all-in-one
bot waits meanwhile, as with verification's presses. A webhook request posts at most 10 report cards and queues the
rest of its work, so it stays well inside 30 s.

## 9. Changes people will ask for

1. **"Sync our group ranks to roles."** Setup's Roles page; it's the default. Ranges ("officers 200-254") are Add a
   role > One rank or a range.
2. **"Nickname them to their Roblox name / with their rank."** `NICKNAMES = true` in config.ts (say it asks servers
   for Kick, Ban and Timeout too, unless the bot already has moderation), then the Nickname setting ("{roblox}",
   "{rank} | {roblox}", "[{rank}] {display}"); the shortening is `nickname.ts`.
3. **"Promote and demote from Discord."** `/roblox rank` and the key steps on setup's Ranking page. A ranking cooldown
   or a daily cap per staff member is one check in `authority.ts`.
4. **"Only people in our group / accounts older than 60 days."** Must be in our group; Roblox account at least.
5. **"Give a role for owning our VIP game pass."** `GAME_EVENTS = true` and a pass bind; the README's game steps.
   Without a script in the game it can't (section 11).
6. **"Post our player count / visits."** Setup's Game page. A channel-name counter is later (it needs Manage
   Channels, and Discord allows two renames in 10 minutes).
7. **"Update everyone's roles every day."** Check ranks every (1 hour at the least); the trickle size is
   `SWEEP_PER_HOUR`.
8. **"Promote people automatically after N hours on duty / after training."** In `custom`: listen to `shifts:ended`
   or `events:started` and emit `roblox:set-rank`.
9. **"Don't touch roles we give by hand."** Take roles that no longer fit, off; or don't bind that role.
10. **"Reports from our game into Discord."** `GAME_EVENTS = true`, the In-game page, and a report button in the game
    that fires `CamelReport`.

Also likely: a different panel picture or words (`views.ts`, config.ts); blocking members of a rival group (a
`blockedGroups` check in `requirements.ts`); visit milestones on the status post (later, a `MILESTONES` list in
`game.ts`); another language (every text in config.ts).

## 10. Edge cases and abuse

**Permissions and roles.**
- The bot's role below a bound role: setup's test on the runner shows it; later, `roblox-roles` on /settings with the
  fix, and the member is told "I couldn't give you @Sergeant. Staff have been told."
- No Manage Nicknames (unticked on Discord's screen): `roblox-nick`; roles still work.
- Members above the bot, and the owner: never renamed (logged once); their roles still follow when the bot can.
- A bound role deleted in Discord: skipped, and `roblox-bind` until removed. A role made by setup isn't remade by
  itself: **Make roles for the missing** does it.
- A bound role that's also a level reward, a roster rank, a shop role or a join role: refused both ways (the bind
  picker here; their pickers read `boundRoles`).
- A server moving from another bot: members keep its roles and nicknames until they link here (never-linked members
  are never touched). Take roles that no longer fit, off, for the first weeks makes the move gentler still.

**Roblox.**
- Roblox busy or down (`ctx.roblox` throws "try again in N s"): members are told plainly; checks are put back an hour;
  the trickle stops for the hour; nothing is counted as a failure. ctx.roblox's cache keeps repeated reads off
  Roblox, and this module never loops over thousands of users at once.
- The group deleted, locked or renamed: `group()` null is `roblox-group`; a rename is picked up (group reads are
  cached 10 minutes).
- A rank renamed or renumbered in Roblox: binds are by rank number, so a renamed rank keeps its role; setup's Roles
  page shows the new name. Renumbered ranks need the binds changed (the Roles page shows "no rank 30 in Ace Military
  any more" when a bound rank is gone).
- Groups with more than 25 ranks: the rank card's select shows the 25 nearest; Promote and Demote reach the rest.
- Usernames changed on Roblox: names refresh weekly in the sweep, and at once when the member presses Update.
- An account banned on Roblox after linking: shown in whois; requirements aren't re-checked (`REQUIREMENTS_ONGOING`).
- Roblox's sign-in turned away, or limited to a few accounts before Roblox reviews camel's app: camel's page offers
  the profile words, and the link card's last line says so.

**People.**
- Alts: one Roblox account per member holds the second Discord account; a changed account is logged with both names.
  Staff decide (**Let in anyway**); the bot never bans.
- Two friends sharing one Roblox account: the second is held, staff let them in.
- A member who renames themselves: put back at their next check. Staff who want their own names: Leave these
  nicknames alone.
- A ranker promoting a friend past themselves: rule 4. A ranker whose own rank drops mid-card: every press re-checks
  (their groups are cached at most a minute).
- Someone pressing Update over and over: the 5-second cooldown, and `groups` is cached a minute.
- Children: Roblox accounts are often under 13. The module keeps only what Roblox shows publicly, no messages, and
  nothing after unlinking. Roblox's sign-in works for them; the profile words are only the fallback.

**Ranks.**
- Two staff ranking the same member at once: `setRank` reads their rank fresh first; the second sees the first's
  result on the card.
- Roblox's public read lagging behind a change, an application's rank waiting for someone to join the group, and a
  reopened application: 5.6 and 8.5.
- A leaked key: the bot's owner deletes it on create.roblox.com; the next change fails with 401 (`roblox-key`). The
  breaker stops a runaway.
- **The breaker is shared.** camel counts rank changes with bans, kicks and deletes in one breaker per bot (60 rank
  changes or 20 removals in 10 minutes). When it trips, rank changes and moderation's bans both stop for 30 minutes.
  The README warns: before a big promotion day, the bot's owner raises the rank limit under Safety limits.
- A key whose account isn't high enough: Roblox refuses ranks at or above its own; the refusal says so.

**In-game events.**
- A forged request: without the hook's address and this server's key it's dropped (the key compared in constant time)
  and counted on the In-game page. A replayed one: its batch id is known. A key that leaked: **Make a new key**.
- A game with many servers: camel's 429 slows the script down (it doubles its wait up to 10 minutes and drops `owns`
  entries first). The In-game page shows sends today against the bot's 2,000.
- Spam reports from players: the script's 60-second cooldown per player; at most 10 cards a request and 20 an hour per
  server, the rest folded into a count.
- A purchase for a pass nobody bound: kept as ownership (a bind added later works for past buyers).

**Many servers, rate limits.** Everything is per server: binds, rows, timers, keys (by Key name), in-game keys. A bot
in two servers with two groups needs two ranking keys, as two bot secrets (section 11). Roblox's limits are per camel
node and shared with every bot: the trickle is 100 an hour per server and yields when busy.

**Wrong calls by the bot, and the fix.**
- Wrong roles: Update (member or staff); if a bind is wrong, the Roles page.
- A real person held by a requirement: **Let in anyway** on their whois.
- A rank set by mistake: `/roblox rank` back; the log shows both.
- Roles taken that staff gave by hand: Take roles that no longer fit, off, or unbind the role.

## 11. Platform gaps

| Gap | Workaround |
|---|---|
| **Game pass, badge and asset ownership aren't in `ctx.roblox`**, and draft-lint flags `ctx.fetch` to Roblox. | With `GAME_EVENTS`, the game itself reports purchases and, on join, which listed passes a player owns; pass binds read that. Without a game script: no pass binds (the option is hidden). **Ask camel**: `ctx.roblox.owns(user, { gamePasses, badges })` through camel's own Open Cloud key, cached as the other reads are. |
| **In-game events share the bot's webhook budget** (60 a minute, 2,000 a day), which a busy game passes quickly. | The script batches, backs off on 429, and the page shows the day's count. **Ask camel**: a game feed with its own budget, batched by camel as the ER:LC feed is. |
| **No Manage Nicknames on its own**: `setNickname` needs `moderation` (Kick, Ban, Timeout too). | `NICKNAMES` off; camel-builder turns it on when the bot already asks for `moderation`. **Ask camel**: a `nicknames` flag. Then the default flips to on. |
| **Secrets are per bot, not per server.** A bot in two servers with two groups has one ROBLOX_API_KEY; server staff can't add a key, only the bot's owner. | The Key name setting: each server names its own bot secret (ROBLOX_API_KEY_ACE), which the bot's owner adds. In-game keys are derived per server with HMAC (5.8). **Ask camel**: per-server secrets that a server's Manage Server staff save on a camel page, as rp-community asked for ER:LC. |
| **The breaker counts rank changes with bans and kicks**, so a promotion day can pause moderation's bans. | Said in the README and the breaker's message; owners raise the limit. **Ask camel**: rank changes tripping only rank changes. |
| **`setRank`'s docs say "the group owner's key"**, but Roblox reportedly takes only user keys for ranking, and answers a too-high rank with a generic 400 that `setRank` turns into "try again". | The Ranking page asks for a user key on a high enough account; the module reads a 400 as "Roblox refused this change". **Ask camel**: say "a user key" in the SDK and guide, and map Open Cloud's refusals to plain errors. Check whether group-owned keys work before shipping. |
| **No event when someone links, unlinks or relinks on camel's page.** | Noticed at the member's next check. **Ask**: a `robloxLink` event to bots of servers the person is in. |
| **No reverse lookup** (Roblox id to Discord) on camel's links. | The module's own rows (`discordOf`), which know every member it has checked. **Ask**: `ctx.roblox.linkedTo(robloxId)`, answering only for members of the bot's servers. |
| **`linked(user)` for anyone but the event's person is one Discord call** (camel checks they're a member). | Bulk checks go through the queue; messages queue the author rather than read. **Ask**: `linkedMany(users, guild)` with one membership check. |
| **No group join requests, exile or shout** in `ctx.roblox` (Open Cloud has them). | Staff do them on Roblox; rule 5's copy says so. **Ask**: `acceptJoin`, `exile`, `shout` with the same key and breaker. |
| **No game icon, public server list or Discord-to-game messages** (MessagingService). | The status post has no picture; a server list is later. **Ask**: `ctx.roblox.gameIcon(universe)`, `servers(place)`, and `publish(universe, topic, data)` with the owner's key. |
| **No secure random numbers in the sandbox.** | In-game keys are derived with `ctx.crypto.hmac` from a bot secret. **Ask**: `ctx.crypto.randomBytes`. |
| **No key test** without changing a rank. | Setup says the key "is checked on the first rank change". **Ask**: `ctx.roblox.keyInfo(secret)` (whose key, which permissions). |
| **A private reply can't be changed after its event.** | Update everyone's progress shows on the next `/roblox update`; its summary goes to the log channel. |
| **Forms are fixed in the manifest**, so a group's ranks can't be a form's choices. | Rank pickers are selects in messages (25), with Promote and Demote for the rest. |
| **No Linked Roles** (Discord's role connections). | Roles are given by the bot; nothing needed. |

## 12. Out of scope, and the seams

**Out of scope, on purpose.**
- *Selling Robux, Robux payouts from group funds, Robux for coins or anything else*: decision 10. The module posts
  what players bought in the server's own game and gives roles for passes; it never sells.
- *Passwords and cookies*: no bot asks for a Roblox password or `.ROBLOSECURITY`; ranking is an Open Cloud key only.
- *Checking profile codes in the bot*: camel's page does it.
- *ER:LC*: rp-community's `erlc` module (below).
- *Kicking people who don't verify*: verification's `KICKS`.
- *Group wall, shouts, join requests, exile*: section 11.
- *UGC sales tracking, limiteds values, trading*: their own kind of bot; nothing here reads the catalog.
- *XP for promotions*: leveling's levels, or `custom` with `roblox:set-rank`.

**Seams.**
- **verification**: the human gate stays verification's. With roblox in the bot, its Roblox path asks
  `roblox.check(guild, user)` and shows its own link step; roblox's Role for linked members and panel step aside; a
  pass is `via: "roblox"`; roblox checks the member on `verification:verified` and gives Roblox roles only to
  verified members. Verification no longer links Roblox on its own (`GAME` takes null or "minecraft"). The exact
  edits are "Changes to verification.md".
- **rp-community's `erlc`**: ER:LC is a game this server doesn't own, read through `ctx.roblox.erlc` (its key in
  ERLC_SERVER_KEY) and the `erlc` feed, both on in production. That module owns the private server's status, players,
  logs and in-game commands; this module never calls `ctx.roblox.erlc`, has no `erlc` handler, and refuses ER:LC's own
  place as a status game. Its players carry Roblox ids, so `erlc` names them as members with `roblox.discordOf(guild,
  id)` ("builderman (@Cy) joined"), and shifts later checks "on duty but not in game" with `roblox.account`. Without
  roblox in the bot, `erlc` shows Roblox names only. In-game events here are for a game the server makes.
- **applications**: with Rank from accepted applications on, `applications:decided` (accepted) sets the group rank of
  a single-rank bound role it gave, or keeps it pending until they link and join; `applications:reopened` drops a
  pending one. Applications refuses a bound role as a position's role while `ranksFromDiscord(guild)` is false
  ("@Private follows Roblox ranks. Turn on Rank from accepted applications on the Roblox page, or pick another
  role."). Later, its review card shows `roblox.account()` and a position may require a link.
- **rp-community's roster**: departments live in Discord, ranks in Roblox: a roster rank role can't be a bind
  (`roster.rankRoles`) and roster refuses `boundRoles` as ranks, so the two never fight over a role. The roster's
  callsign reaches the nickname through `{callsign}` (`roster.callsignOf`), and any `roster:changed` queues a check
  when that placeholder is used. With roblox's `NICKNAMES` on, roster's own `NICKNAMES` stays off: one nickname
  writer. Setting group ranks from roster promotions and suspensions is later (section 14).
- **welcome**: join roles and menus refuse `boundRoles`; a "Link Roblox" button on its Start here card uses
  `roblox:me`. On a join, roblox's check runs first (order 25 before 30), so a linked member already has roles.
- **leveling**: level rewards and binds refuse each other (`rewardRoles`, `boundRoles`; built leveling's
  `level-reward` gains the read), so levels and ranks never fight over a role.
- **giveaways**: none in v1. "Must be in our group" is a role rule on the Group Member role.
- **moderation**: none in v1 (its bans feeding a blocked-accounts list is later). Its nickname policing (later) skips
  names this module set. Both use camel's one breaker (section 10).
- **tickets, store**: later, tickets' staff card shows the opener's Roblox account. Store sells in-game items only
  (decision 10) and refuses `boundRoles` as product roles.
- **economy**: shop roles refuse `boundRoles`. No exchange between Robux and coins.
- **helpdesk, character, voice**: the help desk can answer "how do I verify" from the panel's text; a `roblox_whois`
  tool for the character is later.
- **events, collecting, games**: none.

## 13. Acceptance scenarios

Settings are their defaults unless said. In a rig, `ctx.roblox` is stubbed: Ada (owner) is linked to Roblox id 10
("ada_rbx", rank 255 in group 500 "Ace Military", via oauth), Bo to 20 ("bo_rbx", rank 50 "Sergeant", via oauth), Cy
unlinked. Group 500's ranks: 0 Guest, 1 Recruit, 10 Private, 40 Corporal, 50 Sergeant, 60 Staff Sergeant, 200
Lieutenant, 254 High Command, 255 Owner.

**Before setup**
1. Given no setup, when Bo presses `/roblox verify`, then he sees "Your Roblox account… **bo_rbx**… Staff haven't set
   up roles here yet." and no role or nickname changes; a message from Bo runs no query of this module.
2. Given no setup and no rows yet, when Cy runs `/roblox whois username:bo_rbx`, then the card shows bo_rbx and the
   year he joined Roblox, no group line, and "Nobody here has linked this account."

**Setup**
3. Given Ada runs `/roblox setup`, then step 1 lists "Ace Military · you're the owner" first; picking it sets Your
   Roblox group to 500.
4. Given roles @Recruit, @Private, @Sergeant, @Lt. exist, when Ada presses **A military or staff group**, then
   Recruit, Private and Sergeant are bound by name, `ctx.decide` suggests Lieutenant → @Lt., @Verified is made with
   View Channels on, Nickname is "{rank} | {roblox}", and Roblox account at least is 30 days; after **Use these**, the
   card says 3 ranks have no role yet (High Command, Staff Sergeant and Corporal; Owner and Guest are never
   offered).
5. Given step 4, when Ada presses **Make roles for them**, then High Command, Staff Sergeant and Corporal are made in
   that order (highest first) and bound.
6. Given the bot's role below @Sergeant, when Ada presses **Test it on me**, then she's told "I couldn't give…" and
   /settings shows `roblox-roles`.
7. Given verification in the bot, when Ada opens setup, then there's no panel button ("Verification's panel links
   Roblox…"), no @Verified is made, and Role for linked members isn't on the Roblox page.
8. Given Ada picks @Verified (verification's) in Add a role, then "@Verified is verification's role…" and nothing is
   saved; given leveling's @Level 10, then "…is a leveling reward…"; given a roster rank, then "…is a Police rank on
   the roster…".
9. Given the setup card with `NICKNAMES` false, then it shows "⬜ **Nicknames** Off in this bot…" and the Nickname
   setting is hidden.
10. Given Ada types ER:LC's place (2534724415) on the Game page, then "That's ER:LC itself…" and nothing is saved.

**Members**
11. Given setup done (military preset, `NICKNAMES` true), when Bo presses **Verify with Roblox**, then he gets
    @Verified and @Sergeant, his nickname becomes "Sergeant | bo_rbx", the card says so, and the log says "🔗 @Bo
    linked Roblox **bo_rbx** with Roblox's sign-in."; with `via: "profile"`, the log says "with words in their Roblox
    profile" and nothing else differs.
12. Given Cy unlinked, when Cy presses it, then the link card says to press **Link with Roblox** on camel's page, has a
    link button to `linkUrl()` and Done, and its last line names the profile words; Done with no link gets "I can't
    see a linked account yet…".
13. Given Cy links id 30 made 12 days ago, when Cy presses Done, then "Your Roblox account is 12 days old… You can
    verify from…", no roles, and the "⏳" log line; when staff press **Let in anyway** on Cy's whois, then Cy gets
    @Verified and `allowed_by` is set.
14. Given scenario 5's roles and Bo checked at Sergeant, when Bo is promoted to rank 60 on Roblox and sends a message
    13 hours after his last check, then the message event runs one select and one queue add and no Roblox call; the
    job gives @Staff Sergeant, takes @Sergeant and posts "🔄 @Bo is now **Staff Sergeant**… Changed on Roblox."
15. Given Bo's check 2 hours ago, when Bo sends a message, then nothing is queued.
16. Given Bo at Staff Sergeant, when he leaves group 500 and is next checked, then @Staff Sergeant is taken, @Verified
    stays, and "🚪 @Bo left Ace Military…" is logged.
17. Given Bo unlinks on camel's page, when he's next checked, then @Verified and his rank roles are taken, his
    nickname is reset (it was the bot's), his row's Roblox fields are empty, and "✂️" is logged; with When someone
    unlinks = Leave them, nothing is taken.
18. Given Bo relinks to id 21, then the log says "🔁 @Bo changed their Roblox account from **bo_rbx** to …" and the
    age check runs again.
19. Given Zed (another member) links id 20, then Zed gets no Roblox roles, sees "This Roblox account is already linked
    to another member here…", and the log names Bo.
20. Given Cy never linked and holds @Sergeant (given by another bot), when Cy talks and is checked, then @Sergeant
    stays and his nickname is untouched.
21. Given the members intent and Dee, linked to id 40 through another camel bot, when Dee joins, then she has
    @Verified within the join event, with no press.
22. Given `ctx.roblox.groups` throws "try again in 30 s", when Bo presses Update, then "Roblox is busy right now…" and
    his `checked_at` is pushed back an hour, not counted as a failure.
23. Given `NICKNAMES` and Bo's highest role above the bot's, then his roles change but his nickname isn't tried again
    at the next check (`nick_blocked`).
24. Given a nickname template "{rank} | {display}" and a display name of 30 characters at rank "Lieutenant", then the
    nickname is at most 32 characters and starts "L | " (initials), with the display name cut.

**Staff**
25. Given Cy (no staff role) runs `/roblox update member:@Bo`, then "Only staff can update other people."
26. Given 412 linked rows and no intent, when staff press **Update everyone**, then 412 `check` jobs are queued in lane
    `other`, and at the end the log has "✅ Update everyone finished…"; during raid mode the confirm says it waits.
27. Given `/roblox whois member:@Bo` by staff, then the card has Update roles and Change rank; by Cy, it has neither.

**Ranks**
28. Given no ROBLOX_API_KEY, when staff run `/roblox rank member:@Bo`, then "Ranking from Discord isn't set up yet…".
29. Given the key and Ed (staff, linked, rank 200), when Ed opens Bo's card (rank 50), then Promote says Staff
    Sergeant and the select lists Recruit, Private, Corporal and Staff Sergeant (below Ed's 200, not Bo's own 50);
    pressing Promote calls `setRank(500, 20, <Staff Sergeant's role id>, { reason: "Ed: …" })`, Bo gets @Staff
    Sergeant, the rank log posts "📈 **Promoted**…", and a `roblox_ranks` row and `roblox:rank-changed` follow.
30. Given scenario 29 and `groups` still answering rank 50 for 3 minutes, when Bo is checked in that time, then he
    keeps @Staff Sergeant and no "🔄" line is posted; 11 minutes later with `groups` still at 50, then @Sergeant comes
    back and the "🔄" line is posted.
31. Given Ed (rank 200) and a target at rank 200, then "You can only change ranks below your own (Lieutenant, 200)."
32. Given Ed opens his own card, then "You can't change your own rank."
33. Given Ed not linked, then "Link your Roblox account first…".
34. Given Ada owns the Discord server but isn't in group 500 (another rig), when she opens Bo's card, then "You're not
    in Ace Military, so you can't change ranks in it."
35. Given `setRank` throws the 401 message, then the presser gets "Roblox didn't accept the key…" and /settings shows
    `roblox-key`; given it throws camel's breaker message, then "Rank changes are paused for 30 minutes…".
36. Given the target isn't in the group, then "… isn't in Ace Military. They join the group first…" and `setRank`
    isn't called.
37. Given a rank card made 16 minutes ago, when it's pressed, then "This card expired. Run /roblox rank again."

**Seams**
38. Given verification with Linking a Roblox account is required, when Cy (unlinked) presses Verify, then
    verification shows its link step; after linking and Done, `roblox.check` is ok, Cy passes with `via: "roblox"`,
    and on `verification:verified` roblox gives @Sergeant.
39. Given verification, when Bo (linked, not yet verified) sends a message and is checked, then he gets no Roblox
    roles until `verification:verified`.
40. Given verification and Cy's Roblox account 3 days old, then `check` answers `young`, and verification's staff path
    shows "their Roblox account is 3 days old (this server asks for 30)".
41. Given Rank from accepted applications on and a position giving @Private (bound to rank 10 alone), when Cy (rank 1)
    is accepted, then `setRank(…, 10)` runs and the rank log has "📝 @Cy was accepted…"; when Cy isn't in the group,
    then a pending row is kept, Cy's checks keep @Private, and the rank is set at Cy's first check after joining.
42. Given scenario 41's pending row, when the application is reopened, then the row is deleted; given 31 days pass
    instead, then the "⌛" line is posted and @Private goes at Cy's next check.
43. Given an accepted application giving @Recruit to Bo (rank 50), then Bo's rank isn't lowered.
44. Given the toggle off and an accepted application giving bound @Private, then no rank changes and the "⚠️" line is
    posted once.
45. Given `custom` emits `roblox:set-rank` for Bo to 60 without a key, then the answer is `{ ok: false, text }` and
    nothing changes.
46. Given `NICKNAMES`, the template "{callsign} | {roblox}" and the roster, when `roster:changed` gives Bo callsign
    P-12, then a check is queued and his nickname becomes "P-12 | bo_rbx".
47. Given the erlc module's stub asks `roblox.discordOf(guild, 20)`, then it gets Bo.

**Game status**
48. Given Game set to a place link and a status channel, then a card shows playing, visits and favourites with a Play
    link, edited at the next `game` timer only when a number changed.

**In-game events** (`GAME_EVENTS`)
49. Given ROBLOX_GAME_SECRET and the server's key, when a request arrives with the right `x-camel-key` and a report,
    then a report card is posted in Reports go to with a Join their server link; with a wrong key, nothing is posted
    and the In-game page shows "⚠️ 1 send in the last hour had the wrong key…".
50. Given the same batch id twice, then the second is ignored.
51. Given a pass bind for pass 777 → @VIP, when a purchase of 777 by Roblox id 20 arrives, then a check of Bo is
    queued and gives @VIP; when an `owns` entry for id 40 (not linked) arrives and Dee links id 40 later, then Dee gets
    @VIP at her first check.
52. Given **Make a new key**, then a request with the old key is dropped.
53. Given a request with 30 reports, then 10 cards are posted and the last says "and 20 more…".
54. Given the default manifest, then it has `roles`, `members` and `robloxRanks`, and no `moderation`, `webhooks`,
    `messages` or `channels`; with `NICKNAMES`, `moderation`; with `GAME_EVENTS`, `webhooks: [{ name: "roblox" }]`.

**To check on a real server before shipping**: whether `games/start?placeId&gameInstanceId` opens that server on
phones; whether a Roblox Secret works as a whole `Url` and as a header value in `RequestAsync`; the exact Creator
Dashboard steps for a ranking key, whether group-owned keys now work, and which answer Open Cloud gives for a rank
above the key's account; how long Roblox's public groups read lags after a rank change (to tune `READBACK_HOLD`).

## 14. Scope

**v1 must have**
- Linking through camel's page (Link with Roblox first, the profile words as the page's fallback): the panel,
  `/roblox verify`, Update, Done, the Role for linked members, and roles at join for people already linked.
- Requirements: Roblox account age, in the group, banned on Roblox, one account per member, Let in anyway.
- Binds: one rank or a range, any rank, not in the group, linked; up to 5 groups; matching by name with `ctx.decide`
  suggestions; making missing roles; the three presets.
- The check, from messages, joins, presses, `verification:verified`, the hourly trickle and Update everyone (with the
  full member scan when the intent is there); unlink, never linked, changed account, left group and left server
  handling; Take roles that no longer fit; the read-back hold.
- Nicknames with placeholders and shortening, behind `NICKNAMES` (off; on when the bot already has `moderation`).
- `whois`, `update`, `rank` with `canRank`, the rank log, `roblox_ranks`.
- The game status post.
- The bus: `roblox:linked`, `roblox:rank-changed`, `roblox:set-rank`, `roblox:sync`; listeners for
  `verification:verified`, `applications:decided`, `applications:reopened`, `roster:changed` (nickname only); the
  `api`.
- `GAME_EVENTS` (off): the hook, the derived keys, reports, purchases, `owns`, pass binds, the script. The first thing
  cut if the module goes over 90 KB.

**Later**
- Visit milestones and "the game was updated" posts on the status post.
- Blocked Roblox accounts: staff block one from whois, and moderation's bans (`moderation:case` kind ban) add the
  banned member's account, so another Discord account linking it is held for staff. Blocked groups with it.
- Group ranks from the roster: promotions, demotions and joins setting the group rank, a Suspended rank during
  discipline's suspensions (with roster's `heldRoles` and a `rank` field on `roster:changed`), and roster ranks that
  are also binds.
- Giveaways' live "in our Roblox group" rule.
- In-game: a live server list, join and kill summaries, rank requests from in-game trainers, signed bodies,
  Discord-to-game messages (with the platform's MessagingService).
- `ctx.roblox.owns` pass and badge binds without a game script (when camel adds it).
- Group join requests, exile and shouts (when camel adds them); ranking several people at once; a ranking cooldown.
- Several games on the status post; a channel-name player counter.
- Bind-specific nicknames (a bind's own template with a priority).
- Applications' review card and tickets' staff card showing the Roblox account; a position requiring a link.
- Staff-set links for people who can't link (owner only, never for themselves, logged).

**If v1 must be smaller**, cut in this order: in-game events (keep `GAME_EVENTS` out entirely), `ctx.decide`
suggestions (exact matches only), the applications seam (ranks from Discord are `/roblox rank` only), the trickle
(keep chat, joins and presses), Update everyone's search through every member (keep known members). Never cut:
camel's link as the only proof, the gate rule with verification, rank binds that follow the group, never touching
members who never linked, `canRank`'s own-rank rule, the read-back hold, the rank log, and Roblox-busy handling.

## Changes to verification.md

Verification keeps the human gate (the panel, the emoji and question checks, account age, staff review, raid mode,
the Verified role) and Minecraft. Everything about Roblox accounts moves to the roblox module, and verification links
Roblox only through it: `GAME` takes null or "minecraft". Verification isn't built yet, so these are spec edits, not
migrations. In order through verification.md:

1. **Header.** "an optional link to a Roblox or Minecraft account" becomes "an optional Roblox link through the roblox
   module, or a Minecraft name".
2. **Section 1.** The "Linking a Roblox or Minecraft account" row's last cell becomes "Roblox through the roblox module
   (camel's link page); a name lookup for Minecraft". "Link game accounts so roles and names match the game." becomes
   "Link Minecraft names, and Roblox accounts through the roblox module."
3. **Section 2, Roblox link bots.** Keep the paragraph as background and add: "camel now has its own link page
   (`ctx.roblox.linked`, with Roblox's sign-in), which the roblox module uses, so verification checks no codes."
4. **Section 3, principle 5 (Honest proof).** Its first two sentences become "A Roblox link is proven on camel's page
   (Roblox's sign-in, or words in the profile when that fails). A Minecraft name is only claimed: anyone can type
   anyone's name." The rest stays.
5. **Section 4.** "`KICKS` and `NICKNAMES`: add `moderation` (…)" becomes "`KICKS`: adds `moderation` (Kick Members,
   Ban Members, Timeout Members, Manage Nicknames)."
6. **Section 5, intro.** "A check expires after 15 minutes (30 for Roblox words)" becomes "A check expires after 15
   minutes".
7. **Section 5, the panel.** "With `GAME` set, the second line is … (or Minecraft), and the button "Verify with
   Roblox"." becomes "With the roblox module in the bot and Linking a Roblox account is required on, the second line
   is "This server links your Roblox account. It takes about a minute." and the button "Verify with Roblox". With
   `GAME = "minecraft"`, the same with Minecraft."
8. **Section 5, Pressing Verify, step 2 (Already verified).** "With `GAME`: …" becomes "With the roblox module: "Your
   Roblox account is **{name}**." (from `roblox.account(guild, user)`), with roblox's own **Update my roles**
   (`roblox:me`) and a link button **Change account** (`ctx.roblox.linkUrl()`). With `GAME = "minecraft"`: as before."
9. **Section 5, replace "### Linking a Roblox account (`GAME = "roblox"`)" entirely** (heading included) with
   "### Linking a Roblox account (the roblox module)" and: "With the roblox module in the bot and **Linking a Roblox
   account is required** on (the default), the link replaces the emoji. Verification calls `roblox.check(guild,
   user)`.
   - `unlinked`: its own card, "### Link your Roblox account" "This server uses your Roblox account. Press **Link
     Roblox**, then **Link with Roblox** on camel's page. Come back and press **Done**." with a link button **Link
     Roblox** (`ctx.roblox.linkUrl()`) and **Done** (`verification:rbx:done:<attempt>`, a 5-second cooldown), which
     calls `check` again.
   - `ok`: the link counts as the challenge. The other signals still apply as after a tap (a young Discord account or
     raid mode's Stricter adds the question; Check names; staff review's rules), then the pass, `via: "roblox"`.
   - `young`, `group`, `banned`, `shared`: the staff path with `staffText` as the reason, or `text` to the member when
     staff review is Never or there's no staff channel.
   - `busy`: "Roblox is busy right now. Try again in a minute." It is never a miss.

   Off: members who pass get "Link your Roblox account too? It gives you your group roles." with roblox's own **Link
   Roblox** button (`roblox:me`), which roblox answers. Roblox roles and the nickname are roblox's, given on
   `verification:verified`."
10. **Section 5, the review card.** "Their Roblox account is **builderman**, on Roblox since 2006." comes from
    `roblox.account`. In the reasons, "they say their Roblox account is {name} but couldn't prove it" goes, and
    "this Roblox account is already linked to {mention}" becomes one of roblox's `staffText` reasons, with "their
    Roblox account is 3 days old (this server asks for 30)", "they aren't in {group} on Roblox" and "their Roblox
    account is banned on Roblox".
11. **Section 5, commands.** `setup` loses "Also Roblox ranks (…)". `lookup`'s **Unlink {game}** is Minecraft only and
    **Re-check roles** goes; its record shows one line from `roblox.account` ("Roblox account **builderman**, Sergeant in
    Ace Military. More with /roblox whois."). The **`update`** row is removed (`/roblox verify` does it). "Under 450
    characters of command text, `update` included." becomes "Under 400 characters of command text."
12. **Section 5, the log.** "✅ {mention} verified with Roblox **{name}**." stays (the name from `check`).
13. **Section 6.** In "Only with `CHANNELS`", "with `GAME`, `/verify update` replaces the panel for them" becomes "with
    the roblox module, `/roblox verify` gives them Update". "Only with `GAME`: …" becomes "Only with the roblox module:
    **Linking a Roblox account is required** (toggle, on; `hidden()` leaves it out otherwise). Only with `GAME =
    "minecraft"`: **Linking is required** (on), **One account per member** (on), **Minecraft names** (Trust them /
    Staff confirm them)." "Roblox group they must be in", "Roblox accounts younger than this can't link" and the
    `NICKNAMES` **Nickname** setting are removed (roblox's own settings). In code: `CHANNELS` and `KICKS` (false),
    `GAME` (null or "minecraft"); `NICKNAMES` and `WORDS` are removed.
14. **Section 7.** `verification_links` holds Minecraft only (`game` stays for later games); `verification_binds` is
    removed; `verification_attempts.kind` loses `roblox` and "(30 for Roblox words)"; `via` keeps `roblox`; "A Roblox
    description is read for the words and never stored." goes.
15. **Section 8.** Forms lose `verification-roblox` and `verification-bind`. customIds lose
    `verification:rbx:<step>:<attempt>` and gain `verification:rbx:done:<attempt>`. "`ctx.fetch` for Roblox and
    Minecraft: at most three calls a step" becomes "`ctx.fetch` for Minecraft Java: one call a step". "the Roblox
    card, the biggest, is about 16" becomes "the biggest is about 16".
16. **Section 9.** Change 3 becomes "**"Roblox verification with group ranks."** Add the roblox module (its setup does
    the ranks and nicknames); verification keeps the gate, with Linking a Roblox account is required." Change 5 is
    removed (roblox.md change 2).
17. **Section 10.** "the 3-second press cooldown and the 10-second Roblox Check cooldown" becomes "the 3-second press
    cooldown and Done's 5 seconds". "A wrong Roblox link (a friend's account): **Unlink Roblox**; …" becomes "A wrong
    Roblox link: the member changes it on camel's page; roblox logs the change, and its one-account check holds the
    friend." "Roblox's public APIs limit callers, … never a miss." becomes "Roblox's limits are ctx.roblox's; a busy
    answer is never a miss."
18. **Section 11.** The Linked Roles row's gap becomes "No Linked Roles (role connections), and no web page for bots,
    so no IP checks" and its workaround "Roblox's sign-in through camel's link page (the roblox module); signals for
    alts".
19. **Section 12.** The RP community bullet becomes "**Roblox accounts are the roblox module's** (`roblox.account`,
    `check`, `discordOf`); verification never reads its tables. roblox gives Roblox roles only to members with the
    Verified role, and checks the member on `verification:verified`."
20. **Section 13.** Scenarios 40 to 44 become:
    - 40. Given the roblox module and Linking a Roblox account is required, when an unlinked member presses Verify,
      then they get the link step, and after linking and Done they pass with `via: "roblox"` and no emoji.
    - 41. Given `check` answers `busy`, then "Roblox is busy right now…" and no miss is counted.
    - 42. Given `check` answers `young`, then they wait for staff with roblox's `staffText`.
    - 43. Given `check` answers `shared`, then they wait for staff with "this Roblox account is already linked to …".
    - 44. Given a linked member with a 2-day-old Discord account, when they press Verify, then they answer the question
      (the link replaced only the emoji).

    The "To check" note's last clause (under-13s and their About) goes.
21. **Section 14.** v1's Roblox bullet becomes "The Roblox gate through `roblox.check`; Minecraft names (Java looked
    up, Bedrock as typed) as claimed." "`KICKS` and `NICKNAMES` switches, off." becomes "The `KICKS` switch, off."
    Later's "A periodic Roblox rank re-sync for everyone" goes (roblox does it). The cut order's "rank binds and
    `update`" goes.
22. **Size.** Verification's own code loses about 8 KB.

## Changes to seams.md

1. **Section 1, the catalog table**, a new row between verification and welcome:

   | Order | Module id | Spec | Tier (budget) | Needs | Why here |
   |---|---|---|---|---|---|
   | 25 | `roblox` | roblox.md | 1 (90 KB) | | Passive message handler (never `STOP`s). After verification, whose gate it serves; before welcome, so a joining linked member has roles first. |

   And in "Tiers stated in the specs": "roblox 1 (13% of published bots are Roblox bots)".

2. **Section 3.1, events.**
   - Verification block: `verification:verified`'s Listens becomes "welcome (its card, when Welcome them waits for
     verification), roblox (a check of that member)".
   - A new block after Verification:

     **Roblox**

     | Event | Data | Emitted by | Listens |
     |---|---|---|---|
     | `roblox:linked` | `{ guild, user: { id, name, avatar }, account: { id, name, displayName }, first }` (`first`: never linked here before) | roblox, when a member's link is new here or changed | nobody in v1 |
     | `roblox:rank-changed` | `{ guild, user, account, group, from: { rank, name }, to: { rank, name }, by, reason }` (`user` null for someone not in Discord; `by` a staff id, `applications:<n>`, a module id, or "" when seen on Roblox) | roblox, after each group rank it set or saw | nobody in v1 |
     | `roblox:set-rank` | `{ guild, user, rank, by, reason, from }` (`rank` a number or a rank's name) → `{ ok: true, from, to }` or `{ ok: false, text }` | the bot's `custom` | roblox (with `RANKING` and a key) |
     | `roblox:sync` | `{ guild, user }` → `{ text }` | the bot's `custom` | roblox (a check now) |

   - Applications block: `applications:decided`'s Listens becomes "roster (joins the department the roles name),
     roblox (with Rank from accepted applications on: sets the group rank of a single-rank bound role it gave, or
     keeps it pending), the bot's own `custom` module (a coin bonus, through `economy:reward`)";
     `applications:reopened`'s Listens becomes "roblox (drops a pending rank from that application)".
   - rp-community block: `roster:changed`'s Listens becomes "shifts (clocks them out if they left the department
     they're on duty for), roblox (a nickname check, when its Nickname uses `{callsign}`)". Its data doesn't change.

3. **Section 4, the registry**, new rows:

   | Module | Function | Gives | Read by |
   |---|---|---|---|
   | roblox | `account(guild, user, { live? })` | `{ id, name, displayName, via, inGroup, rank, rankName, checkedAt }`, or null (not linked) | verification (the review card, lookup), erlc and shifts (later), applications and tickets (later) |
   | roblox | `check(guild, user)` | `{ ok: true, account }` or `{ ok: false, why, text, staffText }` | verification (its Roblox gate) |
   | roblox | `discordOf(guild, robloxId)` | the member linked to that Roblox account here, or null | erlc (its players as members) |
   | roblox | `boundRoles(guild)` | the roles it keeps in sync | welcome (join roles, menus), leveling (rewards), economy and store (shop and product roles), roster (rank roles), applications (a position's roles, unless `ranksFromDiscord`) |
   | roblox | `group(guild)` | `{ id, name, url }`, or null | anyone (unused in v1) |
   | roblox | `ranksFromDiscord(guild)` | true when Rank from accepted applications is on and a key is saved | applications |
   | roster | `rankRoles(guild)` | every department's rank roles | roblox (refused as binds) |
   | roster | `callsignOf(guild, user)` | their callsign (first department), or null | roblox (`{callsign}`) |

   verification's `verifiedRole` "Read by" adds "roblox (its gate, and refused as a bind)"; leveling's `rewardRoles`
   adds "roblox (refused as binds)". The two roster rows are new for rp-community.md's roster.

4. **Section 6, commands.** A new row, and verification's loses `update`:

   | Module | Group | Commands (who) | Fallback |
   |---|---|---|---|
   | verification | `verify` | `setup` (Manage Server), `pending`, `lookup`, `raid` (Timeout Members) | `setup` → `verify-setup` |
   | roblox | `roblox` | `verify`, `whois`, `game` (anyone), `update`, `rank` (staff roles: "Staff: …"; `rank` also Can change ranks), `setup` (Manage Server) | `setup` → `roblox-setup`, `rank` → `set-rank` (leveling has `rank`) |

5. **Section 7, "Settings two modules both touch"**, new rows:

   | Thing | Modules | Rule |
   |---|---|---|
   | Nicknames | roblox (`NICKNAMES`), roster (`NICKNAMES`) | With roblox's on, it is the bot's only nickname writer: roster's stays off, and its callsign reaches the name through `{callsign}`. |
   | Roblox accounts | roblox, verification, rp-community | roblox's, from camel's link page. Others read `account`, `check` and `discordOf`, never its tables. |
   | The gate with Roblox | roblox, verification | With verification, its Verified role opens the server and roblox gives Roblox roles only to verified members; roblox's Role for linked members and panel are hidden. Alone, roblox's Role for linked members. |
   | Roles kept in sync | verification (Verified), leveling (rewards), roblox (binds), roster (rank roles) | Each refuses the others' roles. Welcome, economy and store refuse all of them; applications refuses binds unless `ranksFromDiscord`. |
   | Group ranks from Discord | roblox, applications | Only roblox calls `setRank`: its own command, an accepted application's single-rank bound role (with Rank from accepted applications on), and `custom`'s `roblox:set-rank`. |
   | The `other` queue lane | roblox, roster (fetches without the intent) | roblox's checks; raid mode pauses its bulk ones. |
   | camel's breaker | moderation, roblox, roster and anything else that bans, kicks or ranks | One per bot: rank changes and removals pause together. |

6. **Section 8, default permissions**, a new row, and verification's opt-in loses `NICKNAMES`:

   | Module | Default flags (what servers are asked for) | Opt-in |
   |---|---|---|
   | verification | `roles`, `members` | `CHANNELS`: makes #verify (Manage Channels, Manage Threads, Create Threads); `KICKS`: `moderation` |
   | roblox | `roles`, `members`, `robloxRanks` (with `RANKING`, on: shown on the publish card, asks servers for nothing) | `NICKNAMES`: `moderation` (camel-builder turns it on when the bot already asks for it); `GAME_EVENTS`: `webhooks: [{ name: "roblox" }]` |

7. **Section 9, who owns what**, new rows:

   | Thing | Owner | The others |
   |---|---|---|
   | Roblox accounts and binds | roblox (from camel's link page) | Verification asks `check` for its gate; erlc reads `discordOf`. |
   | Group ranks | the Roblox group; roblox is the only module that changes them | Applications asks by giving a bound rank role (with the toggle on); `custom` asks with `roblox:set-rank`. |
   | Nicknames | roblox when it's in the bot with `NICKNAMES` | Roster's callsign through `{callsign}`. |
   | The game's status and in-game events | roblox, for a game the server makes | ER:LC private servers are rp-community's `erlc` (`ctx.roblox.erlc`, the `erlc` feed). |

8. **Section 11, core.** Nothing to add: core routes `webhook` events to the module whose hook is named `<id>` or
   `<id>-…` since af0ce75f, and keeps `robloxRanks` and the other new manifest flags.

## Review

Second author's pass, 2026-10-29. What changed and why:

- **Sign-in first.** Roblox's sign-in is on for camel's link page in production, so every card, the panel and the
  principles lead with **Link with Roblox** and name the profile words as the page's own fallback (one line, which
  also covers an unreviewed Roblox app that lets only a few accounts sign in). `via` changes only the log and whois
  wording; both prove the account.
- **Right-sized v1.** By the author's cut order: milestones and update notices, the ban-evader check (now "blocked
  Roblox accounts", with staff blocks, later), the roster seam (promotions, suspensions, a Suspended rank,
  `heldRoles`, a new `roster:changed` field) and giveaways' Roblox rule moved to later. None is needed on a typical
  group's day one, and the roster seam was the main source of loop risk. In-game events stay in v1 behind
  `GAME_EVENTS` (off), first to cut. AI suggestions, the trickle and the full scan stay: each is small and is what
  makes "up to date without pressing" true. Built modules suggest bytes aren't the limit (moderation's 140 KB spec is
  a 35 KB bundle); fewer seams to build and test is the real gain.
- **Lead's calls applied.** Nicknames off by default, on when the bot already asks for `moderation`, plus the ask for
  a Manage Nicknames flag. Ranking from applications off. 30 days kept.
- **Ranking fixes.** The key steps were wrong: Roblox reportedly takes only user keys for ranking (not group keys, not
  "only the owner can"), limited to ranks below that account's own, with an IP allowlist. Owning the Discord server no
  longer skips the own-rank rule. A read-back hold stops roles flipping back while Roblox's public read catches up.
  The breaker is shared with moderation's bans (camel's one breaker per bot), now said in copy, the README and a
  platform ask. A 400 from Open Cloud is a refusal, not "try again".
- **Seam bugs fixed.** An application's role bound to a rank was taken back by the next check whenever the person
  wasn't in the group yet, or ranking was off. Now a pending rank's role counts as wanted, applications refuses bound
  roles while ranking is off, and a reopened application drops its pending rank.
- **ER:LC.** The seam is explicit: erlc owns the private server; roblox gives it `discordOf`, refuses ER:LC's place as
  a status game, and has no erlc handler. The webhook platform gap and its seams.md ask are gone (af0ce75f).
- **Day one** walkthroughs for military, police RP and game studios; "never touch members who never linked", so a
  server moving from another bot keeps its roles.
- **Feasibility.** Webhook budgets checked against src/app/webhooks.ts (plus 120 a minute per address, and the 202
  arriving before the bot reads); reports capped at 10 a request and purchases queued, to stay inside 30 s; a
  wrong-key counter, since the game can't tell. `ctx.decide` priced at $0.042 per million tokens.

**For the founder to settle:**
1. **The Discord owner and ranks.** I removed their pass on the own-rank rule: a server owner who isn't high in the
   group can't give high ranks from Discord. The author let them. Fine for groups whose Discord owner is the group
   owner (they pass anyway); stricter for RP servers run by someone other than the group's owner.
2. **Blocked Roblox accounts** (the evader check) in v1 or later? I put it later. RP servers ask for "blacklists by
   Roblox account", but it only helps after the first ban, and the cut keeps a moderation seam out of v1.
3. **Ask camel for a separate rank-change breaker?** Today a promotion day of 60 can pause the bot's bans for 30
   minutes.

Notes for the lead (other specs): rp-community.md still has erlc on `ctx.fetch`, and Roblox links in verification's
`verification_links`; both should move to `ctx.roblox.erlc` and `roblox.discordOf`. seams.md section 7 still says core
can't hide a setting, but core's `hidden()` exists.
