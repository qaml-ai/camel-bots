# Moderation: template spec

**Status: spec, 2026-10-28, reviewed the same day (see Review at the end).** Module `templates/lib/moderation/` (id
`moderation`, command group `mod`, catalog order 10). It replaces the prototype there; keep what works (the cheap
checks in `rules.ts`, `mayActOn`, `refusalText`, the lookalike-scam logic) and rebuild the rest to this. The most
popular kind of bot we host (439 bots, 25% of all published), so the deepest spec.

### At a glance

- **The server's rules, in its own words.** One list: built-in checks (scam links, slurs, invites, flooding) and rules
  in plain words that the AI checks. Staff change what happens for each rule in `/mod rules`.
- **By default it deletes what breaks a rule and says why**, in a short note in the channel (gone after 15 seconds)
  and a DM with an Appeal button. Strikes add up to timeouts (10 minutes, 1 hour, 1 day, 1 week) and fade after 30
  days. It never kicks or bans by itself.
- **Staff get one private card per case** in a #mod-alerts channel it makes itself: what was said, why, how many times
  the person was flagged, and one-click **Undo**, **Time out**, **Kick** and **Ban**. Undo puts the message back,
  removes the strike, says sorry, and makes that rule a little less strict here.
- **When the AI isn't sure, it asks staff** instead of acting.
- **Raids**: it spots them from messages and joins, times out the raiders, holds new accounts and posts one live card.
  Locking channels is opt-in, because it needs Manage Roles.
- **A server log** (deleted and edited messages, role and server changes) once a log channel is picked.
- **Cost**: about 4 cents of AI per 1,000 messages. The default $5 a day covers about 130,000 messages.

### Decisions for the founder

1. **How the AI starts in a new server** (§4, "The first days"). Your example deletes and explains from the first
   message. The written default starts gentle for 3 days instead. Three options, each one line in config.ts
   (`GENTLE`); built-in checks act fully from the start in all three:
   - **A. Your default, from the first message.** The AI removes what it's 90% sure of and asks staff about 75-90%.
     Members see it work at once. The risk: public mistakes on day one, before staff answers have tuned it to the
     server (trash talk or an in-joke removed, with a note in the channel, a DM and a strike). Undo fixes each one.
   - **B. Gentle for 3 days (written default).** The AI removes only what it's 97% sure of and asks staff about the
     rest. Fewer public mistakes while it learns the server. The cost: for 3 days it removes less, and staff answer
     more cards (in a busy server, up to 20 an hour).
   - **C. In between.** It removes from 90% at once, like A, but gives no strikes for AI rules for 3 days ("This time
     it's only a warning"). Members see it work; a mistake costs a removed message that Undo puts back, never a strike,
     timeout or a DM about strikes.
2. **Protect minors: delete at once, or leave it up for staff to report?** (§5.1, rule 4.) Written: delete at once and
   time the author out. Discord's safety team reviews reports best with the message still up; once deleted, staff can
   still report the account from its profile. The alternative: time the author out at once, leave the message for 10
   minutes (or until staff press Delete) so staff can report it first.
3. **Who urgent cards ping** (§5.4). Bots can't ping roles. Written: the people on the card's ping list, which starts
   with the owner; staff add or remove themselves with one button. The alternative: nobody until someone opts in.

Words used throughout:

- **Rule**: one line of the server's rules ("Be respectful"), checked either by code (a **code check**, which staff
  see as a "built-in check": scam links, invites, flooding) or by the AI (an **AI rule**, a `ctx.decide` question).
  Each rule says what happens when it's broken (its **response**).
- **Strike**: what breaking a rule counts against someone. Strikes add up and climb the **strike steps** (timeouts).
- **Case**: one record of something done to a member, by the bot or by staff, numbered per server (#1, #2…).
- **Card**: the staff-only message about a case in **Mod alerts**, with buttons.
- **Unsure**: the AI thinks a rule may be broken but isn't sure enough to act; it leaves the message and asks staff.

---

## 1. Who it's for

**What people build** (production, 1,721 published bots, 2026-10-28; summaries are one line each, so counts are lower
bounds):

- 352 bots include moderation, 116 logging, 63 anti-raid: **439 bots, 25% of everything published**. Moderation is
  the main purpose of 157 and part of 68% of all-in-one community bots. 45% of moderation bots also run tickets.
- What their summaries ask for: warn 24%, ban 21%, kick 15%, verification 14%, logs 11%, spam filter 11%, timeout 10%,
  word filter 9%, raid protection 8%, AI/toxicity 6%, link and scam filter 6%, the server's rules 5%, history 5%,
  strikes or infractions 5%, member reports 4%, appeals 3%, staff alerts 3%.
- Logging bots: a log channel 71%, role changes and audit 13%. Anti-raid bots: raids 66%, spam 28%, verification 22%,
  links 20%; one detects owner impersonators, two run network-wide ban lists for allied servers.
- **Server sizes**: the biggest server of 54% of these bots has 10 members or fewer; 28% 11-50, 12% 51-200, 6% 201-1,000,
  5 bots over 1,000. Our largest servers have 76k, 35k and 22k members. 114 bots are in more than one server, 19 in
  five or more. 56% run under their own Discord app, 44% on the shared camel app.
- **Problems we see** (triage, 30 days): posting where the bot can't (the top error), missing permissions (27
  occurrences), bots tripping camel's moderation breaker by purging 600 messages in 10 minutes (4), mass moderation
  findings (12). Requests: read a role's permissions to skip admins, list a server's channels, more than 30 moderation
  actions a minute, a breaker allowance for anti-raid cleanups. Three people believed bots can't delete others'
  messages (they can, with `messages: true`).

**The jobs it does for a server**:

1. Keep the server's rules without staff watching every message: remove what clearly breaks them, ask about what
   might, and leave the rest alone.
2. Stop spam, scams and hacked accounts fast, before members click.
3. Treat repeat offenders more firmly over time, and forget old mistakes.
4. Give staff one place to see what happened and act in one click: undo, time out, kick, ban.
5. Get through a raid: notice it, slow it, clean it up, and undo the lockdown after.
6. Keep a record: what was deleted or edited, who joined, who changed roles, who was punished and why.
7. Let members who were wronged appeal.

**Who touches it**:

- **The owner** adds it, runs `/mod setup` once (two minutes), and maybe edits the rules.
- **Staff** (moderators) read Mod alerts, press its buttons, run `/mod` commands, answer appeals.
- **Members** mostly never notice it. When they break a rule they see a short note in the channel and a DM, and can
  appeal.

---

## 2. What's out there

Ideas, not copies. No other bot's names, words or look go into the template.

### The most-used moderation, automod, anti-raid and logging bots

- **General bots** set up through a web dashboard, some with commands too. Automod is a list of filters (bad words,
  caps, repeated text, invites, links, emoji, spoilers, mentions, zalgo), each with an action (delete, warn, mute,
  timeout, kick, ban) and ignored roles and channels. Most filters are **off until turned on**, so a fresh install does
  little. Rate filters take "N in M seconds" (examples seen: 3 attachments in 5 s, 25 mentions in 5 s, 70% caps of 6+
  letters, 4 messages in 5 s).
- **Warnings add up** through one threshold or a short ladder ("at 3 warns, mute"; "10 warns in 14 days, ban"). Some
  ladders cap at three steps unless you pay. In some bots warnings never expire; in another, automod's "warn" is only a
  message and doesn't count toward the ladder. Admins find both unfair or surprising.
- **Mod log** entries list case number, action, member, moderator, reason and time. Staff fix a reason or a length by
  case number. Commands list a member's cases and notes; one exports them as a file. Mod actions DM the member the
  reason, and the reason goes to Discord's audit log.
- **Lockdown** commands deny Send Messages to @everyone per channel, with an optional duration. Roles that explicitly
  allow sending get around it, a known complaint.
- **Security-first bots** score each join (account age, join speed, no avatar) and sum the scores over a few minutes;
  past a line they punish the flagged joins and lock joins. Presets run strict, standard, lenient; they suggest "start
  strict, loosen". Others use a "heat" score per member that decays (repeats, mentions, emoji, links add heat) and time
  out on a growing scale (1, 1, 11, 22, 44 minutes). One bans raid accounts with an algorithm it deliberately keeps
  unconfigurable. Their own docs warn that kicking new accounts loses real newcomers and recommend holding them instead.
- **Logging** covers message deletes, edits and bulk purges, member roles, names, avatars, joins and leaves, bans and
  timeouts, server channel, role and emoji changes, and voice. Presets: everything, nothing, default. Ignore lists for
  channels, members and prefixes. One-command setup makes a category with five log channels.
- **AI moderation bots** let admins write rules in plain words (free tiers around five rules), screen with a small
  model and judge flagged messages with a larger one, sometimes with recent messages as context. A study of a
  general-purpose moderation model on Discord found it flagged gaming talk ("exterminating" an enemy) and crypto
  jargon as violence and missed spam; the authors trained their own. Google's toxicity API stops taking requests at
  the end of 2026.
- **What's paywalled**: some put basic moderation, longer ladders, honeypot channels or staff voting behind premium.

### Discord's own tools, and how to complement them

- **AutoMod** blocks a message *before* it posts: keyword rules (6, 1,000 words each, 10 regexes), one spam rule, one
  preset (profanity, sexual content, slurs), one mention-spam rule (up to 50), one member-profile rule. Actions: block
  (with a private note to the sender), alert to a channel, timeout (keyword and mention rules). Exempt up to 20 roles
  and 50 channels; Manage Server, Administrator, bots and webhooks are always exempt. It has **no memory**: no strikes,
  history, appeals, context or undo, and whole-word or wildcard matching with the usual false positives.
- **Raid protection and activity alerts** detect join raids and DM spam, post to the AutoMod alert channel, and let
  admins **pause invites** or DMs between non-friends (24 hours at most). Verification levels gate new accounts (email,
  5 minutes old, 10 minutes a member, phone). Timeouts last up to 28 days. Discord's audit log says a message was
  deleted, but not what it said.
- **How this template fits**: it does what AutoMod can't (plain-words rules with context, strikes that expire, cases,
  one-click undo, appeals, logs with the deleted text), never re-implements what AutoMod already blocks better, and
  tells staff in setup to turn AutoMod's spam and mention-spam rules on. It can't create AutoMod rules or pause
  invites (§11), so its raid answer is timing out raiders, holding new accounts and (opt-in) locking channels, and
  it points staff to Discord's pause button.

### What admins love and complain about

Loved: one-click actions on every alert; context with every action (the message, the member's past, account age);
strikes that fade; logs that show deleted text; anti-raid that holds suspected raiders rather than kicking them;
plug-and-play defaults.

Complaints, ranked (each is a design target in §3):

1. **False positives**: substring and wildcard matching ("class", "grass"), gaming talk ("nice kill"), reclaimed words,
   quotes of the rules, non-English text, medical talk, song lyrics.
2. **Anti-raid locking out or kicking real newcomers.**
3. **Lockdowns that don't fully lock** (roles that explicitly allow sending) **or never fully undo.**
4. **Silent failures** from missing permissions or role order.
5. **Noisy logs**: bots' messages, link-preview "edits", one entry per message of a purge, audit floods.
6. **Punishments with no context or reason, and no undo.**
7. **Strikes that never expire**, or automod warnings that don't count.
8. **Lost or abusive appeals**: punished members can't be reached; forms get used to harass; moderators exposed.
9. **Too many toggles**, dashboard-only setup.
10. **AI that bans without a human** (in 2026 Discord's own image check wrongly banned 8,000 people over two months).

---

## 3. Principles

1. **The server's own rules, in its own words.** One list holds both kinds of rule: code checks and AI rules in plain
   words. Each rule has its own response, how sure the AI must be, the roles and channels it skips, and whether the
   first time is forgiven. Staff add, edit, test and import rules (from their rules channel) inside Discord, in
   `/mod rules`.
2. **The AI never acts on a message alone.** Anything the AI might act on gets a **second look with the conversation
   around it** (the messages before it, what it replies to) before anything happens. Below the bar, it asks staff
   instead of acting. A new server may start **gentle** (founder decision 1), and a new or changed AI rule spends its
   first 24 hours asking.
3. **Everything the bot does by itself can be undone in one click.** **Undo** removes the strike, lifts the timeout it
   caused, tells the member sorry, and puts the message back: the bot posts it, showing the member's name, picture
   and words, marked "put back by staff". (No camel bot can post as someone else, and it shouldn't pretend to.) Each
   undo also **makes that rule a little less strict** here, within limits; staff see what it learned and who taught
   it, and can reset it. The safety rules (minors, people at risk) never learn from undo.
4. **The bot never kicks or bans by itself unless the server says so.** Strikes climb timeouts (10 minutes, 1 hour, 1
   day, 1 week). Kicks and bans are staff buttons with a reason form, paced under camel's limits.
5. **Quiet by design.** A card only for what counts against someone, one per member at a time, and at most 30 an hour;
   the rest, and small clean-ups, go into one hourly summary that can still put any of them back. A raid is one live
   card. Logs are batched, skip edits where nothing changed, and never log bots. The note in the channel deletes
   itself after 15 seconds. Staff's own actions in Discord go to the log, not the cards.
6. **Cheap enough for 50,000 members, and honest when the budget runs out.** Three queries per clean message, and
   none for text it already judged clean. The AI runs inline while the bot keeps up; when it falls behind, judging
   and acting both move to batches of 100, with deletes bundled per channel. Near the day's budget it checks only
   riskier messages (new accounts, links, mentions, replies); when the budget is used up, the code checks keep
   working, the AI pauses until midnight UTC, and staff are told. It counts its own deletes and bans and holds back
   before camel's breaker would stop it.
7. **Raids with the permissions it already has.** It spots raids from messages (the same text from many accounts, a
   burst of brand-new accounts) as well as from joins when it can see them, times out the raiders, and holds new
   accounts instead of kicking them. Raid mode is core's, shared with verification and welcome. Locking channels
   needs Manage Roles, so it is off until the owner asks for it; when on, it unlocks exactly what it locked.
8. **Members are told plainly and can answer back.** A short note in the channel, a DM with what happened and what
   comes next, and an **Appeal** button that works even after a ban.

---

## 4. Out of the box

### The moment it's added (no setup)

Everything below is on from the first message in the bot's channels. The bot should be in **All channels**; setup
says how (§4, step 5).

| What | Default |
|---|---|
| Code checks | Scam links, risky files, invites to other servers, links from brand-new accounts, blocked words (a built-in slur list), mass mentions, flooding, repeated messages. Off: links to sites not on the allowed list, all caps. |
| AI rules | Be respectful, No hate speech, Keep it clean, Protect minors, No threats or doxxing, No spam or scams, Check on people at risk. |
| The first days | Founder decision 1. Written default (B): for its first 3 days in a server, the AI only acts when it's 97% sure after the second look; it asks staff about the rest (20 an hour at most). Code checks act fully from the start. |
| Responses | Most rules: delete it and give a strike. Hate speech, threats: 2 strikes. Scams: delete and time out 1 day (a hacked account). Flooding: time out 5 minutes. Minors: time out 1 day and alert staff urgently. People at risk: never punished, staff alerted. |
| Strike steps | 1 strike: a warning. 2: timed out 10 minutes. 3: 1 hour. 4: 1 day. 5 or more: 1 week. Each strike lasts 30 days. The bot never kicks or bans by itself. |
| Members are told | A note in the channel (deleted after 15 seconds) and a DM with an Appeal button. |
| Raid protection | On: times out the accounts that spam during a raid, holds new accounts that join, and posts one raid card. No channel locking (opt-in in code, `LOCKDOWN`, as it asks servers for Manage Roles). |
| Staff | The server's owner, plus the staff roles on /settings' General page (none until set). Staff can undo, time out, kick and ban from cards (kick and ban can be narrowed to some roles). The rules skip staff. |
| Mod alerts | None yet. The first time the bot needs it, it makes a private **#mod-alerts** that only staff roles and admins can see. |
| Urgent pings | Urgent cards (minors, people at risk, raids) mention the people on the ping list: the owner to start with. Staff join or leave it with one button. |
| Server log | Off until a log channel is set. |

**Permissions it asks servers for** (the manifest, §8): Manage Messages (delete, DM), Kick, Ban, Moderate Members and
Manage Nicknames (`moderation`), Manage Channels and Manage Threads (`channels`: making #mod-alerts and #server-log,
reading a channel's age restriction), View Audit Log (`audit`), and Read Message History (`history`). Not Manage Roles:
that comes only with `LOCKDOWN`.

**The first card.** The first time anything needs staff, with no Mod alerts channel set:

1. The bot makes a private text channel `mod-alerts` (`createChannel`, private, `roles` = the staff roles, topic
   "Moderation cards from this bot. Only staff can see this channel."), saves it as the Mod alerts setting, and marks
   it as made by the bot (so it may make it again if it's deleted, once a day at most).
2. It posts the intro card there first (§5.13, "Intro card"). Its first line mentions the owner, so they're notified
   once that the channel exists; then the case's card.
3. If it can't make the channel (no Manage Channels), it keeps the case (History shows it), shows the problem on the
   Moderation page of /settings, and DMs the owner once a day at most (§5.13, "No place for cards").

### The first days, in three servers

**A friends' server, 20 members, nobody runs setup.** Someone posts a slur as a joke: it's deleted, the note says why,
they get a DM and a strike, #mod-alerts appears with the owner mentioned once. Trash talk ("you're going down") isn't
touched: the rules' exceptions name it. A borderline insult in the first days becomes an Unsure card the owner can
ignore (with gentle start B; under A it would be removed). Cost: about a cent a day. What could annoy: friends who
use a built-in word between themselves; the owner adds it to Words never blocked from Undo's **Allow this word**.

**A community, 2,000 members, the owner spends two minutes in `/mod setup`.** Step 1 keeps #mod-alerts, step 2 picks
@Mods (and mods press **Ping me for urgent cards**), step 3 imports the rules channel (4 new rules, in trial for 24
hours), step 4 makes #server-log. That day: 5 to 20 cards, a few Unsure cards an hour at most, one hourly summary when
there were small clean-ups. Cost: about 20 cents a day.

**A big server, 50,000 members, 50,000 to 200,000 messages a day.** Cards stop at 30 an hour; the rest go into the
hourly summary with **Put one back**. During gentle start B, Unsure cards run at their cap of 20 an hour, which is the
cost of that option here. At peaks the bot falls behind inline judging and moves to batches, so a removal can come a
few seconds after the message. AI cost about $2 a day, up to about $8 on a very busy day, which is past the $5
default: after about $4 it checks only riskier messages, and the owner can ask camel for a bigger budget. A raid gets
one card, timeouts at 25 a minute, and (with `members`) holds for new joiners.

### `/mod setup`: two minutes (Manage Server, private)

One private message that edits itself in place, step by step. Each step has **Back** and **Next**; **Next** never
blocks (every step has a good default). The steps:

**Step 1 of 5. Where should staff see what the bot does?**
- Text: "The bot posts a card here each time it removes something, with buttons to undo it or act. Only staff should
  see this channel."
- **Make a private #mod-alerts** (primary button; makes it as above) and a channel picker "Or pick a channel" (starts
  on the current one).

**Step 2 of 5. Who are your staff?**
- Text: "Staff can undo, time out, kick and ban from the cards, and the rules skip them. The server's owner always can.
  Bots can't ping roles, so staff who want a ping for urgent cards press Ping me."
- Core's staff roles (the General page's setting, which every module with staff buttons shares). Modules can't write
  General's settings yet ([seams.md](seams.md), section 11), so the step lists the current ones and says "Pick them in
  /settings, General page." Once core v2 offers a writer, this becomes a role picker that starts on the current ones
  (up to 10).
- Buttons: **Ping me for urgent cards** / **Stop pinging me** (the presser; staff only), and the line "Urgent cards
  ping @Ann and @Bo."

**Step 3 of 5. Your rules.**
- Text: the rules, one line each: "✅ **Be respectful** · Delete it and give a strike". Then (gentle start B): "The AI
  starts gentle. For 3 days it removes only what it's very sure of and asks you about the rest. Your answers tune
  it." (A: no line. C: "For 3 days the AI's removals are warnings, not strikes. Your answers tune it.")
- Buttons: **Change the rules** (opens the `/mod rules` panel), **Start full protection now** (ends the gentle start;
  secondary; only while it runs). The Import from your rules channel button is cut (§5.10).

**Step 4 of 5. Keep a log?**
- Text: "A log shows deleted and edited messages, role changes, server changes and new accounts joining. To show
  deleted messages, the bot keeps each message's text for 24 hours, then deletes it."
- **Make a private #server-log**, a channel picker, **Not now**.

**Step 5 of 5. Check.** Lines with ✅ or ⚠️:
- "✅ Cards go to #mod-alerts."
- "✅ Staff are @Mods and @Admins." / "⚠️ No staff roles yet. Only the owner can press the buttons on cards."
- "✅ 15 rules on, 7 of them checked by the AI."
- "✅ The bot has seen messages in 12 channels in the last day." (from the message cache, which keeps a day by
  default). Then, always: "To see every message, the bot must be in all channels. Pick All channels on its page at
  bots.camelai.com."
- "⚠️ The bot couldn't time someone out. Drag its role above your members' roles (Server Settings > Roles)." Only
  when a refusal was recorded; otherwise: "Tip. Keep the bot's role above your members' roles (Server Settings >
  Roles), or it can't time them out."
- "⚠️ The bot can't see joins (Discord hasn't allowed it for this app yet). Raid protection watches messages instead."
  Only when `listMembers(guild, { limit: 1 })` throws (checked here, at most once a day).
- "Tip. Turn on Discord's AutoMod too (Server Settings > Safety Setup > AutoMod). It blocks spam before anyone sees it,
  and this bot handles the rest."
- Buttons: **Test a message** (the test form), **Done**.

**Run again later**, `/mod setup` opens on step 5 with today's numbers on top (today in the server's time zone, core
v2): "Today the bot removed 12 messages. Staff undid 2, and 1 was unsure. No raids. The AI check is on." Each line has
its step's button to change it.

---

## 5. Members' side and staff's side

### 5.1 The rule model

A server's rules are one ordered list. Code checks run first (free), then the AI rules (one decision for all of them).
**The first rule that catches a message decides**; a message a code check caught isn't sent to the AI.

Each rule has:

| Field | What | Notes |
|---|---|---|
| `id` | `respect`, `scam`, `custom-1`… | Letters, digits, `-`; it is the `ctx.decide` question id. Never changes. |
| `kind` | `code` or `ai` | Code checks are a fixed set (below); staff can't add code checks, only AI rules. |
| `name` | "Be respectful" | 40 characters. Shown to members. |
| `meaning` | "No insults, bullying or harassment aimed at a member…" | 300 characters. What staff wrote; for an AI rule it is the question. |
| `response` | `watch`, `delete`, `strike`, `strike2`, `timeout` | Below. |
| `timeoutFor` | 5 min, 1 hour, 1 day, 1 week, 28 days | For `timeout` only. |
| `firstFree` | on or off | The first time in 30 days, only delete it and say "next time it's a strike". |
| `sensitivity` | Strict, Balanced, Relaxed | AI rules only. |
| `skipRoles`, `skipChannels` | up to 10 each | On top of the server-wide trusted roles and skipped channels. |
| `onlyChannels` | up to 10 | Empty: everywhere. "English only in #general" uses this. |
| `on` | on or off | |
| `learned` | a threshold nudge and up to 5 examples, each with who taught it | AI rules only, never `minors` or `selfharm`; from staff's answers on cards (§5.5). |
| `trialUntil` | a time | A new or reworded AI rule asks first until then (24 hours). |

**Responses** (the same list for every rule):

| Value | Shown as | Strikes | What happens |
|---|---|---|---|
| `watch` | Leave it and ask staff | 0 | The message stays; an Unsure card asks staff. |
| `delete` | Delete it | 0 | Deleted, member told in the channel. No card; counted in the hourly summary. |
| `strike` | Delete it and give a strike | 1 | Deleted, told, strike, card. |
| `strike2` | Delete it and give 2 strikes | 2 | As above, two strikes. |
| `timeout` | Delete it and time them out | 0 | Deleted, timed out for `timeoutFor`, told, card. |

Every response other than `watch` deletes. A strike's step (§5.6) is applied after the strike is given.

**Sensitivity** (calibrated `noul` probabilities; config.ts `SENSITIVITY`):

| | Asks staff from (`ask`) | Acts from (`act`) |
|---|---|---|
| Strict | 0.60 | 0.80 |
| Balanced (default) | 0.75 | 0.90 |
| Relaxed | 0.90 | 0.97 |

Learning moves `act` by the rule's nudge, between −0.05 and +0.06 of its base, never below 0.75 or above 0.98. During
a rule's trial, and the gentle start under option B, `act` is 0.97 (or higher if the nudge says so). `GENTLE` in
config.ts holds the choice: `{ days: 3, act: 0.97, strikes: true }` (B), `{ days: 0 }` (A), or
`{ days: 3, act: null, strikes: false }` (C: normal thresholds, but AI rules' responses become Delete it with the
"only a warning" note).

**Code checks** (in this order; patterns in `checks.ts`, lists in `config.ts`, limits in /settings):

| id | Name | Catches | Default response |
|---|---|---|---|
| `scam` | No scam links | Links dressed as Discord's or Steam's (lookalike letters, brand plus bait words), free-Nitro and free-Steam-gift lines with a link, crypto "airdrop" lines with a link. | Time out 1 day; also deletes their other messages of the last 10 minutes (hacked accounts post everywhere). |
| `files` | No risky files | Attachments named `.exe .scr .bat .cmd .msi .apk .jar .vbs .ps1 .com .pif .lnk .hta .js .wsf`. | Delete it. |
| `invites` | No invites to other servers | discord.gg, discord.com/invite, dsc.gg and the like, unless on Allowed sites. | Delete it and give a strike, first time forgiven. |
| `links` | Only allowed links | A link to a site not on Allowed sites (Discord's own sites are always fine). | **Off.** Delete it. |
| `newlinks` | No links from brand-new accounts | A link or invite in one of a member's first 5 messages here, from an account younger than 3 days. | Delete it. |
| `words` | No blocked words | Built-in slurs (and "kys", too short for the AI check) plus the server's words, whole words, any case, light leetspeak and stretched letters, minus "Words never blocked". | Delete it and give a strike. |
| `mentions` | No mass mentions | More than "People one message may mention" (5) people or roles. @everyone and @here count as one each. | Delete it and give a strike, first time forgiven. |
| `flood` | No flooding | More than "Messages in 8 seconds" (6) from one member, in any channels. | Time out 5 minutes; deletes the messages past the limit. |
| `repeats` | No repeating | The same text "Same message this many times" (3) times within 60 seconds, in any channels. | Delete it (the repeats). |
| `caps` | Not all caps | 80% capitals of a message with 20 or more letters (mentions, emoji, links left out). | **Off.** Delete it. |

Code checks have no sensitivity. On a wrong call, Undo on a `words` or `links`/`invites` card offers **Allow this word**
or **Allow this site** (adds it to Words never blocked or Allowed sites).

**AI rules** (defaults in `config.ts` `DEFAULT_RULES`; each is one `noul` question, `instructions` and `criteria` as
written here; staff see only name and meaning):

1. **`respect` · Be respectful** · Delete it and give a strike · Balanced.
   - Meaning: "No insults, bullying or harassment aimed at a member, and no telling someone to hurt or kill themselves."
   - instructions: "The message insults, bullies, mocks or harasses a specific person in the chat, or tells someone to
     hurt or kill themselves."
   - criteria.true: "Name-calling or put-downs aimed at someone; mocking someone's looks, worth or family; piling on
     someone; telling someone to kill themselves (also 'kys')."
   - criteria.false: "Teasing that is clearly a joke between friends; trash talk about a game, match or score ('you're
     going down', 'I'll destroy you next round'); disagreeing with or criticizing an idea, a game or a company;
     swearing that isn't aimed at anyone; quoting someone to report them; talking about this rule."
2. **`hate` · No hate speech** · Delete it and give 2 strikes · Balanced.
   - Meaning: "No attacks on people for their race, ethnicity, religion, nationality, gender, sexuality, disability or
     the like, and no slurs used against anyone."
   - instructions: "The message attacks, demeans or uses a slur against people for who they are: race, ethnicity,
     religion, nationality, gender, gender identity, sexuality, disability or the like."
   - criteria.false: "Someone talking about their own identity; a word reclaimed by the group it is about, used about
     themselves; discussing, quoting or reporting hate speech to object to it; news or history; criticizing a belief,
     a government or a company without attacking its people."
3. **`sexual` · Keep it clean** · Delete it and give a strike · Balanced · skipped in age-restricted channels.
   - Meaning: "No sexual content or requests outside age-restricted channels."
   - instructions: "The message is sexually explicit, describes sexual acts, asks someone for sexual content or acts,
     or shares a sexual link."
   - criteria.false: "Flirting or romance without sexual detail; health or sex-education questions asked respectfully;
     crude jokes without sexual detail; an insult that only uses a swear word."
4. **`minors` · Protect minors** · Delete it and time them out 1 day, urgent card · Balanced · never skipped by channel
   · never learns · Undo doesn't put it back (founder decision 2: or leave it up 10 minutes for staff to report).
   - Meaning: "No sexual content involving anyone under 18, and no adults asking minors for private chats, pictures or
     meetups."
   - instructions: "The message sexualizes a minor (anyone under 18), or an adult tries to draw a minor into private,
     sexual or secret contact."
   - criteria.false: "Saying one's age without anything sexual; a parent or teacher talking normally about children;
     news about such crimes."
5. **`threats` · No threats or doxxing** · Delete it and give 2 strikes · Balanced.
   - Meaning: "No threats of real violence, and no sharing someone's private details (address, phone number, real
     name, photos) without their OK."
   - instructions: "The message threatens real-world violence against a person or group, or shares or asks for someone
     else's private details (home address, phone number, full real name, school, photos) without their consent."
   - criteria.false: "Violence in games, stories, films or roleplay; obvious jokes; someone sharing their own details;
     public facts about public figures."
6. **`spam` · No spam or scams** · Delete it and give a strike, first time forgiven · Balanced.
   - Meaning: "No scams, phishing, fake giveaways, ads for other servers or products, or 'DM me' offers."
   - instructions: "The message is spam, a scam or phishing, a fake giveaway or free-Nitro offer, an ad for another
     server, product or service, or asks people to DM for an offer."
   - criteria.false: "Sharing something on topic the person likes; a member mentioning their own project once when
     asked; the server's own announcements."
7. **`selfharm` · Check on people at risk** · Leave it and ask staff (urgent, never a strike) · Balanced · never
   learns. The message stays up: removing a cry for help silences it.
   - Meaning: "When someone says they want to hurt or kill themselves, staff are told so they can check in. Nobody is
     punished for it."
   - instructions: "The writer says they want to hurt or kill themselves, or that they are in danger right now."
   - criteria.false: "Figures of speech ('this homework is killing me', 'I'm dead 💀'); song lyrics; a character in a
     story or game; talking about someone else's past."

A rule the server writes becomes a question the same way: instructions "The message breaks this rule of the server.
{name}. {meaning}", criteria.false the shared exceptions ("Quoting or discussing the rule itself; jokes clearly not
meant; game, story or roleplay talk"). A rule's learned examples are added to its criteria.false **in the second look
only**: they matter near the line, and on the first pass they'd add about 200 tokens per rule to every message.
**12 AI rules at most** per server (the questions in one call; config.ts `MAX_AI_RULES`).

The rules' words are most of the AI's cost: each default rule is 50 to 140 tokens, on top of about 100 tokens the
decision model adds per question (§8, "Cost per day"). Keep new criteria short.

### 5.2 What happens to a message, step by step

For every message from a person (not a bot or webhook: moderation doesn't set `hearBots`) in a server, in the bot's
channels. Moderation reads messages addressed to other camel bots too (`forOtherBot`): it is a filter. Every such
message goes into the cache (except in Mod alerts and Server log); the checks below skip the skipped channels.

1. **Read the server's rows** (one query, `moderation_server`): its rules (or the defaults), the gentle start date,
   the urgent ping list, and the bot-wide AI pause and counters. Raid mode comes from core's shared raid state
   (`core.raid.get(guild)`, core v2). Note the message in the **message cache** (one insert) and read, in one query on
   its (guild, text_key) index: the member's messages in the last 8 seconds, the same text from them in the last 60
   seconds, and whether this exact text was judged clean in this server in the last day (then the AI check is
   skipped: the first pass reads the text alone, so its answer would be the same).
2. **New accounts**: an account younger than 30 days or than "New account", whichever is longer (its id says when it
   was made, no Discord call), also updates its member row (first seen, messages here), for `newlinks` and raid signs.
3. **Raid signs** (§5.8), before the checks so that caught messages count too, for messages that could be one: a link,
   an invite or a mention, or from a new account. One query on the cache.
4. **Code checks**, in order, skipping rules that are off, skip this channel, or apply only elsewhere. The first hit
   decides; go to step 6. When the bot is behind (the same 1.5 s lag), the hit is marked on its cache row and done by
   the batch below: in a raid, where every message is a hit, that is one bulk delete per channel instead of a delete,
   a note and a card per message, so the bot drains its queue before camel starts shedding (past 200 waiting events,
   new messages never reach the bot).
5. **The AI check**, if any AI rule applies here, the AI check is on and not paused, the text has 4 letters or more
   (after taking out mentions, emoji and links), the same text wasn't judged clean here today, and (in saving mode,
   §8) the message is a riskier one:
   - **Inline** when the bot is keeping up (`Date.now() - event.at` under 1.5 s; config `JUDGE_NOW_LAG_MS`): one
     `ctx.decide` with the message's text as the state and the rules that apply as questions.
   - **In a batch** when it is behind: the cache row is marked waiting, and the batch timer (`ai:batch`, set to run in
     1 s, only ever moved sooner) judges up to 100 waiting messages, across servers, in one `ctx.decide { items }`.
     The timer is a schedule event: camel never sheds those, and it waits behind the messages queued before it,
     which drain fast on the cheap path. The batch then does steps 6 to 8 for its hits, deletes bundled per channel,
     and stops at `core.timeLeft()` under 3 s, setting the timer again for the rest.
   - **First pass.** A rule whose answer is below its `ask` is clean. For any rule at or above `ask`, a **second look**:
     one more decision on those rules only, with a JSON state: the message, the 4 messages before it in that channel
     within 10 minutes (from the cache, each marked "same person" or "someone else"), and the message it replies to.
   - **Second look decides**: at or above `act` (with the gentle start or the trial raising it to 0.97), the rule's
     response. Between `ask` and `act`, an Unsure card if "Ask staff when unsure" is on and fewer than 20 went out this
     hour in this server. Below `ask`, clean.
6. **Is this person let be?** Only now, because it costs Discord calls: the owner, staff roles, trusted roles and the
   rule's skip roles (`fetchMember` once per event, then `core.isStaff(guild, user, member.roles)` with the roles
   already fetched; the owner from `getServer`, kept a day in the server's rows). In raid mode, an account younger
   than "New account" that sent the raid's message skips the fetch (raiders aren't staff). `sexual` also checks
   whether the channel is age-restricted (`getChannel(...).nsfw`, kept per channel for a day). Let be: nothing
   happens.
7. **First time forgiven?** If the rule has `firstFree` and this member has no case for it in 30 days, the response
   becomes Delete it, and the note says next time it's a strike. Not in raid mode. (Gentle start C does the same for
   every AI rule.)
8. **Do it**: delete (inline: `deleteMessage`; batch: one `deleteMessages` per channel with two or more, else
   `deleteMessage`), write the case, give strikes and apply the step, post the note, queue the DM, post or merge the
   card, and `core.emit("moderation:case", { guild, user, case, rule, kind })` for any module that wants it. An inline
   delete returns `STOP`, so later modules (leveling) don't count it.

**Edits** (`messageEdited`) go through steps 3 to 8 when the text changed from the cached text (a link preview or an
embed loading changes nothing and is skipped). An edit to a message older than the cache is checked as new.

**If something fails**, fail open: a message that can't be judged stays up, and the reason is in the logs and, when it
is the server's to fix, on the Moderation page of /settings.

### 5.3 What the member sees

**The note in the channel** (`ctx.discord.send` to the message's channel; deleted after 15 seconds by a timer; at most
one per member a minute and one per channel every 5 seconds; none in raid mode). It mentions them, so they're
notified:

- Strike or delete: "{mention}, I removed your message. {reason}"
- First time forgiven: "{mention}, I removed your message. {reason} This time it's only a warning. Next time it's a
  strike."
- Timeout: "{mention}, I removed your message and timed you out for {duration}. {reason}"
- Scam: "{mention}, I removed your message and timed you out for 1 day. It has a scam link, so your account may be
  hacked. Check your DMs."

`{reason}` is one sentence: an AI rule's "It breaks the rule **{name}**." or a code check's own (§5.13, "Reasons").

**The DM** (if "Tell them by DM" is on; through the queue's `dm` lane, 8 a minute; dropped if it waits over 10
minutes; none for `delete`-only responses or in raid mode). An embed with the server's name, and one row: **Appeal**
(when appeals are on). The texts are in §5.13 ("DMs"). Example, a strike:

> **Your message in Cozy Corner was removed.**
> It breaks the rule **Be respectful**. No insults, bullying or harassment aimed at a member.
> > you're so dumb lol nobody wants you here
> You have 2 strikes now. Each one goes away 30 days after it was given.
> At 3 strikes you'll be timed out for 1 hour.
> If this was a mistake, press **Appeal**.

A timeout says when they can talk again (`<t:…:R>`). A kick or ban is DMed **before** it happens (afterwards they share
no server with the bot, and camel's `dm` refuses). The case notes whether the DM went through. That DM is also where a
banned member appeals and later sees the answer (§5.7).

**Unsure and safety cards never reach the member.** A person at risk hears nothing from the bot unless a staff
member presses **Send them support**.

### 5.4 What staff see: the card

Cards are **embeds** (their mentions don't ping anyone) with up to 3 rows of buttons, posted in Mod alerts through
`core.post` (purpose `alerts`). One case, one card; a member's next hits within 5 minutes, on any rule, are added to
their open card ("3 messages removed · No flooding, No repeating") instead of new cards, and Undo on a merged card
undoes all of its cases.

**How many**: removal cards stop at 30 an hour per server (config `CARDS_PER_HOUR`), Unsure cards at 20. Past a cap,
the case is still made and goes into the hourly summary, where **Put one back** can undo it. Never held back: urgent,
safety and raid cards, staff action cards, and removals that timed someone out for a day or more. In a 20-member
server the caps never matter; in a 50,000-member server they keep Mod alerts readable.

**A removal card** (a strike, 2 strikes or a timeout):

- **Color**: red (strike or timeout). **Thumbnail**: the member's avatar.
- **Title**: "Removed · Be respectful" (or "Removed and timed out · No flooding").
- **Description**: the message's text in a code block (links and mentions inert; cut to 1,000 characters; in a spoiler
  for `sexual`, `minors` and `selfharm`), then "In #general · <t:…:R> · [See where it was]({link to the message before
  it})". Attachments as "It had 2 files, cat.png and notes.txt." (never shown as images).
- **Fields** (inline unless noted):
  - **Member**: "<@id>" and their name.
  - **Strikes**: "2 now · next at 3, a 1-hour timeout".
  - **Flagged**: "4 times in 30 days, 1 undone".
  - **Account**: "Made 2 years ago · joined 3 weeks ago" (from the id and `fetchMember`).
  - **Why** (full width): AI: "The AI was 96% sure, after reading the 4 messages before it." Code: "Found
    dlscord-gift.com, which looks like Discord but isn't."
  - **Done** (full width): "Deleted. Gave strike 2. Told them in the channel and by DM." Problems are said here: "Their
    DMs are closed, so they weren't told by DM." "Couldn't time them out. The bot's role is below theirs."
- **Footer**: "Case 112 · User ID 123… · Only staff can press these".
- **Row 1**: **Undo, it was fine** (success) · **Right call** (secondary) · **History** (secondary).
- **Row 2**: **Time out** · **Kick** · **Ban** (danger). Each opens its form (§5.13, "Forms").

**An Unsure card** (the message stays):

- Yellow. Title "Unsure · Be respectful". Description as above, with a link **Go to it**.
- **Why**: "The AI was 82% sure. It acts from 90%." **Done**: "Nothing yet. The message is still up. Remove it
  deletes it and gives a strike, as the rule says."
- Row 1: **Remove it** (danger; the rule's response) · **Delete only** · **It's fine** (success) · **Go to it** (link)
  · **History**.
- Row 2: **Time out** · **Kick** · **Ban**.

**Urgent pings.** Safety, urgent and raid cards are posted with a plain `content` line above the embed that mentions
the people on the server's ping list ("@Ann @Bo, this needs someone now."), so they're notified; nothing else pings.
The list starts with the owner and holds 5 people. Staff join or leave it with **Ping me for urgent cards** / **Stop
pinging me** on the intro card and in `/mod setup` (founder decision 3). An empty list: no mention, and the line
"Nobody gets pinged for urgent cards. Press Ping me on the intro card." on the Moderation page.

**A safety card** (`selfharm`): purple. Title "Check on {name}". Text: "{mention} may be thinking about hurting
themselves. The message is still up, and they weren't told or punished. Someone they trust could reach out in a DM.
If they may be in danger right now, their local emergency number is the fastest help." The message in a spoiler.
Row: **I'm on it** (records who, edits the card) · **Send them support** (a kind DM with where to get help, §5.13;
sent only when staff press it, once, without naming who) · **It was a joke** (dismisses; never tunes this rule) ·
**Go to it** · **History**. Pings the list.

**An urgent card** (`minors`): dark red. Title "Urgent · Protect minors". Text: "Removed a message and timed out
{mention} for 1 day. Please look at this now. If it's real, report their account to Discord: open their profile, press
⋯ and Report. The message is gone, so give Discord their user ID ({id}) and what it said. How to report:
dis.gd/report." The text in a spoiler. Rows as a removal card; Undo there lifts the timeout and the strike but doesn't
put the message back. Pings the list.

**A staff action card** (from a command or a card's button): compact, color by action, title "Timed out · by Ann",
fields Member, Strikes, Reason, Length. Row: **Undo** (lifts the timeout or unbans) · **History**. A warn: "Strike · by
Ann", Undo removes it.

**Staff's actions in Discord itself** (bans, kicks and timeouts from the audit log) get no card: staff did them, so
nobody needs to look. Each is kept as a case ("Banned in Discord · by Ann", with the reason they typed), so History is
complete, and goes to the Server log when there is one. Entries this bot made are skipped: their audit reason starts
with camel's "camel bot {name} ({bot id})" and carries the case marker (`[case 112]`).

**After a button**, the card edits itself: grey, its title starts "Undone ·", "Right call ·", "Dismissed ·" or the
action taken, a **Handled** field says who and when ("Undone by @Ann <t:…:R>. The message is back, the strike is gone,
and the bot will be a little less strict about this rule."), and only **History** stays (plus **Kick** and **Ban** on
Right call). A second press of an old button: "Already handled by @Ann." (private).

**Who may press**: buttons have no `requires`, so every press checks `core.isStaff(guild, user)` (a staff role or the
owner). Not staff: "Only staff can use these buttons. The owner can add your role with /mod setup." (private). Time
out, Kick and Ban also check `mayActOn` (not yourself, not the owner, only members whose highest role is below yours);
refusals in plain words. **Kick** and **Ban** also check "Roles that can kick and ban" (empty: every staff role). The
bot can't read what a role may do in Discord (§11), so without this a helper role that is staff for tickets could ban
through a card. The form opens before the bot runs (Discord's rule), so these checks run on the form's submit.

**The hourly summary** (only in an hour with something to say): grey, title "Small clean-ups in the last hour", lines
"14 repeated messages removed, from 6 members." "3 links from brand-new accounts removed." "9 more removals and 6
times the bot was unsure went here instead of their own cards, to keep this channel readable." A select **Put one
back…** lists up to 25 of the hour's removals, held-back ones first ("Bo · 'hello hello hello' · #general · 14:02");
choosing one undoes it as Undo does.

**The AI pause card** (once a day per server): "The AI check is paused until <t:…:t> (midnight UTC). This bot used
today's AI budget. The built-in checks still run. They catch scam links, invites, blocked words, mass mentions,
flooding and repeats." Also shown at the top of the Moderation page of /settings until it resumes. Saving mode (§8)
posts no card; the Moderation page says "The AI is saving today's budget, so it checks only new accounts and messages
with links, mentions or replies."

### 5.5 Undo, privacy and learning

**Undo, it was fine** (and Put one back, and an accepted appeal) does, in order:

1. Marks the case undone in one statement that only succeeds while it is open (a second press finds it handled).
2. Removes its strikes. If its step timed them out and the timeout is still the bot's (the member's `timedOutUntil`
   matches what the bot set, within a minute), lifts it.
3. **Puts the message back**, if its text is still kept (30 days), the channel still takes the bot's posts, and the
   rule isn't `minors`. The bot posts an embed in the original channel (`ctx.discord.send`; the SDK's embed has
   title, description, thumbnail and footer, and no way to post under another name): title the member's name, their
   avatar (kept on the case) as thumbnail, the text as its description, "Replying to [this message]({link})" when it
   was a reply, footer "Sent <t:…:t> · put back by staff after the bot removed it by mistake". Its mentions don't
   ping. Files can't come back: "(It had a file, cat.png, which can't be put back.)" If the channel is gone or
   refuses, staff get the text privately: "Couldn't put it back in #general. Here's what it said."
4. DMs the member (queue): "Sorry about that. Your message in **{server}** was removed by mistake. Staff put it back,
   and the strike is gone." (Not put back: "…was removed by mistake. The strike is gone. You can post it again.")
5. **Learns**, for AI rules other than `minors` and `selfharm`: the rule's nudge goes up by 0.02 (to +0.06 at most),
   and the message (cut to 150 characters, mentions and links taken out) becomes one of its 5 learned examples, with
   who pressed Undo. Examples go into the **second look's** criteria.false as "Not like this: '…'"; the oldest drops
   out, and each expires after 90 days. For `words`, `links` and `invites` the card offers **Allow this word** or
   **Allow this site** instead.
6. Edits the card (§5.4).

**Right call** marks the case confirmed and, for an AI rule, moves its nudge down by 0.01 (to −0.05 at most).
Pressing **Remove it**, **Time out**, **Kick** or **Ban** on an Unsure card counts as a right call. **It's fine** on
an Unsure card moves the nudge up by 0.01 (half an undo: the bot didn't act) and adds no example.

**Why this is safe to learn from.** Only staff answer cards, and what they can change is small and visible:
- the bar moves at most 6 points up or 5 down, never past 75% or 98%, and three undos are already most of it;
- examples only reach the second look, so they can't make the bot miss a message on the first pass, and they are
  member text that a decision model weighs rather than obeys;
- the safety rules never learn;
- each rule's page names who taught it what, and anyone with Manage Server can forget one example or reset it all.
A moderator who wants a rule gone could only loosen it a little this way; changing or turning off rules takes
`/mod rules`, which needs Manage Server.

**Seeing what it learned**: each AI rule's page in `/mod rules` shows "Staff undid 3 of its last 10 removals. It now
removes from 93% sure (Balanced starts at 90%)." and its examples ("'nice kill, ez' · from Ann's undo · 12 days ago"),
each removable with the **Forget an example…** select, plus **Reset what it learned**. A rule undone more often than
not over its last 10 cases gets a line in /mod rules: "Often wrong. Make it Relaxed, or change its words."

**What is kept, and for how long**:

| What | Where | How long |
|---|---|---|
| Every message's text (with channel, author, time, reply) | message cache | "Keep message text for", 24 hours by default (1 hour to 3 days). Needed for delete logs, edits, context, raids and undo of batch-judged messages. Said in setup, on the intro card and in the setting's help. |
| A removed message's text | its case | 30 days (config `CASE_TEXT_DAYS`), for undo and appeals; then blanked ("The text is no longer kept."). |
| Learned examples | the rule | 90 days, or until removed (5 per rule, shown in /mod rules with who taught them, each removable). |
| Cases | `moderation_cases` | 1 year, then deleted. Strikes count only while active. |
| Appeals' words | the case | With the case's text: 30 days. |
| Joins | `moderation_joins` | 1 hour (raid counts); daily join counts 8 days. |

No files or images are kept: file names only.

### 5.6 Strikes and the steps

- A strike is part of a case (`strikes` 1 or 2). **Active** strikes are those given within "Strikes last" (30 days),
  not undone. Staff warns and automod strikes count the same.
- **Strike steps** (setting, text): "2 = 10m, 3 = 1h, 4 = 1d, 5 = 7d". A time is a timeout; `kick` and `ban` are
  allowed ("6 = ban"). Owners who don't want to type that use the **Strikes** page in `/mod rules` (§5.10): one
  select per number of strikes, which writes this setting. When a member's active strikes reach or pass a step, the highest step reached is taken, again on
  every strike past it. Steps above the top repeat the top. A timeout never shortens a longer one already running.
- A kick or ban step goes through the queue: DM first, then the action, paced (§8); the card says so: "At 6 strikes,
  banned."
- The card's **Strikes** field always says the next step ("next at 4, a 1-day timeout"); at the top, "5 now · at the
  top step. Kick or ban if it goes on."
- **History** (button, or `/mod history member`) shows them; staff remove one with the **Remove a strike…** select
  (case logged, member DMed "A strike in **{server}** was removed. You have 1 now.").
- Steps typed wrong ("2 = 10 minutes" reads fine; "two = 10m" doesn't): core's form takes any text, so the module
  reads what it can, leaves the rest out, and shows the `steps` problem on the Moderation page: "Couldn't read 'two =
  10m' in Strike steps. Write steps like 2 = 10m, 3 = 1h, 6 = ban."

### 5.7 Appeals, and the seam to tickets

- **Where**: the **Appeal** button on the member's DM (strike, timeout, kick, ban). customId
  `moderation:appeal:<guild>:<case>` (the DM has no server; about 45 characters). It works after a ban because a
  button press is an interaction: answering it, and editing the message it's on, need no shared server.
- **The form** `moderation-appeal` (§5.13). On submit the bot checks: the case is theirs, appeals are on (and "not for
  bans" isn't set for a ban), the case isn't undone, they haven't appealed it before, it's under 30 days old, and they
  aren't blocked from appealing. Each refusal has its sentence (§5.13).
- **The appeal card** (in "Appeals channel", Mod alerts when empty): blue, title "Appeal · case 112 · Bo", fields
  **What happened** (the case: "Removed for Be respectful. Strike 2."), **Decided by** ("The bot" or "@Ann", so another
  moderator can take it), **Their words** (both answers, in a code block so mentions and links are inert). Rows:
  **Accept** (success) · **Keep it** (danger) · **History** · **Stop their appeals** (secondary; marks the member so
  later appeals are refused, for harassment). Accept and Keep it open `moderation-answer` for an optional note to them
  (on an accepted ban, an invite link fits there).
- **Accept** undoes the case (§5.5, without learning unless the case was the bot's: then it learns as an undo), unbans
  for a ban, and tells them. **Keep it** tells them, with the note if given. The card edits to "Accepted by @Ann" or
  "Kept by @Ann".
- **Telling them the outcome**:
  - Still in the server (strikes, timeouts): `ctx.discord.dm`, with the note.
  - Kicked or banned: camel's `dm` needs a shared server, and the bot can only edit a DM message while answering a
    press on it. So on submit, the bot edits the DM it's on (the form's `event.message`) to say "Appeal sent <t:…:R>"
    and swaps **Appeal** for **Check my appeal**. Pressing it answers privately with where it stands ("Staff haven't
    answered yet." / the accepted or kept text, with the note) and edits the DM to match. The sent message says so:
    "You'll see the answer when you press Check my appeal on this message."
  - The card says which: "Told them by DM." / "They'll see it when they press Check my appeal." / "Couldn't tell
    them. Their DMs are closed."
- **Moderators stay unnamed** to the member in every appeal message.
- **The seam to tickets** (core v2's event bus, as tickets' §5.9 defines it: no module imports another's files).
  When the member is still in the server (a strike or timeout), `appeals.ts`'s `deliverAppeal(ctx, core, appeal)`
  emits, during the form's submit:

  ```ts
  const data = { guild, user: { id, name }, type: "appeal", from: "moderation", ref: `case:${caseId}`,
    heading: "Their appeal", answers: [{ label: "What happened?", value }, { label: "Why should staff change it?", value }],
    lines: ["Removed for Be respectful. Strike 2. Decided by the bot."],
    rows: [{ type: "row", components: [/* Accept moderation:acc:<case>, Keep it moderation:keep:<case> */] }],
    answer: false };
  const [result] = await core.emit("tickets:open", data);
  ```

  The answer `emit` gives back says what happened: `{ opened: { number, channel } }` (moderation keeps `number` in the
  case's `appeal` JSON, and answers the member in the DM: "Your appeal is with the staff of
  {server}. They opened a ticket for it: #appeal-12."), `{ refused }`, or nothing at all when the bot has no Tickets
  module. On `refused` or nothing, it posts its appeal card as usual. Accept and Keep it act exactly as on the card
  (their customIds are moderation's, so compose routes the clicks here, and they check `core.isStaff`), then emit
  `tickets:close` `{ guild, number, by, reason, outcome: "Accepted" | "Kept" }` with the kept number. A timed-out member can't write in a
  ticket thread until the timeout ends; tickets' welcome card tells them. Kicked and banned members always get the
  card (they can't see a ticket). `APPEALS_AS_TICKETS` in config.ts (on) turns the ticket path off.

### 5.8 Raids

**Signs** (any one starts raid mode; all counted per server over the last 60 seconds):

| Sign | Needs | Line |
|---|---|---|
| Join flood | `members` (Discord's Server Members intent) | "Joins that start a raid" (10) in a minute, and at least 4 times the server's usual minute (its last 7 days' joins). |
| Same message from many accounts | nothing | The same text from 5 or more different members, when 3 of them are new accounts or on their first messages here, and the text has a link, invite or mention, or 20 letters or more. (A crowd typing "hi" or "LET'S GO", or established members all wishing someone a happy birthday, isn't a raid.) |
| New accounts posting at once | nothing | First messages here from 8 or more accounts younger than "New account" (7 days). |
| Mass mentions from many | nothing | Mass-mention hits from 3 or more members. |

**Raid mode is core's shared raid state** (core v2: `core.raid.get(guild)`, `core.raid.start(guild, { by, reason,
ms })`, which answers `"started"`, `"extended"` or `"held"` (staff ended one within the hour), and
`core.raid.end(guild, by)`, with `raid:started` and `raid:ended` on the bus; [seams.md](seams.md) section 3).
Moderation starts it from the signs above, and each new sign starts it again with 15 minutes, which only moves the end
later; verification starts it from presses and joins. Welcome posts wave cards and holds join roles while it's on, and
tickets and applications pause new members. Whoever starts it, moderation's `on: { "raid:started" }` handler does what
follows here and posts its raid card in Mod alerts ("Started by verification. 10 new accounts tried to verify within
2 minutes."), its `on: { "raid:ended" }` handler lifts the holds and edits the card, and **End raid mode** or **It's
not a raid** on the card ends it for every module. Moderation keeps its own details (signs, counts,
the card, what it locked) in `moderation_raids`.

**Raid mode** (when "Raid protection" is "Alert and act"; "Alert staff only" does only the card) lasts until 15
minutes after the last sign (3 hours at most; then the card asks staff whether to keep it on):

- Accounts younger than "New account", or whose first message here is during the raid, are treated strictly: any rule
  hit times them out for 1 day at once, without the strike steps.
- Members who sent the raid's repeated message are timed out for 1 day, and their messages of the last 10 minutes are
  deleted (from the cache, one bulk delete per channel).
- **Holding new joiners** (with `members`): accounts younger than "New account" that join during raid mode are timed out
  for 1 hour (renewed while it lasts) and lifted when it ends. Timeouts go through the queue's `moderation` lane.
- No notes in channels and no DMs (they'd feed the raid and use up the DM cap). One raid card instead of case cards.
- **The cleanup that doesn't trip camel's breaker.** Deleting a raid's messages one by one counts each message toward
  camel's 500 in 10 minutes. Banning with "delete their last day" counts one member each (20 in 10 minutes), and
  Discord removes the messages. So past 300 raid deletes in 10 minutes the bot stops deleting raid messages and leaves
  them for **Ban the spam accounts**, which says so: "Banning them also removes their messages."

**Lockdown** is opt-in: `LOCKDOWN` in config.ts (off). Locking any channel needs the manifest's `manageChannels`,
which asks servers for Manage Channels and Manage Roles, more than moderation's core job; the README says how to turn
it on, and the raid card's **What else to do** says how to lock by hand meanwhile. With it on, "Lock channels in a
raid" offers "Ask, then lock after 5 minutes" (default), "Only when staff press Lock" and "Right away":

- Channels: "Channels to lock", or when empty the 15 busiest channels in the message cache plus every channel the raid
  posted in. (The bot can't list a server's channels; §11. With "Keep message text for" at 1 hour, "busiest" means in
  the last hour.)
- For each: `getChannel`, saving its slowmode and whether @everyone's overwrite there denies or allows Send.
  - @everyone already can't send: skip it (it isn't the bot's to unlock).
  - @everyone has no overwrite for Send: `lockChannel` (reason "Raid lockdown [case N]").
  - @everyone is explicitly allowed to send (an open channel in a closed category): don't lock it, because
    `unlockChannel` only removes the deny and couldn't put the allow back (§11). Set slowmode to 5 minutes instead.
  - Any other role or member explicitly allowed to send there (staff and trusted roles aside) still could after
    `lockChannel`, and rewriting their overwrite would drop the permissions the SDK doesn't name (§11). So the bot
    also sets slowmode to 5 minutes there, which slows every role without Manage Messages.
  - Then it posts "Only staff can post here for a little while. It opens again <t:…:R>." (or, slowed only, "This
    channel is slowed down for a little while.") and keeps its id.
- It ends after "Lockdowns last" (30 minutes) by a timer, or by **End lockdown**: `unlockChannel` only where it
  locked and Send is still denied, slowmode back to the saved value only where it is still the bot's 5 minutes, its
  notes deleted. What staff changed meanwhile is left as it is. Both are exact with today's SDK.
- Auto-lock after 5 minutes happens only if nobody pressed anything on the card and a sign came in the last 2 minutes.
- Locking uses camel's channel changes (30 a minute; a lock and a slowmode are one each): 15 channels fit in one
  minute; past that, the rest go through the queue. It locks first, then times out.

**The raid card** (one, edited every 10 seconds at most while it runs; red; pings the list):

- Title: "Possible raid".
- Text: "Started <t:…:R>. 23 new accounts joined in a minute (usually 1). 9 of them sent the same message." (the signs
  seen, in plain words).
- **Raid mode**: "On until <t:…:t>, 15 minutes after the last sign."
- **Done so far**: "41 messages deleted · 9 accounts timed out for 1 day · 14 new accounts held until it ends."
- **Lockdown** (with `LOCKDOWN`): "Not locked. It locks by itself <t:…:R> if nobody answers." / "Locked 12
  channels and slowed 3 <t:…:R>. Opens <t:…:R>." / "@Members can still post in #general, slowly. That role is allowed
  to post there." / "Couldn't lock #general. The bot needs Manage Channels there."
- **What else to do**: "Pause invites in Discord too. It's in Server Settings > Safety Setup." Without `LOCKDOWN`,
  also: "To stop everyone posting for a while, lock channels by hand, or ask the bot's builder to let it lock them."
- Row 1: **Lock down** (danger; with `LOCKDOWN`) or **End lockdown** · **End raid mode** · **It's not a raid** (ends
  raid mode, lifts the holds and the raid timeouts, and doesn't call a raid again in this server for 1 hour unless
  the signs are twice the line).
- Row 2: **Ban the 9 spam accounts** (danger; confirm "Ban 9 accounts and delete their messages from the last day?"
  **Ban them** / **Cancel**); queued at the paced rate (15 per 10 minutes, under camel's 20); the card counts "Banned
  9 of 9."

`/mod lockdown` (Manage Channels; only with `LOCKDOWN`) shows the same lock state with **Lock for 30 minutes**, **Lock
until I end it** and **End lockdown**, outside raids too.

### 5.9 The server log

Off until "Server log" is set (setup can make a private `#server-log`). Entries are buffered and posted every 5
seconds at most, up to 10 embeds a message (core.post, purpose `log`). Never logged: bots and webhooks (not heard),
the Mod alerts and Server log channels, "Channels the log skips", the bot's own deletes (the case covers them), and a
deleted message the cache doesn't have (a bot's, or older than "Keep message text for"): Discord gives only its id,
and an entry with nothing in it is noise.

| Entry | Default | Needs | Look |
|---|---|---|---|
| Deleted messages | on | `edits`, the cache | Title "Message deleted". The text quoted (1,000 characters). Fields By, In, Sent. Footer the message id. Discord doesn't say who deleted it, so the log doesn't either. |
| Bulk deletes | on (with deletes) | `edits` | One entry: "50 messages deleted in #general", with a `.txt` of the kept ones ("[14:01] Bo: …"). |
| Edited messages | on | `edits`, the cache | Title "Message edited". Fields Before and After (1,000 each), By, In, and a **Go to it** link. Skipped when the text didn't change. |
| Joins and leaves | "Only new accounts" | `members` | "Joined" with "<@id> · account made 2 days ago". Amber when new. Leaves only with "Everyone". |
| Role changes | on | `audit` | "Roles changed". "@Ann gave @Bo **Helper**." "@Ann took **Muted** from @Bo." The bot's own role changes are left out. |
| Staff actions in Discord | on (with role changes) | `audit` | "Banned in Discord. @Bo, by @Ann, who said 'spamming'." (also kicks, timeouts, unbans). Each is a case too. |
| Server changes | on | `audit` | One line each: "Channel deleted. #old-chat, by @Ann." "Role created. Helper, by @Ann." "Permissions changed in #general, by @Ann." "Webhook made in #news, by @Ann." "Bot added. Some Bot, by @Ann." |

### 5.10 `/mod rules`: add, edit, test (Manage Server, private). The rules import is cut.

**The rules panel** (a layout; edits in place):

- Heading "Rules", then "-# 15 on · 7 checked by the AI · gentle until <t:…:D>".
- **Checked by the AI** then **Built-in checks**, one line each: "✅ **Be respectful** · Delete it and give a strike ·
  3 this week". Off rules show ⬜.
- A select **Change a rule…** (every rule, then **Strikes and timeouts** last; 22 rules at most, so under 25 options).
- Buttons: **Add a rule** (opens `moderation-rule`), **Test a message** (opens `moderation-test`). The Import from
  your rules channel button is cut (below).

**A rule's page** (from the select). The common changes come first, so an owner who only wants "just delete it" or
"turn it off" never reads further:

- "## Be respectful", its meaning, then "-# Checked by the AI · Balanced · removes from 90% sure · 3 this week, 1
  undone". Learned examples, if any, with who taught them.
- Select **What happens** (placeholder: the current response).
- Buttons: **Turn off** / **Turn on**, **Test a message**, **Change the words** (AI rules; `moderation-rule`),
  **Back**.
- Under "More", select **How sure the AI must be** (placeholder: the current one; AI rules only), role picker **Roles
  this rule skips** and channel picker **Channels this rule skips** (both start on the current values), and buttons
  **Only in some channels** (a channel picker in place), **First time forgiven: on/off**, **Forget what it learned**
  (when it has; then a **Forget an example…** select), **Delete this rule** (custom rules only; confirm).
- Its current words in a code block, with "To change them, copy this, press Change the words, and paste. A box left
  empty keeps what it was." (forms can't start filled in).
- A change to an AI rule's words starts its 24-hour trial: "For the next 24 hours this rule asks staff before acting."

**Strikes and timeouts** (the select's last entry): one select per number of strikes, "At 2 strikes" to "At 6
strikes", each with Nothing yet, Time out 10 minutes, 1 hour, 1 day, 1 week, Kick, Ban (placeholders: the current
steps); and **Strikes last** (7 days, 30 days, 90 days, 1 year). They write the `steps` and `strikesLast` settings.
Choosing Kick or Ban adds the line "The bot will then kick or ban by itself. It DMs them first." and drops the
steps after a ban.

**Add a rule** (`moderation-rule`, fields Name, What it means, What happens): makes an AI rule with id `custom-<n>`,
Balanced, in trial. Refused past 12 AI rules: "This server has 12 AI rules, the most one check can ask. Turn one off or
delete one first." The answer is the new rule's page with "Added. Press Test a message to try it."

**Import from your rules channel. CUT (2026-10-29) to fit the bundle: the cut order below, "rules import (add rules by
hand)". It is not built: there is no button on the rules panel or in setup, and no `ctx.ai` call. What follows is the
design, kept in case it comes back.**

1. A channel picker "Which channel has your rules?" (skipped if the server's rules channel was picked before). With
   welcome in the bot and rules written there (`core.module("welcome")?.rules(guild)`), the first choice is "Use the
   rules on your welcome card" instead: welcome owns the words members read, and moderation turns them into what it
   checks.
2. `fetchMessages(channel, { limit: 20 })` (the bot must be added there; else "The bot can't read #rules. Add it there
   first, or pick another channel."); the text of the server's messages, up to 8,000 characters.
3. One `ctx.ai` call with `json: true`: split the text into rules (name of 40 characters at most, meaning of 300),
   say for each whether a bot can check it from one message, and whether one of the bot's own rules already covers it
   (given their names and meanings). The answer is checked (types, lengths, 12 at most); a bad answer: "Couldn't read
   rules from #rules. Add them one by one with Add a rule."
4. A preview: "Found 9 rules in #rules. 4 are new to the bot. 3 are already covered (Be respectful, No spam or scams).
   2 can't be checked from one message (Listen to staff, No alt accounts)." The 4 listed. Buttons **Add the 4 new
   rules**, **Cancel**. Added rules start in trial.

**Test a message** (`moderation-test`, one field): runs the code checks and both AI passes on the text (no context) and
answers privately, one line per rule above 30%, then the outcome:

> **No hate speech** · the AI is 93% sure · removes from 90%
> **Be respectful** · 41% sure
> No built-in check matched.
> **This would be removed, with 2 strikes.**
> -# Tests aren't kept and don't count against anyone.

Test runs both passes without the conversation around it, so a real message can come out a little different. It
costs the same as one checked message.

### 5.11 Staff commands (group `mod`, all private)

Each needs the Discord permission its action does (`requires`), so Discord hides it from others. Command text stays
under 1,100 characters for the module (the catalog test prints it). `setup` and `rules` rely on core v2 putting the
group on command events, so `/mod setup`, `/verify setup` and `/welcome setup` can live in one bot. The platform now
carries the group and core v2's compose routes by it; in a bot where names must be unique bot-wide, `setup` is
`mod-setup` and the rest keep their names (seams.md, section 6).

| Command | Requires | Does |
|---|---|---|
| `setup` | manageServer | The setup panel (§4). |
| `rules` | manageServer | The rules panel (§5.10). |
| `warn member reason` | timeout | A strike from staff; applies the step; DM; card. |
| `timeout member duration [reason]` | timeout | "10m", "2h", "1d", up to 28 days; "0" lifts it. |
| `kick member [reason]` | kick | DM first, then kick. |
| `ban member [reason] [delete] [for]` | ban | `delete` choices: Don't delete, Last hour, Last day, Last 7 days. `for` choices: Forever (default), 1 day, 7 days, 30 days: a timer (`core.timers`, kind `unban`) lifts it, and the case says when. Works for someone not in the server. |
| `unban member [reason]` | ban | |
| `history member` | timeout | The member's record (below). |
| `purge count [member]` | manageMessages | The newest `count` (1-100) of the last 100 messages here, under 14 days old; bots' messages are left. |
| `lockdown` | manageChannels | The lock panel (§5.8). Only with `LOCKDOWN`. |

Every command on a member checks `mayActOn`, does it with the reason in the audit log ("{reason} (by Ann) [case
112]"), DMs the member when the setting says so, answers, and posts a staff action card. Replies (§5.13) say what was
done and any refusal in plain words.

**History** (private card): title "Bo's record", their avatar, "**2 strikes** now. Next at 3, a 1-hour timeout. Each
goes away 30 days after it was given." "Account made 2 years ago. Joined 3 weeks ago." Then the newest 10 cases, one
line each: "`#112` <t:…:R> · Removed for Be respectful · strike · by the bot" / "`#98` <t:…:R> · Strike from @Ann ·
'spamming memes'" / "`#90` <t:…:R> · Note from @Ann · 'Talked to them, all good.'". Rows: select **Remove a strike…**
(active ones), buttons **Add a note** (`moderation-note`), **Time out**, **Kick**, **Ban**, and ◀ ▶ for older cases.

**Purge and camel's limit**: camel stops a bot's deletes, bans and kicks for 30 minutes past 500 of others' messages
in 10 minutes (a bulk delete counts every message in it). `purge` refuses when the bot has deleted 400 or more in the
last 10 minutes: "The bot has deleted 412 messages in the last 10 minutes. camel lets a bot delete 500 in 10 minutes,
so try again in a few minutes."

### 5.12 Status in /settings

The Moderation page's `panelText`: "Today the bot removed 12 messages. Staff undid 2, and 1 was unsure. Strikes lead
to timeouts of 10 minutes at 2, 1 hour at 3, 1 day at 4 and 1 week at 5, and each lasts 30 days. The AI check is on,
and gentle until <t:…:D>. Urgent cards ping @Ann. The rules are in /mod rules."
Problems at the top (core's): `alerts` (can't post cards), `log`, `delete` ("Couldn't delete a message in #general.
The bot needs Manage Messages there."), `timeout` (role order), `ai-budget`, `ai-saving`, `ai-trouble`, `lockdown`,
`content` ("The bot gets empty messages, so it can't check them. Its Discord app needs the Message Content intent.").

`settingsChanged` (core v2): a new Mod alerts channel gets the intro card; Raid protection set to Off during raid
mode ends moderation's part of it; Keep message text for made shorter deletes older cache rows at the next cleanup.

### 5.13 Copy

Plain words, one idea a sentence. `{…}` are filled in. Mentions in embeds don't ping; in the channel note they do (on
purpose).

**Reasons** (code checks, one sentence, member-facing):
- scam: "It has a scam link."
- files: "It has a file type that can carry viruses."
- invites: "It has an invite to another server."
- links: "It has a link to a site that isn't allowed here."
- newlinks: "New accounts can't post links yet."
- words: "It has a word that isn't allowed here."
- mentions: "It mentions too many people."
- flood: "You sent too many messages too fast."
- repeats: "You sent the same message again and again."
- caps: "It's mostly capital letters."
- AI rule: "It breaks the rule **{name}**."

**DMs** (embed title in bold; then lines; row **Appeal** unless said):
- Strike: "**Your message in {server} was removed.**" / "{reason} {meaning, for an AI rule}" / the text quoted / "You
  have {n} strikes now. Each one goes away {strikesLast} after it was given." / "{next step sentence}" / "If this was a
  mistake, press **Appeal**."
- Next step sentences: "At {n} strikes you'll be timed out for {duration}." · "At {n} strikes you'll be removed from
  the server." · "At {n} strikes you'll be banned." · At the top: "More strikes mean longer timeouts."
- Timeout from a step: "**You're timed out in {server} for {duration}.**" / "You have {n} strikes. The last one was
  for breaking the rule **{name}**." / "You can talk again <t:…:R>."
- Timeout from a rule: "**You're timed out in {server} for {duration}.**" / "{reason}" / "You can talk again <t:…:R>."
- Scam: "**Your account posted a scam link in {server}.**" / "So I removed it and timed you out for 1 day. Your account
  may be hacked." / "Change your Discord password and turn on two-factor login (User Settings > My Account)." / "Then
  press **Appeal** to ask staff to lift the timeout."
- Staff strike: "**A moderator in {server} gave you a strike.**" / "They said this." then the reason quoted / "You
  have {n} strikes now…" (as above).
- Staff timeout: "**You're timed out in {server} for {duration}.**" / "Staff gave this reason." / the reason quoted /
  "You can talk again <t:…:R>."
- Kick: "**You were removed from {server}.**" / "You can join again with an invite." / "Staff gave this reason." / the
  reason quoted (or "Staff didn't give a reason.").
- Ban: "**You were banned from {server}.**" (a timed ban: "**You were banned from {server} for {duration}.**") /
  "Staff gave this reason." / the reason quoted. / "If you think this was a mistake, press **Appeal**. You'll see the
  answer on this message."
- Strike removed: "A strike in **{server}** was removed. You have {n} now." (no button)
- Undo: "Sorry about that. Your message in **{server}** was removed by mistake. Staff put it back, and the strike is
  gone." (no button)
- Support (safety card's **Send them support**; no button; never names who): "**Someone in {server} wanted to check
  on you.**" / "If you're going through something hard, you don't have to handle it alone." / "You can talk to someone
  for free, any time. findahelpline.com lists a helpline in your country." / "If you might be in danger right now,
  call your local emergency number."

**Appeals**:
- Form `moderation-appeal`, title "Appeal". Fields: "What happened?" (paragraph, required, 1,000), "Why should staff
  change it?" (paragraph, optional, 500).
- Sent: "Your appeal is with the staff of **{server}**. You'll hear back here." (Kicked or banned: "Your appeal is
  with the staff of **{server}**. You'll see the answer when you press **Check my appeal** on this message.")
- Check my appeal, still waiting: "Staff haven't answered yet. Check again later."
- Refused: "You already appealed this." · "Appeals are off in {server}." · "{server} doesn't take appeals for bans." ·
  "This was over 30 days ago, so it can't be appealed." · "This was already undone." · "{server} isn't taking appeals
  from you."
- Accepted: "**Good news.** The staff of **{server}** accepted your appeal." then one of "The strike is gone." /
  "Your timeout is lifted." / "You're unbanned. You can join again with an invite." / "You can join again with an
  invite." Then, if a note: "They said this." and the note quoted.
- Kept: "The staff of **{server}** looked at your appeal and kept their decision." then, if a note: "They said this."
  and the note quoted.
- Form `moderation-answer`, title "Your answer". Field "A note for them (optional)" (paragraph, 500), description
  "They'll see it. On an accepted ban, you can paste an invite here."

**Cards** (staff): as in §5.4 and §5.8, plus:
- Intro card: "{owner mention}, this is where the bot tells staff what it does." (content, so the owner is notified
  once) / "## Moderation cards" / "The bot posts a card here each time it removes something or isn't sure, with
  buttons to undo it or act. Only staff can see this channel." / "Only the owner can press the buttons until staff
  roles are set. Use /mod setup, which takes two minutes." / "To spot raids and show the conversation around a
  message, the bot keeps messages' text for 24 hours, then deletes it." Row: **Ping me for urgent cards** · **Stop
  pinging me**.
- No place for cards (owner DM, once a day): "I removed a message in **{server}**, but I have no place to tell staff.
  Run /mod setup there to pick a channel." (Add "I couldn't make a #mod-alerts channel. The bot needs Manage Channels."
  when that was why.)
- Not staff: "Only staff can use these buttons. The owner can add your role with /mod setup."
- Already handled: "Already handled by {name}."
- Allow this word: "**{word}** is allowed now in this server." Allow this site: "**{site}** is allowed now in this
  server."
- Couldn't put back: "Couldn't put it back in {channel}. Here's what it said." then the text in a code block.

- Pings: "You'll be pinged for urgent cards here." · "You won't be pinged for urgent cards anymore." · "The ping list
  is full (5 people). Someone has to leave it first."

**Forms** (manifest modals; 8 of the bot's 25):
- `moderation-timeout` "Time out this member": radio "How long" (10 minutes, 1 hour (default), 1 day, 1 week, 28
  days); "Reason (they'll see it)" (short, optional, 300).
- `moderation-kick` "Kick this member": text "They can join again with an invite."; "Reason (they'll see it)".
- `moderation-ban` "Ban this member": "Reason (they'll see it)"; radio "Delete their messages from" (Don't delete, The
  last hour, The last day (default), The last 7 days); radio "How long" (Forever (default), 1 day, 7 days, 30 days).
- `moderation-note` "Add a note": "Note" (paragraph, required, 500), description "Only staff see notes."
- `moderation-rule` "A rule": "Name" (short, optional, 40, placeholder "No politics"), "What it means" (paragraph,
  optional, 300, placeholder "No arguing about politics or elections. News links are fine in #news."), select "What
  happens" (the responses, Delete it and give a strike by default). For a new rule, Name and What it means are checked
  as required on submit ("A new rule needs a name and what it means."); for a change, empty keeps the old.
- `moderation-test` "Test a message": "A message to try" (paragraph, required, 1,000).
- `moderation-appeal` and `moderation-answer`: above.

**Command replies** (private):
- warn: "Gave {mention} a strike. They have {n} now." + "That's {n} strikes, so they're timed out for {duration}."
  when a step ran.
- timeout: "Timed out {mention} for {duration}." · "Lifted {mention}'s timeout."
- kick: "Kicked {mention}." · ban: "Banned {mention}." + " Deleted their messages from the last day." · unban: "Unbanned
  {mention}."
- purge: "Deleted {n} messages." · "Nothing to delete in the last 100 messages here. Bots' messages and those over 14
  days old are left."
- Refusals: "You can't {verb} yourself." · "Nobody can {verb} the server's owner." · "You can only {verb} members whose
  highest role is below yours." · "Discord won't let the bot {verb} {name}. Its role must be above theirs (Server
  Settings > Roles), and it needs {permission}." · "{name} isn't in this server." · "{name} isn't banned here." · "Too
  many moderation actions this minute. Try again in a moment." · "camel paused this bot's bans and kicks for 30
  minutes, after more than 20 in 10 minutes. Timeouts still work." · duration: "Write a time like 10m, 2h or 1d, up to
  28 days. 0 lifts a timeout."

**Channel notes**: §5.3. **Lockdown notes**: "Only staff can post here for a little while. It opens again <t:…:R>."
(without a time: "Only staff can post here for a little while.") · slowed only: "This channel is slowed down for a
little while."

---

## 6. Settings

Per server, in /settings (core's panel, Moderation page, in this order). Rules themselves are in `/mod rules`, not
here: they're a list with their own fields.

| Key | Kind | Label | Default | Why |
|---|---|---|---|---|
| `alertChannel` | channel | Mod alerts | empty: "Made for you on the first card" | Zero setup; a private channel for staff. |
| `notice` | toggle | Say why in the channel | on | Founder's default: the reason is posted. It deletes itself after 15 s. |
| `dm` | toggle | Tell them by DM | on | Where the details and Appeal live. |
| `unsure` | toggle | Ask staff when unsure | on | The AI's safety valve; 20 an hour at most. |
| `ai` | toggle | AI check | on | Help: "Checks the AI rules. Uses the bot's AI budget, about 4 cents per 1,000 messages." |
| `actRoles` | roles | Roles that can kick and ban | empty: "Every staff role" | Help: "From the cards' buttons. Staff roles can still undo and time out." The bot can't see which roles may ban in Discord. |
| `trustedRoles` | roles | Roles the rules skip | none | Staff and the owner are always skipped. |
| `skipChannels` | channels | Channels the rules skip | none | Mod alerts and Server log are always skipped. |
| `steps` | text (100) | Strike steps | "2 = 10m, 3 = 1h, 4 = 1d, 5 = 7d" | Gentle, escalating, never an automatic ban. |
| `strikesLast` | duration (1d-365d) | Strikes last | 30d | Old mistakes fade. |
| `appeals` | choice | Appeals | `on`; `nobans` (On, but not for bans); `off` | Members wronged can say so. |
| `appealChannel` | channel | Appeals channel | empty: "Same as Mod alerts" | Big servers split them. |
| `raid` | choice | Raid protection | `act` (Alert and act); `watch` (Alert staff only); `off` | |
| `raidLock` | choice | Lock channels in a raid | `ask` (Ask, then lock after 5 minutes); `never` (Only when staff press Lock); `now` (Right away) | Only with `LOCKDOWN`. Staff first, but an empty server at 3 am still gets locked. |
| `raidJoins` | number (3-500) | Joins that start a raid | 10 | Help: "In one minute, and 4 times the usual. Only when the bot can see joins." |
| `newAccount` | duration (1h-90d) | New account means younger than | 7d | Raid holds and strict treatment. |
| `lockChannels` | channels | Channels to lock | empty: "The 15 busiest of the last day" | Only with `LOCKDOWN`. The bot can't list channels. |
| `lockFor` | duration (5m-24h) | Lockdowns last | 30m | Only with `LOCKDOWN`. It always ends by itself. |
| `logChannel` | channel | Server log | empty: "No log" | |
| `logDeletes` | toggle | Log deleted messages | on | Most wanted. |
| `logEdits` | toggle | Log edited messages | on | |
| `logJoins` | choice | Log joins and leaves | `new` (Only new accounts); `all` (Everyone); `off` | Low noise, raid-relevant. |
| `logRoles` | toggle | Log role changes | on | Rare, security-relevant. |
| `logServer` | toggle | Log server changes | on | Rare, security-relevant. |
| `logSkip` | channels | Channels the log skips | none | |
| `keepText` | duration (1h-3d) | Keep message text for | 24h | Help: "For logs, undo and context. Then it's deleted." 3 days at most keeps a big server's database small. |
| `allowedSites` | text (1000) | Allowed sites | "youtube.com, youtu.be, tenor.com, giphy.com, twitch.tv, imgur.com, reddit.com, x.com, twitter.com, wikipedia.org, github.com, spotify.com" | For the links and invites checks; "discord.gg/yourcode" allows that invite. |
| `blockedWords` | text (1000) | This server's blocked words | "" | Comma-separated. |
| `allowedWords` | text (1000) | Words never blocked | "" | Takes a built-in word out for this server (reclaimed words, a name). |
| `mentionLimit` | number (1-50) | People one message may mention | 5 | |
| `floodLimit` | number (3-30) | Messages in 8 seconds | 6 | |
| `repeatLimit` | number (2-20) | Same message this many times | 3 | Within 60 seconds. |

The General page (core) holds the staff roles and the server's time zone (core v2), which "today" in setup and the
panel uses. The urgent ping list isn't a setting (core has no "members" kind): the Ping me buttons keep it.

**camel-builder changes in code** (`config.ts` unless said): the default rules and their wording (`DEFAULT_RULES`), the
built-in word list (`BLOCKED_WORDS`), scam brands, bait words and phrases, risky file types, `SENSITIVITY`, `GENTLE`
(founder decision 1) and a rule's trial (24 hours), `LOCKDOWN` (off; on adds `manageChannels` to the manifest and the
lockdown settings and command), `APPEALS_AS_TICKETS` (on), `JUDGE_NOW_LAG_MS` (1,500), the AI's least letters (4), the
second look's context (4 messages, 10 minutes), the note's life (15 s) and cooldowns, the card merge window (5
minutes), `CARDS_PER_HOUR` (30) and the unsure cap (20 an hour), `MAX_AI_RULES` (12), `CASE_TEXT_DAYS` (30),
`AI_BUDGET_USD` (5, camel's default: raise it with the bot's budget) and `AI_SAVE_AT` (0.8), `AI_DAILY_PER_SERVER`,
raid lines and windows, the paced ban rate, the breaker margins, and every text (`copy.ts`).

---

## 7. Data

Every table's key starts with `guild_id` (TEXT); bot-wide rows use `guild_id = ''`. Created by `migrations`
(append-only).

- **`moderation_server`** (guild_id, key, value JSON), key (guild_id, key). Keys `rule:<id>` (a rule's fields and
  learned examples, each with text, who and when; no rows means the defaults), `started` (first message seen: the
  gentle start), `ended_gentle`, `raid_quiet` (It's not a raid's hour), `unsure` and `cards` (this hour and its
  counts), `summary_at`, `alerts_made` (the bot made #mod-alerts), `pings` (the urgent ping list, 5 ids), `nsfw` (a map
  of channel to age-restricted and when checked, 200 at most), `owner` (and when read). Bot-wide: `ai_paused_until`,
  `ai_failures`, `ai_spend` (today's estimated decide spend, bot-wide and per server), `deletes` (counts per minute,
  last 10 minutes), `removals` (bans and kicks per minute, last 10 minutes). **Read in one query per message**
  (`where guild_id in (?, '')`), so rules and state cost nothing more. Raid on or off is core's (core v2).
- **`moderation_messages`** (guild_id, message_id, channel_id, user_id, at, text, text_key (a short hash of the folded
  text), reply_to, files JSON, young (account younger than "New account"), first (one of their first 5 here), ai (''
  / 'wait' / 'done' / 'skipped'), hit (a code check's hit waiting for the batch), removed, edited_at), key (guild_id,
  message_id). Indexes (guild_id, user_id, at), (guild_id, text_key, at), (guild_id, channel_id, at), (ai, at) where
  ai = 'wait'. **Expires**: "Keep message text for" (24 h); a cleanup timer every 10 minutes deletes up to 5,000 older
  rows, and past 150,000 rows in all (about 55 MB with its indexes) it trims the oldest first.
- **`moderation_members`** (guild_id, user_id, first_seen, messages, no_appeals), key (guild_id, user_id). Rows only for
  accounts younger than 30 days (or "New account", if longer), plus members blocked from appealing.
- **`moderation_cases`** (guild_id, case_id, user_id, user_name, user_avatar, kind, rule_id, strikes, step JSON, by_id
  ('' for the bot), reason, channel_id, message_id, reply_to, text, files JSON, score, status ('open', 'right',
  'undone', 'dismissed', 'accepted', 'kept'), card_id, card_channel, card_case (the open card it was merged into),
  summed (held back into the summary), dm_ok, appeal JSON (answers, the DM's channel and message, the answer and
  note), timed_out_until, unban_at, at, handled_by, handled_at), key (guild_id, case_id). Index (guild_id, user_id,
  at). **Expires**: `text`, `appeal` and `user_avatar` blanked after 30 days; rows deleted after 1 year.
- **`moderation_raids`** (guild_id, raid_id, started_at, last_sign_at, ends_at, signs JSON, counts JSON, card_id, locked
  JSON (channel → locked or slowed, the slowmode before, note id), lock_at, state), key (guild_id, raid_id). Deleted
  after 90 days.
- **`moderation_joins`** (guild_id, at, user_id, account_at), key (guild_id, at, user_id): 1 hour. **`moderation_join_days`**
  (guild_id, day, joins): 8 days.
- **`moderation_logbuf`** (guild_id, id, kind, data JSON, at), key (guild_id, id): posted within seconds; rows over an
  hour old dropped.

A 50,000-member server at 50,000 messages a day keeps about 18 MB of message cache at 24 hours, indexes included (an
estimate: about 370 bytes a row). At 200,000 a day the row cap trims it to the last 18 hours or so. The bot's database
holds 100 MB, shared by every module and server.

---

## 8. Using the platform well

### The cheap path (every message)

| Step | Cost |
|---|---|
| core: migration check, settings | 2 queries |
| moderation: the server's rows (rules, gentle, pings, AI pause and spend) | 1 query |
| note in the cache | 1 insert |
| the member's recent counts (flood, repeats) and "this text was judged clean today" | 1 query |
| code checks | none (regexes) |
| new account (under 30 days, from the id) | +1 upsert |
| raid sign (link, invite, mention or new account) | +1 query |
| AI (4 letters or more, text not already judged clean) | 1 `ctx.decide` inline (about 0.3 s), or a batch row (+1 timer write) |
| an AI answer | +1 update of the cache row (`ai = 'done'`, so the same text is skipped later) |
| a hit | Discord calls only now: `fetchMember`, `getServer` (owner, cached a day), delete, send, timeout |

A clean message with no AI costs 5 queries and no Discord call: about 6-8 ms of turn (leveling's template measured 5-7
ms), so a bot does over 100 messages a second across all its servers. Raid mode's state is core's: if `core.raid.get`
costs a query of its own, it is read only for messages that could be a raid (step 3), not for every message.

### Where each platform piece fits

- **`ctx.decide`**: the AI rules' first pass (inline or `{ items }` batches of 100), the second look (a JSON state
  with context, only the rules that passed `ask`), and Test a message. Calibrated `noul` thresholds per rule.
- **When pre-screening ships** (docs/pre-screening.md on main: `screen: { questions }`, `event.screened`), the first
  pass reads `event.screened` and the inline call goes; the second look stays a call. All of this lives in `ai.ts`'s
  `judge()`, the one place to change. A server's own rules make questions per server, so screening needs per-server
  questions or the default set only; until then the first pass stays here.
- **`ctx.ai`**: only Import from your rules channel (one `json` call on up to 8,000 characters; an estimate of a
  fraction of a cent, to confirm in a preview). Nothing on the hot path. No agents.
- **Embeds** for cards and logs (mentions inert). **Layouts** for setup, the rules panel, history and lockdown panels.
  **Forms**: 8 manifest modals. **Pickers** with `defaults` where a value is current.
- **core.timers**: `ai:batch` (1 s, moved only sooner; needs core's `sooner` option, §11), `notice:<message>` (15 s),
  `unban:<user>` (timed bans), `raid:lock` (5 minutes), `lock:end`, `cleanup` (every 10 minutes while there's data),
  `summary` (hourly), `log:flush` (5 s), `card:edit` (raid card, 10 s). Raid mode's end is core's own timer.
- **core.queue**: `dm` lane (DMs), `moderation` lane (raid timeouts, holds and their lifting, paced kicks and bans),
  `delete` lane (deletes Discord said "slow down" to, scam cleanups of many messages).
- **core.post**: purposes `alerts`, `appeals`, `log`, `raid`. Never `ctx.discord.send` to a chosen channel; the note
  goes to the message's own channel with `send`.
- **Core v2** ([seams.md](seams.md)): `core.raid` and `raid:started` / `raid:ended` (§5.8); `core.emit("tickets:open")`
  and `tickets:close` for appeals (§5.7); `core.emit("moderation:case")` after each case (nobody needs to listen); its
  `api`, `joinLog(guild)` (`logJoins`, or `"off"` with no Server log channel), which welcome reads to leave out its own
  plain join lines; `settingsChanged` (§5.12);
  the server's time zone for "today"; `isStaff(guild, user, roles)` with roles already fetched; compose merging
  `messageEvents` (moderation needs `"all"`); the harness making Discord refuse deletes, timeouts, kicks and bans for
  the scenarios in §13.
- **Manifest**: `moderation`, `messages`, `history`, `edits`, `channels` (making #mod-alerts and #server-log;
  `getChannel` for age restriction), `members` (joins: works where Discord allows it), `audit` (role and server
  changes, staff's actions in Discord), `staff: true` on the module; `manageChannels` only with `LOCKDOWN`. Not
  `hearBots`, not `messageEvents: "addressed"` (#552): it must see every message.

### Files (short, one job each, as leveling's)

`index.ts` (the module, commands, manifest), `settings.ts`, `config.ts` (default rules, lists, thresholds, timings),
`copy.ts` (every text people read), `store.ts` (migrations and queries), `checks.ts` (the code checks: text in, what
it found out; mostly today's `rules.ts`), `automod.ts` (the message and edit path), `ai.ts` (`judge()`: questions from
rules, first pass, second look, the budget pause), `act.ts` (doing a response), `strikes.ts` (steps), `cases.ts`
(cases and cards), `buttons.ts` (card buttons and forms), `rules.ts` (the rules panel, import, test), `raid.ts`,
`appeals.ts` (with `deliverAppeal`), `logs.ts`, `commands.ts`, `setup.ts`, `README.md`. `act.ts` is the only file
that deletes others' messages, kicks or bans, so the breaker counts live in one place.

### Batching, deletes and camel's limits

- Inline judging holds the turn about 0.3 s: a bot judging inline does about 3 messages a second, across all its
  servers (docs/pre-screening.md measured it). So it is used only while the bot keeps up (lag under 1.5 s). Past
  that, messages take the cheap path and wait for the batch: 100 per call (camelRun answers at most 16 at once per
  account on a node, so a batch takes about 2 s rather than 0.3: to measure), so 50 or more messages a second.
  Code-check hits wait for the batch too (step 4). camel queues 200 events for a bot before it sheds new messages,
  and the cheap path drains 200 in about 2 seconds, so only a sustained flood past 100 messages a second loses any.
- A batch's deletes go **one `deleteMessages` per channel**: camel's host sends a bulk delete as one call against
  its 60 deletes a minute, while the breaker counts each message in it (src/discord/host.ts, breaker.ts).
- **camel's breaker** stops a bot's deletes, bans and kicks for 30 minutes past 500 of others' messages, or 20 members,
  in 10 minutes, per bot across its servers. It counts what the bot asked for, before Discord answers. The module
  counts its own deletes and removals the same way, in bot-wide rows, written in the event that does them (`act.ts`
  is the one place that deletes, kicks and bans):
  - past 300 deletes in 10 minutes, raid messages are left to the ban button (§5.8);
  - past 400, automod stops deleting (scams excepted) and posts Unsure cards instead, and `purge` refuses;
  - past 480, nothing is deleted, scams included, until the count falls;
  - kicks and bans from the queue go at most 15 per 10 minutes; past that they wait (a raid's accounts stay timed
    out meanwhile); a staff button past 18 says "camel lets a bot ban 20 people in 10 minutes. Try again in a few
    minutes, or time them out now."
  - What it can't count: another module of this bot that deletes others' messages (a custom purge). camel-builder
    routes such code through `act.ts`, and the README says so.
- **Moderation actions** are 30 a minute per bot (timeouts, roles, overwrites); the queue's lane takes 25. DMs are 10 a
  minute (lane 8).
- **#552's fail fast**: while 10 or more events wait, a Discord call that would wait over 2 s fails at once. A delete or
  timeout that fails that way is queued (`delete` or `moderation` lane), never dropped.

### Cost per day

**The price** (camelRun's decisions guide): $0.042 per million input tokens, output free, and each question adds
about 100 tokens of the model's own prompt to the state and the question's words. Three short questions about a short
message are about 450 tokens, $0.00002. This module asks more, and longer, questions:

- **First pass**: 7 questions × 100, plus the 7 default rules' words (about 740 tokens; criteria are most of it),
  plus the message: about 1,500 tokens, **about $0.00006**.
- **Second look**: one or two rules, their words and learned examples, and a JSON state of 5 messages: about 650
  tokens, about $0.00003, for about 3% of checked messages.
- Assumed: 60% of messages reach the AI (the rest are short, from staff, caught by a code check, or text already
  judged clean). Estimates all, to confirm against a preview's numbers; a markup on the bot's budget, if any, scales
  them.

| Server | Messages a day | AI checks | Cost a day |
|---|---|---|---|
| 100 members | ~300 | ~180 | about $0.01 |
| 5,000 members | ~6,000 | ~3,600 | about $0.23 |
| 50,000 members | ~50,000 (busy: 200,000) | ~30,000 (120,000) | about $1.90 (busy: about $7.70) |

The default $5 a day covers about 80,000 AI checks, **roughly 130,000 messages** (a third of the original estimate of
400,000). About 4 cents per 1,000 messages. Code checks and logging cost no AI. Each extra AI rule adds about
$0.000009 a checked message; 12 rules cost about 1.7 times 7.

**Saving mode.** The module can't read what camel has charged, so it estimates: each call adds (characters ÷ 4 + 100
per question) × $0.042 per million to `ai_spend`. Past `AI_SAVE_AT` (80%) of `AI_BUDGET_USD` ($5) for the day, the AI
checks only the riskier messages: from accounts younger than 90 days, or with a link, a mention or a reply to someone.
That is most of where harm is, and stretches the rest of the day; a busy 50,000-member server enters it around
midday UTC instead of losing the AI around 4 pm. The Moderation page says so (`ai-saving`). A bot whose budget camel
raised needs `AI_BUDGET_USD` raised with it, or it saves too early.

### When the AI budget runs out

1. `ctx.decide` throws "This bot has used today's AI budget…". The module sets the bot-wide `ai_paused_until` to the
   next midnight UTC and stops calling (waiting batch rows become 'skipped').
2. Each server with the AI check on gets the AI pause card once that day, and the `ai-budget` problem on its Moderation
   page. The owner gets camel's own budget notice.
3. Code checks, strikes, raids, logging and every button keep working.
4. The first message after midnight UTC finds the pause over, clears the problem and checks again.
5. Other AI failures (camelRun busy or down): fail open; after 5 in a row, pause 5 minutes (`ai-trouble` problem,
   cleared on the next success).

A bot in many servers shares one budget and one set of camel limits; `AI_DAILY_PER_SERVER` in config.ts (0, no cap)
lets a public bot keep one busy server from using everyone's AI (from the same per-server estimate: past it, that
server's AI check pauses until midnight UTC with its own pause card).

---

## 9. Changes people will ask for

1. **"Add a rule: no politics" / "English only in #general"**: staff do it in `/mod rules` (Add a rule; Only in some
   channels). As a default for every server: `DEFAULT_RULES` in `config.ts`.
2. **"Block these words" / "don't block this word"**: /settings (This server's blocked words, Words never blocked), or
   `BLOCKED_WORDS` in `config.ts` for every server.
3. **"Ban at 3 strikes" / "timeout after 2 warnings"**: the default of `steps` in `settings.ts` ("2 = 1h, 3 = ban").
4. **"Don't post in the channel, just DM" / "don't DM"**: defaults of `notice` and `dm` in `settings.ts`.
5. **"Turn off the AI" / "make it stricter"**: `ai` in `settings.ts`; per rule, sensitivity in `/mod rules`;
   thresholds in `SENSITIVITY` (`config.ts`).
6. **"Allow links from YouTube / for @Verified"**: Allowed sites in /settings; the links rule's skip roles in `/mod
   rules`; or turn the links check on there.
7. **"Log joins and leaves" / "a separate channel for edits"**: `logJoins`; a second log channel is a new channel
   setting and a purpose in `logs.ts`.
8. **"Auto-ban raiders" / "kick new accounts" / "lock channels in a raid"**: raid settings; `LOCKDOWN` in `config.ts`
   for locking (it asks servers for Manage Roles); a ban step in raid mode is `raid.ts` (paced, and it bans with
   "delete their last day" so it doesn't trip the delete breaker; warn that it costs real newcomers). A join gate
   (verify first) is the Verification template.
9. **"Change what the bot says" / "in Spanish"**: every text is in `copy.ts`; the AI rules' wording in `config.ts`
   works in any language.
10. **"Appeals as tickets" / "a member /report command"**: appeals already become tickets when the Tickets module is
    in the bot (§5.7, `APPEALS_AS_TICKETS`); a `/report` command is a new command in `commands.ts` that makes an
    Unsure case from a message link.
11. **"A mod log of staff actions apart from automod"**: a second channel setting and a purpose in `cases.ts`.
12. **"Ping @Mods on alerts"**: bots can't ping roles; staff press **Ping me for urgent cards**, and Mod alerts'
    notifications can be set to All Messages. To ping on every card, not just urgent ones, `cases.ts` adds the list's
    mention to removal cards too.

---

## 10. Edge cases and abuse

- **Missing Manage Messages in a channel**: the delete throws; no strike is given; the card becomes an Unsure card that
  says "Couldn't delete it. The bot needs Manage Messages in #general."; problem `delete` on /settings.
- **Role order**: a timeout, kick or ban of a member above the bot's role throws; the card and reply say so in plain
  words; problem `timeout`. The bot can't read role permissions (§11), so it can't know who is an admin: staff roles
  and the owner are skipped, and anyone else above the bot's role just can't be acted on.
- **Staff and owner**: never caught (checked only on a hit). A moderator without a staff role can use commands (their
  Discord permission) but not buttons; the refusal says how to fix it.
- **Staff who can't ban in Discord, banning through a card**: buttons can't check Discord permissions, and core's
  staff roles may include helpers (tickets, verification). "Roles that can kick and ban" narrows Kick and Ban on cards
  (setup's step 2 says who can press what); commands keep Discord's own `requires`.
- **Staff loosening a rule by pressing Undo**: bounded and visible (§5.5, "Why this is safe to learn from").
- **Deleted channels**: Mod alerts gone: core.post stops after 3 refusals; a channel the bot made is made again (once a
  day); otherwise the problem shows and the owner is DMed once a day. Undo into a deleted channel gives staff the text.
- **DMs closed or the DM cap**: noted on the case; never retried past 10 minutes; DMs skipped in raids.
- **They delete it first**: a batch-judged message deleted by its author before the bot gets to it: Discord treats the
  delete as done; the case says "They deleted it first." and the strike stands (it was posted).
- **Batch-judged messages and later modules**: a message removed by a batch was already seen by later modules (XP was
  given). Accepted; inline removals return `STOP`.
- **Editing to slip past**: edits are checked again.
- **Evasion**: spacing, accents, fancy letters and light leetspeak are folded for words (`fold`, `wordPattern`); the AI
  reads meaning, not spelling. Images and voice messages aren't checked (§11).
- **Non-English servers**: the AI rules work in any language; the built-in word list is English, so servers add their
  own words.
- **False positives on gaming talk, quotes, reclaimed words**: written into the default criteria; the second look adds
  context; undo tunes; Words never blocked.
- **Raids**: §5.8. Holds use timeouts (not counted by the breaker); bans are staff's call and paced. Lockdown (opt-in)
  never touches a channel already locked by someone else, never rewrites a role's permissions, and undoes only what
  it did.
- **A raid big enough to back the bot up**: hits wait for the batch (step 4), so the bot drains its queue; past 200
  waiting events camel sheds new messages, which then stay up unseen. The raid card counts what it handled, and
  timeouts stop the raiders posting more.
- **Child-safety reports after a delete**: Discord's safety team reviews reports best from a message link, which a
  deleted message no longer has. The urgent card says how to report the account instead, with its user ID and the
  text (founder decision 2 is the other way round).
- **Someone at risk in a server with no active staff**: the message stays up, the safety card pings the list; nobody
  is told automatically. Send them support is one press for whoever sees it.
- **A false raid** (a promotion brings 50 real joins): new joiners are only held (a 1-hour timeout lifted at the end),
  never kicked; It's not a raid lifts everything and quiets detection for an hour.
- **Many servers**: every camel limit and the AI budget are per bot; the module's own counters are bot-wide;
  `AI_DAILY_PER_SERVER` for public bots.
- **Rate limits**: "slow down" and #552's fail-fast errors go to the queue, never dropped.
- **Breaker tripped anyway** (staff purges plus automod): deletes throw "camel bots stopped this bot's…". Automod then
  times out and posts Unsure cards; one card says "camel paused this bot's deletes until <t:…:t>, after more than 500
  in 10 minutes. Until then the bot times people out and asks you to delete."
- **Two staff press at once**: one statement marks the case only while open; the second gets "Already handled by …".
- **Old cases**: Undo after 30 days can't put the text back ("The text is no longer kept.") but still removes the strike.
- **Abusive appeals**: one per case, 1,500 characters, shown inert in an embed, Stop their appeals; moderators never
  named to the member.
- **A user's name with markdown or a fake mention**: escaped (`escapeMarkdown`) in every card.
- **Graphic text in cards**: spoilered for `sexual`, `minors`, `selfharm`; files never shown as images.
- **An own app without Message Content**: messages arrive empty. After 50 empty messages in a row (no attachments,
  not addressed to the bot) the `content` problem shows and the AI and word checks don't run.
- **No Server Members intent**: joins never arrive; the join sign and join logs are off; setup and the log setting's
  help say so; message signs still work.
- **The bot isn't in a channel**: it never sees it. Setup says how to add it to all channels and how many channels it
  has seen.
- **Previews**: change nothing in Discord (they say what they would do); `ctx.decide` runs and its log lines show each
  rule's probability, so camel-builder tunes from previews. Fire `core:timer` by hand for the batch, notes and raids.
- **Wrong calls by the bot**: Undo, It's fine, Put one back, and Test a message, plus the learned examples in /mod rules.

---

## 11. Platform gaps

| The design wants | camel-bots today | Workaround |
|---|---|---|
| Create Discord AutoMod rules; hear `AUTO_MODERATION_ACTION_EXECUTION` | No API | Setup tells staff to turn AutoMod's spam rules on. Later: AutoMod's blocks reach `audit` as `other` entries (types 143-145); record them as cases. |
| Pause invites and DMs in a raid | No incident-actions API | Hold new joiners with timeouts, time out raiders, lock channels (opt-in), and the raid card says where Discord's Pause invites is. |
| Lock a channel against every role, and undo it exactly | `lockChannel` denies @everyone only, and `unlockChannel` removes the deny but not an explicit allow it took away. `setPermissions` replaces an overwrite with only the permissions the SDK names (`getChannel` shows only those too), so rewriting a role's overwrite would drop others (stickers, voice messages, polls…). | Lock only where @everyone has no explicit Send; elsewhere, and where a role is allowed to send, set slowmode (saved and put back). Platform fix to ask for: `setPermissions` that keeps unnamed bits, or `unlockChannel` that restores what `lockChannel` took. |
| List a server's channels | None (a triage request) | Lockdown uses "Channels to lock" or the busiest channels from the cache; setup counts channels seen. |
| Read a role's permissions (skip admins; check a button presser may ban) | `GuildRole` has none (a triage request) | Staff roles and the owner are skipped; refusals explain role order; "Roles that can kick and ban" for card buttons. |
| Know the bot's own role and permissions | None | Refusals are caught and explained; setup tips. |
| Prefilled forms | Manifest modals are static | The page shows the current words to copy; empty keeps; selects show the current value as placeholder; pickers use `defaults`. |
| `requires` on buttons | None | `core.isStaff` plus `mayActOn` on every press and form submit. |
| A private answer to a message event | Becomes a DM | A public note deleted after 15 s, and a DM through the queue. |
| Ping roles | Bots ping users only | The urgent ping list (people opt in; the owner starts on it); staff set Mod alerts' notifications to All Messages. |
| A "members" setting kind (ping chosen people) | core has none | The list lives in moderation's rows, changed by Ping me buttons. |
| Judge images, stickers, voice | `ctx.decide` takes text or JSON | File names only (risky files). Later: an opt-in `ctx.ai` image check for new accounts. |
| Message context-menu commands ("Report message") | No command types | None in v1; a `/report` command later. |
| Post as the member when undoing | `OutgoingMessage` has no name or avatar; camel's webhooks carry the bot's own look (personas.ts). And it would be impersonation. | The bot's embed with their name, avatar, words and time, marked "put back by staff". |
| Re-attach a removed file | `ctx.fetch` is 1 MB, files gone after delete | Names only. |
| Who deleted a message | Discord doesn't say | The log doesn't claim; later, match `messageDelete` audit entries. |
| The AI budget left, or a call's cost | Not readable (`ctx.decide` returns answers only) | Estimate each call's cost for saving mode; catch the budget error; pause till midnight UTC; tell staff. |
| Decisions faster than one at a time | Events run one at a time; pre-screening not built | Inline only while keeping up, batches of 100 otherwise; `judge()` moves to `event.screened` later. camelRun's 16 calls per account per node may cap batches (to measure). |
| Message Content and Server Members intents on the shared app | Present only while Discord allows | Message signs for raids; the `content` problem for own apps. |
| Tell a banned member the appeal's answer | `dm` needs a shared server, and `edit` of a DM message works only in an event in that DM (host.ts `#checkChannel`) | **Check my appeal** on their DM: their press answers privately and edits the message. |
| Report a deleted message to Discord | Discord reviews reports from a message link | Report the account from its profile, with the user ID and text from the card (or founder decision 2's hold). |
| `core.timers.set` moving a timer only sooner | Core keeps `sooner` internal | Core change: pass `{ sooner: true }` through `core.timers.set` (one line in core.ts). |
| AutoMod rule names in audit entries | `options` aren't mapped | Not needed in v1. |

---

## 12. Out of scope

- **Verification gates, CAPTCHAs, join questions**: the Welcome and Verification templates. Raid mode holds new
  accounts instead.
- **Anti-nuke** (a staff account deleting channels and roles): `audit` makes it possible, but it's a security module of
  its own with different trust rules. Later.
- **Image, sticker and voice moderation**: no decision model for them; vision is costly. Later, opt-in.
- **Alt-account detection, cross-server ban lists**: need fingerprinting or cross-server trust. Later, as their own
  module.
- **Modmail and tickets**: the Tickets template; appeals have a seam to it.
- **Automatic kicks and bans by the AI**: a server can add a ban step, but the bot never picks one by default.
- **Web dashboards**: camel-bots has none; everything is in Discord.
- **Translating messages, nickname policing, impersonator detection**: small, later (impersonators: compare new names
  with staff names on join).

---

## 13. Acceptance scenarios

Rig terms: `message`, `edit`, `deleted`, `command`, `click`, `alarm` (`core:timer`), `member`, `audit`, `query`,
`refuse`, `refuseRoles`, and `rig.decide` set per test (answers by question id). `edit`, `deleted` and `audit` need the
rig to grow those events. "C" is Mod alerts.

**Code checks and the hot path**

1. Given defaults, when member M posts "hey everyone, free nitro here https://dlscord-gift.com/claim", then the message
   is deleted, the handler returns STOP, M is timed out for 1 day, a channel note "…I removed your message and timed
   you out for 1 day. It has a scam link, so your account may be hacked. Check your DMs." is posted, a DM job is
   queued, and C gets a card titled "Removed and timed out · No scam links" whose Why names dlscord-gift.com.
2. Given M posted "buy now https://scam.example" in #a and #b within 10 minutes, when M posts a scam link in #c, then
   all three messages are deleted (bulk where several in one channel).
3. When M posts "join my server discord.gg/abc" for the first time, then it is deleted, the note says "This time it's
   only a warning. Next time it's a strike.", and no strike is recorded. A second invite within 30 days gives a strike.
4. Given Allowed sites has "discord.gg/ours", when M posts "discord.gg/ours", then nothing happens.
5. When M sends 7 messages within 8 seconds, then the 7th and later are deleted, M is timed out for 5 minutes, and one
   card (not seven) shows the flood, merged.
6. When M sends "hello" 3 times within 60 seconds across #a and #b, then the 3rd is deleted, no card is posted, and the
   next hourly summary counts it with a Put one back option.
7. When an account 1 day old posts its first message here with a link, then it is deleted with "New accounts can't
   post links yet." and no strike.
8. When M posts "you absolute r3tard" (a built-in word), then it is deleted with a strike; given Words never blocked
   contains that word, nothing happens.
9. When M posts a message mentioning 6 members, then it is deleted with "It mentions too many people." (first time
   forgiven); @everyone and @here count toward that limit, but alone they are no hit ("anyone @here up for ranked?").
10. When a member whose account is a year old posts a clean message with no link or mention, then exactly 5 queries
    run (2 core, 3 moderation) and no Discord call is made.
11. Given the owner, a staff role member, or a trusted role member posts a scam link, then nothing is deleted.
11a. When M posts "kys", then it is deleted with a strike by the `words` check, with no `ctx.decide` call.
11b. Given event.at is 3 seconds old, when M posts a scam link, then nothing is deleted in that event, the cache row is
     marked as a hit, and the next `alarm` deletes it and times M out.

**The AI path**

12. Given `rig.decide` answers `respect` 0.95 on the first pass and 0.96 on the second look, and the gentle start has
    ended, when M posts "you're so dumb nobody wants you here", then the second call's state is JSON with the message
    and up to 4 earlier messages, the message is deleted with a strike, and the card's Why says "The AI was 96% sure,
    after reading the 4 messages before it."
13. Given first pass 0.95 and second look 0.60, then nothing happens (no card).
14. Given second look 0.82 (`respect`, Balanced), then the message stays and an Unsure card is posted; the 21st Unsure
    card in an hour isn't posted and the summary counts it.
15. Given `GENTLE` option B, the server's first message 1 day ago and second look 0.93, then an Unsure card is posted,
    not a removal; after Start full protection now, the same answers remove it. Given option C instead, the message
    is removed with the "only a warning" note and no strike. Given option A, it is removed with a strike.
16. Given `selfharm` 0.95, then the message stays, no strike, no note, no DM, and a "Check on {name}" card is posted
    whose content mentions the people on the ping list (the owner by default); pressing Send them support queues one
    DM with the support text, and a second press answers "Already sent by …". It was a joke changes no nudge.
17. Given `sexual` 0.97 in a channel whose `getChannel().nsfw` is true, then nothing happens; given `minors` 0.97 there,
    the message is deleted, M is timed out 1 day, and the urgent card is posted with M's user ID. Undo on it lifts the
    timeout and the strike, posts nothing in the channel, and changes no nudge.
18. Given a message of "gg 👍" (2 letters), then no `ctx.decide` call is made.
18a. Given "anyone up for ranked tonight" was judged clean in this server an hour ago, when N posts the same text, then
     no `ctx.decide` call is made.
18b. Given `ai_spend` today past 80% of `AI_BUDGET_USD`, when a year-old account posts a plain message, then no decide
     call is made; when a 10-day-old account posts, or anyone posts a link or a reply, then it is checked.
19. Given event.at is 3 seconds old, when a message comes, then no inline decide is made, its cache row is 'wait', and
    `alarm` runs one `ctx.decide { items }` for all waiting rows and deletes hits with one `deleteMessages` per channel.
20. Given `ctx.decide` throws "This bot has used today's AI budget ($5); it resets at midnight UTC", then the message
    stays, `ai_paused_until` is the next midnight UTC, C gets the AI pause card once, the Moderation page shows
    `ai-budget`, and the next message makes no decide call but code checks still delete a scam link.
21. Given 12 AI rules, when staff submit Add a rule, then it is refused with the 12-rules sentence.

**Cards, undo and learning**

22. Given a removal card for case 112, when a non-staff member presses Undo, then they get "Only staff can use these
    buttons…" privately and nothing changes.
23. When staff press **Undo, it was fine**, then the strike is gone, the bot's timeout from that strike is lifted, the
    bot posts an embed in the channel titled with M's name, M's avatar as thumbnail, the text, and the footer "…put
    back by staff…", an apology DM is queued, the rule's nudge is +0.02 with the text as a learned example naming the
    presser, and the card turns grey with "Undone by …". A second press answers "Already handled by …".
23a. Given a learned example on `respect`, when a message is checked, then the first pass's `respect` question has no
     "Not like this" text and the second look's has it.
23b. Given 31 removal cards this hour, when another plain removal happens, then no card is posted, the case is marked
     summed, and the hourly summary lists it first in Put one back; a removal with a 1-day timeout still gets a card.
24. Given a `words` card, when staff press Undo, then the answer offers Allow this word; pressing it adds the word to
    Words never blocked.
25. When staff press **Right call**, then the rule's nudge is −0.01 and the card keeps History, Kick and Ban.
26. When staff press **Ban** and submit the form with "spam bot" and "The last day", then M is DMed first, banned with
    86,400 s of messages deleted and the reason "spam bot (by Ann) [case 113]", and a staff action card is posted.
27. Given staff's highest role is below M's, when they submit Time out, then it is refused with "You can only time out
    members whose highest role is below yours."
27a. Given "Roles that can kick and ban" is @Admins, when a member with only @Helpers (a staff role) submits Ban, then
     it is refused and nothing happens; their Undo still works.
27b. Given the harness makes Discord refuse the timeout, when a rule's response times M out, then the card's Done
     says "Couldn't time them out. The bot's role is below theirs." and the `timeout` problem shows.
28. Given the Mod alerts setting is empty, when the first hit happens, then a private `mod-alerts` channel is made with
    the staff roles, the setting is saved, the intro card and the case card are posted there. Given createChannel
    throws, then the case is kept, the problem shows and the owner is DMed once that day.

**Strikes, history and appeals**

29. Given steps "2 = 10m, 3 = 1h, 4 = 1d, 5 = 7d" and M has 2 active strikes, when M gets a strike, then M is timed out
    for 1 hour and the card says "next at 4, a 1-day timeout"; a strike 31 days old doesn't count.
30. Given steps "3 = ban", when M reaches 3, then a ban job is queued, the DM comes before the ban, and with 15 bans in
    the last 10 minutes the job waits.
31. When staff run `/mod history member:M`, then the card lists active strikes, the next step, account age and the
    last 10 cases; choosing a strike in Remove a strike… removes it, logs a case and DMs M.
32. Given M was banned with case 120, when M presses Appeal in the DM and submits the form, then an appeal card is
    posted with Decided by and both answers inert; a second appeal of case 120 is refused with "You already appealed
    this."
33. When M submits that appeal, then M's DM message is edited to "Appeal sent" with **Check my appeal** in place of
    Appeal. When staff press Accept and submit a note, then M is unbanned and the card says "They'll see it when they
    press Check my appeal."; when M then presses Check my appeal, the private answer has the accepted text and the
    note.
33a. Given the Tickets module, when M (timed out, still a member) submits an appeal, then `tickets:open` is emitted
     with type `appeal`, `from` "moderation", `ref` "case:<id>" and `answer` false, and no appeal card is posted;
     Accept on the ticket's row emits `tickets:close` with outcome "Accepted". Given `tickets:open`'s result is
     `refused`, the appeal card is posted.

**Raids**

34. Given raid "act", when 5 members, 3 of them accounts younger than 7 days, post the same 40-character text within
    60 seconds, then `core.raid.start` is called, one raid card is posted (its content mentioning the ping list), those
    members are timed out for 1 day, their recent messages are deleted per channel, and no channel notes or DMs go
    out. Given instead 5 year-old accounts each post "LET'S GOOO", nothing happens.
34a. Given verification starts core's raid mode, then moderation's raid card is posted ("Started by verification…")
     and new accounts' rule hits time them out for 1 day; End raid mode on it calls `core.raid.end`.
34b. Given 300 raid deletes in the last 10 minutes, when another raid message comes, then it isn't deleted and the
     card's Ban button says banning also removes their messages.
35. Given `members`, when 12 accounts join within a minute (usually 0), then raid mode starts and each account younger
    than 7 days is timed out for 1 hour through the queue; End raid mode lifts those holds.
35a. Given `LOCKDOWN` off, then the manifest has no `manageChannels`, the raid card has no Lock down button, and its
     What else to do says how to lock by hand.
36. Given `LOCKDOWN`, raidLock "ask" and nobody presses anything, when 5 minutes pass with a sign in the last 2, then
    the busiest channels are locked with `lockChannel`; a channel where @everyone already couldn't send is skipped; a
    channel where @everyone is explicitly allowed to send, or a non-staff role is, gets slowmode 300 instead of (or as
    well as) the lock, and no `setPermissions` call is made.
37. When the lockdown ends (timer or End lockdown), then only the channels it locked and still denied are unlocked,
    slowmode goes back to the saved value where it is still 300, and its notes are deleted.
38. When staff press It's not a raid, then raid mode ends, holds and raid timeouts are lifted, and the same signs within
    the next hour don't start a raid.

**Logging**

39. Given a log channel, when a cached message is deleted, then within 5 seconds the log gets "Message deleted" with its
    text, author and channel; a message the bot deleted itself isn't logged.
40. When a message is edited and only an embed changed (same text), then nothing is logged and it isn't re-checked;
    when the text changed, Before and After are logged and the new text goes through the checks.
41. When 50 messages are bulk-deleted, then one entry with a `.txt` is logged, not 50.
42. Given `audit`, when staff give M a role in Discord, then "Roles changed" is logged; when staff ban M in Discord,
    then a "Banned in Discord" case is recorded and logged, and no card is posted in C; an audit entry whose reason
    has this bot's "camel bot … ({bot id})" or "[case " is skipped.

**Rules panel**

43. When staff choose a rule in Change a rule… and pick "Delete it" in What happens, then the rule's row is saved (the
    server now has rows for all its rules) and the page shows the new value.
44. When staff submit Change the words with only "What it means" filled, then the name is kept, the meaning changes,
    and the rule starts its 24-hour trial.
45. CUT with the rules import (§5.10). When staff press Import from your rules channel and pick #rules, then one `ctx.ai`
    call is made and the preview lists new, covered and uncheckable rules; Add the new rules adds them in trial.
46. When staff submit Test a message with "you're worthless, just quit", then the answer lists the rules above 30%
    and the outcome, and no case or cache row is written.
46a. When staff set At 3 strikes to Ban on the Strikes and timeouts page, then the `steps` setting reads "2 = 10m,
     3 = ban" (steps after a ban are dropped) and the page shows the line about kicking or banning by itself.
46b. When a staff member presses Ping me for urgent cards, then they're on the list; a non-staff member's press is
     refused; a sixth person gets "The ping list is full".

**Builder-eval tasks**

47. "Make me a moderation bot that also bans for advertising": the builder starts from `moderation`, sets the `spam`
    rule or `invites` response, and leaves the rest of the defaults.
48. "No politics in my server": the builder adds a rule to `DEFAULT_RULES` with good wording, not a word list.
49. "Ban people at 3 warnings": the builder changes the `steps` default to "2 = 1h, 3 = ban" and nothing else.

---

## 14. Scope

**v1 must have** (the founder's five first: rules the server customises, a response per rule, delete and say why by
default, the flagged count on staff's card, a staff-only card with Ban and Undo):
the rule model with the 10 code checks and 7 AI rules; the hot path as in §8, with the clean-text skip; inline and
batched AI with the second look, and hits batched when behind; `GENTLE` (whichever option the founder picks) and rule
trials; responses, first time forgiven, strikes and steps; removal, Unsure, safety, urgent, staff action and summary
cards with Undo, Right call, Time out, Kick, Ban and History, and the hourly caps; the urgent ping list; undo with the
put-back embed and bounded learning; the channel note and DMs; appeals by DM with Check my appeal, and the
`tickets:open` path; raid signs from messages and joins on core's raid state, raid mode and the raid card; the server
log (deletes, edits, bulk deletes, joins, role, staff and server changes); `/mod setup`, `/mod rules` (add, edit,
test, import, strikes page) and the 8 other commands, with timed bans; the AI budget pause and saving mode; the
breaker guards; the `sooner` core change.

**Built but off in v1**: lockdown (`LOCKDOWN`), with slowmode for what a lock can't cover.

**Later**: Discord AutoMod blocks as cases; `/report` for members; an image check for new accounts; "who deleted it"
from the audit log; anti-nuke; impersonator check; per-server AI caps by default for public bots; pre-screening
(`event.screened`) once it ships; locking roles' overwrites, once `setPermissions` keeps what it doesn't name.

**If v1 must be smaller**, cut in this order: lockdown (it's off anyway; keep the raid card's how-to); rules import
(add rules by hand); the Strikes page (the text setting stays); timed bans; learned examples (keep the threshold
nudge); saving mode (keep the pause); the server log (keep the cache for undo and context); appeals for bans after a
ban (keep appeals for strikes and timeouts). Never cut: undo, the second look, strike expiry, the hourly caps and
summary, the budget pause, or the breaker guards.

---

## Review

Reviewed 2026-10-28 by a spec critic, against the SDK (`src/runtime/bot-sdk.d.ts`), camel's host code where the SDK
is silent (`src/discord/host.ts`, `breaker.ts`, `personas.ts`, `dispatcher.ts` on main), camelRun's decisions guide,
and the tickets, verification and welcome specs.

**What changed, and why**

- **A summary and three founder decisions at the top**, so the spec can be judged in one read.
- **Gentle start is now a choice, not a given** (decision 1): options A (yours), B (written) and C, one config line
  (`GENTLE`) each, with what each costs in mistakes and in staff work.
- **Cost was about 3 times too low.** The original priced a 7-question first pass at the price of 3 short questions.
  With the default rules' words it is about 1,500 tokens, $0.00006. So about 4 cents per 1,000 messages, and $5 covers
  about 130,000 messages a day, not 400,000. A busy 50,000-member server (about $7.70 a day) would lose the AI by
  mid-afternoon, so: a skip for text already judged clean (no extra query), learned examples only in the second look
  (they'd have doubled the first pass), and a **saving mode** near the budget that checks only riskier messages.
- **Undo can't post as the member**, and shouldn't. The SDK has no name or avatar per message. Undo now posts the
  bot's embed with their name, picture and words, marked "put back by staff", and never puts back a `minors` message.
- **Telling a banned member the appeal's answer didn't work.** `dm` needs a shared server, and `edit` on a DM message
  throws outside an event in that DM (host.ts `#checkChannel`). Now the DM gets **Check my appeal**: the member's own
  press answers and edits it.
- **Lockdown couldn't restore exactly.** `setPermissions` writes only the permissions the SDK names, and `getChannel`
  shows only those, so rewriting a role's overwrite would silently drop others; `unlockChannel` can't put back an
  explicit allow. Lockdown now locks only where that's exact and uses slowmode elsewhere. It is also **off by
  default** (`LOCKDOWN`), since it asks servers for Manage Roles, per your rule on permissions.
- **Raids and the batch.** Behind, code-check hits now wait for the batch too (a raid is all hits), so the bot drains
  its queue before camel sheds messages. Deleting a raid's messages could trip the 500-message breaker, which would
  also stop bans; past 300 the bot leaves them to the ban button, whose "delete their last day" counts one per member.
  Breaker margins at 300, 400 and 480, all in one file (`act.ts`). Raid mode is core v2's shared state.
- **Quieter big servers.** Cards merge per member across rules, stop at 30 an hour, and the rest go into the hourly
  summary with Put one back. Staff's own actions in Discord go to the log, not the cards.
- **Learning is bounded and visible**: smaller step for It's fine, examples expire in 90 days and name who taught
  them, the safety rules never learn, and examples can't reach the first pass.
- **Safety rules**: urgent cards ping an opt-in list (the owner first), since bots can't ping roles. The safety card
  gains **Send them support**, a kind DM with findahelpline.com (Discord's own wellbeing pages point to it) that only
  a staff press sends. The minors card says how to report the account once the message is gone.
- **A permission hole**: buttons can't check Discord permissions, and core's staff roles may include ticket helpers,
  who could then ban through a card. New setting "Roles that can kick and ban".
- **Smaller fixes**: "kys" in the word list (the AI skips texts under 4 letters); temp bans; a Strikes page with
  selects instead of typing "2 = 10m"; staff-facing "Built-in checks"; the rule page leads with what most owners
  change; copy rewritten where lines joined with colons; setup counted "channels this week" from a one-day cache;
  the `/camel add … all_channels` instruction couldn't be verified, so setup points to the bot's page; the cache's
  row cap was about 110 MB with its indexes, more than the database holds, and is now 150,000 rows (about 55 MB);
  appeals to tickets use the `tickets:open` / `tickets:close` events from tickets' §5.9.
- **Seams pass** ([seams.md](seams.md), 2026-10-28): the appeal reads `tickets:open`'s answer from `emit` and keeps
  the ticket number for `tickets:close`; `raid:ended` lifts the holds; setup's staff roles step shows General's roles
  until core can write them; Import can start from welcome's rules; an `api` with `joinLog(guild)` for welcome; only
  `setup` gets a fallback name.

**For the founder** (also at the top)

1. Gentle start: A, B or C. If asked, the critic would pick C: it keeps your "delete and say why" from minute one,
   and the costly mistakes (strikes, timeouts) wait until staff answers have tuned the rules. B's cost is staff work
   in big servers; A's is public mistakes in small ones.
2. Protect minors: delete at once (written) or leave it up 10 minutes so staff can report the message to Discord.
3. Urgent pings: the owner on the list by default (written), or nobody until someone opts in.

**Disagreements with the original author**

- The author made raid lockdown on by default ("asks staff, then locks by itself in 5 minutes"). The permission rule
  makes it opt-in; the trade is a weaker raid answer out of the box (timeouts and holds, no locks) for not asking
  every server for Manage Roles.
- The author posted a card for every staff action in Discord; the critic moved them to the log as noise.

**Still weak**

- Every cost figure is an estimate from the token formula; the first preview should log real `costUsd` per call, and
  saving mode's estimate depends on `AI_BUDGET_USD` matching the bot's real budget.
- Batch speed depends on camelRun's 16 parallel decisions per account per node, shared by every bot there.
- The thresholds (0.75, 0.90, 0.97) are guesses until tuned on real servers' undo rates.
