# Seams: how the template modules fit together

One bot is often several modules: moderation with tickets, an all-in-one with giveaways, economy and leveling. This
file is where they meet. Each spec says what its module does; this file says what modules tell each other, what they
read from each other, which names they use, and who owns what they share. When a spec and this file disagree, this
file wins and the spec is fixed.

Core v3 (`templates/lib/core/`, `CORE_VERSION` 3) is built: its README is the API modules are written against. Its
types are in `events.ts` (events, answers, registry) and `module.ts` (`Core`, `Module`); `events.ts` matches this
file. A module that adds an event or a read adds it in both places.

## 1. Catalog: ids and order

`order` is a module's place in `compose([...])`, lower first. The assembler sorts by order, then id. Order matters
for three things: a module that returns `STOP` must come before the modules it hides a message from; the AI modules
come last; and agents (section 2). Every order is unique, so the list reads one way.

**Bundle budget.** Core is 160 KB at most, with the typed-time parser (when.ts) a module pulls in. A module's own
bundled code (its bot's bundle less core alone's) is held to its tier, which was raised on 2026-11-02 to 200/160/120 KB, from 90/60/45, and the script limit to 4 MB from 1 MB. Since 2026-11-18 bundles are whitespace-stripped (about a fifth smaller), and every budget here is 0.8 of what it was (160/128/96 KB tiers, core 160 KB, ceiling 240 KB, moderation 320 KB), so a module holds the same code and the room freed goes to the all-in-one. A bundle is compiled
once per version and every event reuses it, so a bigger script costs memory while the version runs and a few tens of
milliseconds at publish, and nothing per event. These budgets are about the bot staying readable, not about a runtime wall.
Every must-have is built; code is tightened for reading, never packed; a module aims for its tier, cuts its spec's section 14
"later" items in order before going past it, and may reach its ceiling when it has more to do than its tier allows, reporting
its size (`BUNDLE_BUDGET` in the harness). `tests/templates.test.ts` prints each. A tier is how much of its kind a template
covers: the more popular the kind, the more it does. A module's ceiling is 240 KB; moderation, the flagship (a quarter of all
published bots, the fullest spec), has 320 KB; trivia's question bank is data beside its code, 200 KB on top of its tier. The
commonest all-in-one (`ALL_IN_ONE` in the harness: moderation, welcome, leveling, tickets, verification, economy, giveaways,
character) must leave 512 KB of the 4 MB limit for the bot's own code.

| Order | Module id | Spec | Tier (budget) | Needs | Why here |
|---|---|---|---|---|---|
| 10 | `moderation` | moderation.md | flagship (320 KB) | | Deletes and `STOP`s first, so nothing counts a removed message. |
| 12 | `logs` | (built: `templates/lib/logs/`, its README) | 3 (96 KB) | | The server log, split out of moderation. Right after it: with moderation in the bot it hears `moderation:deleted` and `moderation:edited` and keeps nothing itself; alone, its message handler only keeps text for its log and never `STOP`s. |
| 20 | `verification` | verification.md | 2 (128 KB) | | No message handler. Before welcome, which waits on it. |
| 25 | `roblox` | roblox.md | 1 (160 KB) | | Passive message handler (never `STOP`s). After verification, whose gate it serves; before welcome, so a joining linked member has roles first. |
| 30 | `welcome` | welcome.md | 1 (160 KB) | | No message handler. |
| 50 | `leveling` | (built: `templates/lib/leveling/`) | 1 (160 KB) | | XP for every message moderation let through. |
| 55 | `economy` | economy.md | 2 (128 KB) | | Chat coins, after moderation. |
| 56 | `giveaways` | giveaways.md | 3 (96 KB) | | No message handler. |
| 57 | `collecting` | collecting.md | 3 (96 KB) | | Drops count messages, after moderation. |
| 60 | `tickets` | tickets.md | 1 (160 KB) | | |
| 62 | `applications` | applications.md | 1 (160 KB) | | Reads messages in its own threads. |
| 63 | `store` | store.md | 3 (96 KB) | `tickets` | After tickets. Reads its own order tickets' messages. |
| 64 | `trivia` | games.md | 2 (128 KB) | | `STOP`s replies to its question card, before any chat module. |
| 65 | `voice` | voice-character.md (file name kept) | 2 (128 KB) | | `firstAgent: true` (section 2). Answers only addressed messages. |
| 66 | `counting` | games.md | 3 (96 KB) | | |
| 68 | `dice` | games.md | 3 (96 KB) | | |
| 69 | `announce` | events.md | 2 (128 KB) | | Scheduled posts and reminders (split from events, 2026-10-29). |
| 70 | `events` | events.md | 2 (128 KB) | | Events with sign-ups. Does not use announce (catalog `needs` is empty). |
| 71 | `roster` | rp-community.md | 3 (96 KB) | | No message handler. |
| 72 | `discipline` | rp-community.md | 3 (96 KB) | | No message handler. |
| 73 | `shifts` | rp-community.md | 3 (96 KB) | | No message handler. |
| 74 | `sessions` | rp-community.md | 3 (96 KB) | | No message handler. |
| 75 | `erlc` | rp-community.md | 3 (96 KB) | | Opt-in plug-in. Hears `erlc` events. |
| 76 | `streams` | streams.md | 3 (96 KB) | | No message handler. Hears `twitch` and `feed` events. |
| 78 | `helpdesk` | ai-helpdesk.md (file name kept) | 2 (128 KB) | | `STOP`s the help-channel questions it judged, before the character. |
| 80 | `character` | ai-character.md | 1 (160 KB) | | Answers last. The commonest single-purpose kind (162 bots). |
| last | `custom` | | | | The bot's own code (`lib/core/README.md`). |

Tiers stated in the specs: economy 2; giveaways, collecting, store, rp-community and streams 3; welcome 1; roblox 1
(13% of published bots are Roblox bots). events.md says 3, but since the split announce and events are 2 each. The
character moved to tier 1 on 2026-10-29: it is the commonest single-purpose kind. Logs is tier 3 (the harness's
default; built at about 15 KB). The harness's `BUNDLE_BUDGET` holds
every tier, and the commonest all-in-one (`ALL_IN_ONE`) must leave 64 KB for the bot's own code. The rest are set here
by how common the kind is (tickets 20% of published bots, moderation and welcome the most common; mini-games 13%,
verification, voice and the AI ones 8-10%; applications 5%).

Combos: `games` = trivia, counting, dice. `rp-community` = applications, roster, shifts, sessions, discipline (erlc
only on request).

Changed here: giveaways 55 → 56, store 65 → 63, and the RP modules 64-69 → 71-75. Ties sort by id and work, but
three ties (economy and giveaways, store, voice and discipline, trivia and roster) made "what comes first" a puzzle.
Nothing depended on those places.

## 2. Agents

Three modules have agents in v1. No other module declares one (trivia, giveaways, economy, events and collecting
offer tools later).

| Agent | Module | Place | Notes |
|---|---|---|---|
| `voice` | voice | first | The module sets `firstAgent: true`. camel's voice uses the bot's first agent as the call's persona. Compose puts it first whatever the order, and refuses two modules that both want it. |
| `helpdesk` | helpdesk | then compose order | Its own answers in help channels and `/faq ask`. No tools. |
| `character` | character | then compose order | Text chat. |

A bot with all three declares `voice`, `helpdesk`, `character`, in that order. A test checks that a composed bot's
first agent is `voice` whenever voice is in it.

**One persona shape.** Voice and the character read the same `CHARACTER` constant from `persona.ts`. The fields
voice reads, and both files have: `name`, `names` (lowercase; voice's wake words), `oneLine`, `personality`,
`spoken` (how it sounds aloud, one sentence), `language` ("" answers in the language it's spoken to), `rules` and
`restText`. The character's has more (backstory, likes, examples…), which voice ignores. Voice's `GAMES` stays its
own constant. There is no `voiceStyle`, no separate `LANGUAGE` and no `VOICE_PERSONA`. With both modules, voice's
`persona.ts` is `export { CHARACTER } from "../character/persona.ts";` plus its `GAMES`, and its `instructions.ts`
includes the character's `SHARED_RULES` (from `../character/instructions.ts`). These are the only places a module's
file reads another's, since agent instructions and wake words are built at load, before any event or registry.

**Tools across modules.** The help desk's `search_notes` and `ask_staff` go on the `voice` agent's `tools` and in the
character's `EXTRA_TOOLS` when those modules are composed with it. No two modules declare a tool of the same name.

**When both the help desk and the character are in a bot**, the help desk owns help channels and the character owns
chat channels and everything else (mentions, replies, DMs, greetings). camel-builder sets the help desk's
`CHAT_MODULE = true`, so its `answerAddressed` starts off. The help desk (78) returns `STOP` for each help-channel
message it judged a question, answered or not, so the character (80) never answers it too. A channel picked as both a
help channel and a chat channel is a help channel: the character's settings page says so.

## 3. The bus

`core.emit(name, data)` runs every module's `on: { [name]: handler }`, in compose order, in the same event and
transaction. It returns the listeners' answers, in that order, leaving out those that answered nothing:

```ts
const [answer] = await core.emit("tickets:open", data);   // { opened: { number, channel } } or { refused: "…" }
await core.emit("trivia:points", data);                    // nothing to answer: fire and forget
```

Rules every module keeps:

- **Names** are `<owner>:<what>`, where the owner is the module whose thing it is. Something that happened is in the
  past tense (`tickets:opened`, `leveling:level-up`, `verification:verified`). A request to the owner is a verb
  (`tickets:open`, `economy:reward`, `collecting:give`): the requester emits it and the owner listens. A question the
  owner asks the others names what it asks for (`roster:profile`, `shifts:may-clock-in`). No `data.result` and no
  `data.out`: answers come back from `emit`.
- **Data** always has `guild`. People are user ids, with `name` (their display name) where a listener shows or
  records them. Three events carry a person as an object (`tickets:open`'s `user: { id, name }`,
  `verification:verified`'s and `roblox:linked`'s `user: { id, name, avatar }`).
- **Emit after your own writes**, so a listener sees things as they are now.
- **A listener acts only on its own things**: tickets whose `from` is its id or whose type it brought, applications
  whose position gives its role.
- **Failures.** Each listener runs in its own savepoint: a throw is logged, counted in /settings and undone, and the
  emitter and the other listeners go on. Each module's whole part of an event is one transaction: if the emitter's
  part fails after it emitted, what its listeners wrote is undone with it (a charge with a purchase).
- **Loops.** A listener may emit, three deep at most: past that the event is dropped and logged.
- **Hooks are not events.** `settingsChanged`, `recheck` and `sweep` are hooks on the module (section 5), not bus
  events.
- **Writes are events, reads are the registry.** Anything that changes another module's data (a grant, a reward, a
  note saved) is a request on the bus; `core.module(id)` only reads.

### 3.1 Every event

`→` is what the listeners answer. A module listed under "Listens" listens only when it is in the bot; with no
listener nothing happens.

**Core**

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `raid:started` | `{ guild, since, until, by, reason }` (`by`: a module's id or a person's) | core, when `core.raid.start` starts one (verification, moderation) | moderation (its raid card, when another module started it), verification (a log line; its check gets stricter) |
| `raid:ended` | `{ guild, since, endedAt, by, quiet }` (`quiet`: it ended by itself) | core | moderation (edits its card), verification (a log line), welcome (gives the join roles it held) |

To know whether raid mode is on now, a module reads `core.raid.get(guild)` (free after `core.settings` in the same
event) instead of listening: welcome, tickets, applications, helpdesk, character and voice do.

**Moderation**

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `moderation:case` | `{ guild, user, case, rule, kind }` | moderation, after each case | nobody in v1 |
| `moderation:deleted` | `{ guild, channel, messages: [{ id, user, name, text, at }] }` (`text` and `at` as moderation's message cache had them) | moderation, when people's messages are deleted and its cache knew them (not the ones it removed itself, which have cards), and after each `/mod purge` | logs (one entry, with a .txt for a bulk delete) |
| `moderation:edited` | `{ guild, channel, message, user, name, before, after }` (`message` the message id) | moderation, when a cached message's text changed (a link preview loading is not an edit) | logs (before and after) |

**Logs**

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `logs:use-channel` | `{ guild, channel }` → `true` when it took the channel | moderation, from `/mod setup`'s server log step (Make a private #server-log, or a channel staff pick) | logs (sets its Server log setting) |

With moderation in the bot, logs keeps no message cache of its own: moderation's tells it through the two events above.
Alone, logs keeps the text itself (`logs_messages`, only while a log channel is set).

**Verification**

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `verification:verified` | `{ guild, user: { id, name, avatar }, via, newHere }`. `via`: `emoji`, `button`, `question`, `roblox`, `minecraft`, `staff`, `application`, `before-setup`, `returning`, `manual`. `newHere` is false for `before-setup` and `returning`. | verification, on every pass (staff approvals and granted applications too) | welcome (its card, when Welcome them waits for verification), roblox (a check of that member) |
| `verification:grant` | `{ guild, user, by }` → `true` when it let them in | applications, at Accept, when the position's roles include verification's Verified role (`verifiedRole(guild)`) | verification (gives the Verified and Also give roles, takes the Unverified role, records `via: "application"`, emits `verification:verified`) |

**Roblox**

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `roblox:linked` | `{ guild, user: { id, name, avatar }, account: { id, name, displayName }, first }` (`first`: never linked here before) | roblox, when a member's link is new here or changed | nobody in v1 |
| `roblox:rank-changed` | `{ guild, user, account, group, from: { rank, name }, to: { rank, name }, by, reason }` (`user` null for someone not in Discord; `by` a staff id, `applications:<n>`, a module id, or "" when seen on Roblox) | roblox, after each group rank it set or saw | nobody in v1 |
| `roblox:set-rank` | `{ guild, user, rank, by, reason, from }` (`rank` a number or a rank's name) → `{ ok: true, from, to }` or `{ ok: false, text }` | the bot's `custom` | roblox (with `RANKING` and a key) |
| `roblox:sync` | `{ guild, user }` → `{ text }` | the bot's `custom` | roblox (a check now) |

**Leveling**

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `leveling:level-up` | `{ guild, user, name, level, from }` (`from`: the level before) | leveling, at the end of `earnXp`, when chat takes someone to a higher level. Staff XP changes emit nothing. | economy (`level × 100` coins) |

**Tickets.** Four in, three out (tickets.md 5.9).

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `tickets:open` | `{ guild, user: { id, name }, type, from, ref, heading?, answers?, lines?, rows?, channel?, answer }` → `{ opened: { number, channel } }` or `{ refused: "the sentence" }` | moderation (`appeal`), store (`order`), giveaways (`prize`), economy (`request`) | tickets |
| `tickets:update` | `{ guild, number, heading?, lines?, rows?, side? }` (`side`: `"staff"` or `"member"`, counted as that side writing now, since button presses aren't messages: `"member"` makes it wait on staff) | store | tickets |
| `tickets:close` | `{ guild, number, by, reason, outcome }` | moderation, store | tickets |
| `tickets:ping` | `{ guild, number, text }` | store | tickets |
| `tickets:opened` | `{ guild, ticket }` | tickets | nobody in v1 |
| `tickets:closed` | `{ guild, ticket, by, reason }` | tickets | store (a waiting order is cancelled), economy (a request is done) |
| `tickets:rated` | `{ guild, ticket, stars, comment }` | tickets | nobody in v1 |

`ticket` is `{ number, type, opener, channel, from, ref, status, claimedBy, outcome, rating }`. `answers` is at most 5
`{ label, value }`; `lines` at most 3; `rows` one row of the emitter's own buttons.

**Applications**

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `applications:sent` | `{ guild, number, user, name, position: { id, name } }` | applications, at Send | nobody in v1 |
| `applications:decided` | `{ guild, number, user, name, position: { id, name }, outcome: "accepted" \| "denied", by, gaveRoles, tookRoles }` | applications, at Accept or Deny | roster (joins the department the roles name), roblox (with Rank from accepted applications on: sets the group rank of a single-rank bound role it gave, or keeps it pending), the bot's own `custom` module (a coin bonus, through `economy:reward`) |
| `applications:reopened` | `{ guild, number, user, name, position: { id, name }, by, was }` | applications, at Reopen | roblox (drops a pending rank from that application) |

**Economy.** Other modules pay and charge through these two requests. Nobody imports economy's ledger.

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `economy:reward` | `{ guild, user, name, amount, from, note? }` → `{ balance }` | giveaways (a coin prize: an example in its `onWin`, which pays nothing by default), collecting (recycling), the bot's own `custom` module (shift pay, a hiring bonus) | economy |
| `economy:charge` | `{ guild, user, name, amount, from, note? }` → `{ ok: true, balance }` or `{ ok: false, text }` | giveaways (an entry fee: a place marked in `joinClick`, off by default), collecting (making, a bought pull) | economy |

`from` is the asking module's id: economy's history shows it ("Got 🪙 140 from collecting. Recycled 14 extras."). A
reward is never multiplied and reaches frozen members. A charge is refused, with the sentence to show, when they're
short or frozen. With no economy in the bot nobody answers (`emit` gives back `[]`), and the asker treats a charge as
refused ("Coins aren't on in this server.") and a reward as not paid.

Economy listens to `trivia:points`, `leveling:level-up` and `tickets:closed`. It emits `tickets:open`, and later
`economy:bought` and `economy:used`.

**Games**

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `trivia:points` | `{ guild, user, name, points, reason: "round" \| "daily", players, rank }` | trivia, once per scorer at a round's end, and after a right daily answer (`players` 1, `rank` 1). Staff changes emit nothing. | economy (1 coin for 10 points; a round pays only with 2 or more players, a daily answer always), collecting (with `TRIVIA_PULL` on: a round's winner gets a pull's worth) |
| `trivia:guess` | `{ guild, channel, user, name, text, at, via: "voice" }` → `true` when it counted | voice's `speech` handler, for each thing said in a call, when trivia is in the bot (trivia counts it only while a typed round runs in that channel) | trivia |

**Collecting**

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `collecting:found` | `{ guild, user, name, item, rarity, how, first }` (`how`: pull, drop, made, swap, staff, prize) | collecting | nobody in v1 |
| `collecting:completed` | `{ guild, user, name, set }` | collecting | nobody in v1 |
| `collecting:won` | `{ guild, user, name, wild }` | collecting | nobody in v1 |
| `collecting:give` | `{ guild, user, name, item?, count?, from }` → `{ given: [{ item, first }] }` or `{ refused: "the sentence" }` | giveaways (an item prize: an example in its `onWin`, nothing by default) | collecting |

**Events**

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `events:going` | `{ guild, event, title, user, name }` | events, when someone presses Going (not a repeat press, not going → maybe → going, not a waiting-list move) | nobody by default |
| `events:started` | `{ guild, event, title, going }` (`going`: user ids) | events, at an event's start | nobody by default (leveling or economy rewards go in `custom`) |

**Welcome**

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `welcome:welcomed` | `{ guild, channel, people: [{ id, name }] }` | welcome, after it posts a welcome card or a group card (never a wave card) | character (with `WELCOMES` on: one line in its voice under the card), collecting (with `STARTER_ITEM` set: a starter for each person) |

**Character**

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `character:remember` | `{ guild, user, name, text, from }` → `{ saved: true }` or `{ saved: false, why }` | voice (its `remember` tool) | character (its note rules: 25 a person, 120 characters, memory off refuses) |
| `character:forget` | `{ guild, user, contains?, from }` → how many it forgot | voice (its `forget` tool and `/voice forget-me`) | character |

**rp-community** (inside the combo; each works alone, and the seams are off without the others)

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `roster:changed` | `{ guild, user, dept, kind }` | roster | shifts (clocks them out if they left the department they're on duty for), roblox (a nickname check, when its Nickname uses `{callsign}`) |
| `roster:left` | `{ guild, user, at }` | roster | shifts (the shift ends at the leave) |
| `roster:profile` | `{ guild, user, viewer }` → one line, or null | roster, drawing a member's card | shifts, sessions, discipline (only for those who may see the record) |
| `roster:suspend` | `{ guild, user, dept, until, case }` (`dept` null: all) → `{ taken, text }` | discipline | roster |
| `roster:restore` | `{ guild, user, case }` → `{ given, text }` | discipline | roster |
| `roster:forget` | `{ guild, user, by }` | roster's Delete records, or the Delete button of shifts or discipline in a bot without roster | every RP module |
| `shifts:may-clock-in` | `{ guild, user, dept }` → a refusal sentence, or null | shifts | discipline |
| `shifts:ended` | `{ guild, user, name, dept, ms, endedBy }` | shifts | nobody in the combo (shift pay: `custom`, through `economy:reward`) |
| `discipline:suspended` | `{ guild, user, dept }` | discipline | shifts (clocks them out) |
| `sessions:started` | `{ guild, n, host }` | sessions, when a session goes live | nobody in v1 |
| `sessions:ended` | `{ guild, n }` | sessions | shifts (with `endWithSession`: clocks everyone out) |
| `erlc:status` | `{ guild }` → `{ players, max, queue, code }`, or null (not connected, or the game didn't answer) | sessions, at its `refresh:{n}` timer while a session is live | erlc (from `ctx.roblox.erlc`'s shared read) |

**Streams**

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `streams:live` | `{ guild, channel, message, platform, streamer: { key, name, url }, member, title, game, list: "server" \| "members" }` (`member`: the linked member for members' channels, else null; `title` null when it was left out) | streams, after each live alert it posts (not a Back live edit, not a test) | character (with `STREAM_LINES`, proposed in streams.md), the bot's own `custom` module (a reward through `economy:reward`) |
| `streams:video` | `{ guild, channel, message, streamer: { key, name, url }, title, url, short }` | streams, after each new video post | character (with `STREAM_LINES = "all"`) |
| `streams:ended` | `{ guild, platform, streamer: { key, name, url }, member, ms }` | streams, when a live alert ends | nobody in v1 (`custom`, for a role while live) |

## 4. The registry

`core.module(id)` gives what another module lets others read, or `null` when that module isn't in the bot (or its
migration failed). Reads only: anything that changes another module's data is an event. Each module declares
`api(ctx, core)`, made once per event with its own `ctx` and `core`, so callers pass neither:

```ts
const level = (await core.module("leveling")?.levelOf(guild, user))?.level ?? 0;
```

`null` is also how a module finds out whether another is in the bot. A module others need to detect has an entry
here, even a small one.

| Module | Function | Gives | Read by |
|---|---|---|---|
| leveling | `levelOf(guild, user)` | `{ level, xp }`, or null (no XP yet: level 0) | giveaways (level rule), collecting (`NEEDS_LEVEL`), applications (minimum level, later) |
| leveling | `rewardRoles(guild)` | the roles levels give | welcome (refused in menus and join roles), economy (kept apart from shop roles), roblox (refused as binds) |
| tickets | `isTicketStaff(guild, user, type?)` | boolean: owner, General's staff roles, the type's team, else Ticket staff | store (`"order"`) |
| tickets | `ticketIn(guild, channel)` | the ticket in that thread or channel, or null | anyone (unused in v1) |
| tickets | `getTicket(guild, number)` | that ticket, or null | anyone (unused in v1) |
| tickets | `faqText(guild)` | the config FAQ and the typed one | helpdesk (a one-time import) |
| helpdesk | `notesFor(guild, text, maxChars)` | the best notes for `text` as "Q: …\nA: …" blocks | tickets (its FAQ) |
| helpdesk | `handoffFor(guild, user)` | `{ question, answer, link }` from their last Ask the staff in 15 minutes, or null | tickets |
| helpdesk | `noteCount(guild)` | how many notes | tickets (its setup card) |
| verification | `verifiedRole(guild)` | the role that opens the server, or null before setup | welcome (refused in join roles and menus), applications (which positions ask `verification:grant`), giveaways and store (as role rules), roblox (its gate, and refused as a bind) |
| roblox | `account(guild, user, { live? })` | `{ id, name, displayName, via, inGroup, rank, rankName, checkedAt }`, or null (not linked) | verification (the review card, lookup), roster (the member card's Roblox line and headshot), shifts (later), applications and tickets (later) |
| roblox | `namesOf(guild, users)` | `{ [user]: Roblox username }` for those linked, one query | roster (the panel's lines) |
| roblox | `check(guild, user)` | `{ ok: true, account }` or `{ ok: false, why, text, staffText }` | verification (its Roblox gate) |
| roblox | `discordOf(guild, robloxId)` | the member linked to that Roblox account here, or null | erlc (its players as members) |
| roblox | `boundRoles(guild)` | the roles it keeps in sync | welcome (join roles, menus), leveling (rewards), economy and store (shop and product roles), roster (refused as rank roles), applications (a position's roles, unless `ranksFromDiscord`) |
| roblox | `group(guild)` | `{ id, name, url }`, or null | anyone (unused in v1) |
| roblox | `ranksFromDiscord(guild)` | true when Rank from accepted applications is on and a key is saved | applications |
| roster | `rankRoles(guild)` | every department's rank roles | roblox (refused as binds) |
| roster | `callsignOf(guild, user)` | their callsign (first department), or null | roblox (`{callsign}`) |
| welcome | `rules(guild)` | the rules list, in order (strings; empty when none are written) | verification (its agree step, when built). Moderation's Import is meant to read it and doesn't yet. |
| moderation | `activeStrikes(guild, user)` | their active strikes here (0 when none), counted over the server's "strikes last" time | anyone (unused in v1) |
| logs | `joinLog(guild)` | `"all"`, `"new"` or `"off"`: which joins and leaves the server log shows (`"off"` with no log channel) | welcome (leaves out its own plain joined and left lines only when this is `"all"`) |
| logs | `channel(guild)` | the server log's channel, or null | moderation (its setup step shows it) |
| economy | `balanceOf(guild, user)` | coins, or 0 | collecting (cards show coins in place of shards) |
| store | `catalogText(guild)` | products, prices, stock, payment methods and terms, 6,000 characters at most | helpdesk, character (agent tools, later) |
| trivia | `currentQuestion(guild, channel)` | `{ number, of, text, choices, endsAt }`, or null | voice (its `trivia_question` tool) |
| trivia | `roundScores(guild, channel)` | `[{ name, points }]` of the round there | voice (its `trivia_scores` tool) |
| streams | `pingRoles(guild)` | the server's ping role and the channels' own ping roles (ids) | welcome (its 🔔 Pings preset may offer them, proposed in streams.md) |
| streams | `liveNow(guild)` | `[{ name, platform, url, title, game, startedAt, member }]` | anyone (unused in v1; voice's `server_info` later) |
| character | `persona` (a value, not a function) | `{ name, names, oneLine, spoken, language }` | anyone (unused in v1: voice reads the persona file at load, section 2) |
| character | `notesAbout(guild, user)` | that person's notes (strings) | voice (`recall`) |
| character | `serverNotes(guild)` | What it should know | voice (`server_info`) |
| character | `memoryOn(guild, user)` | false when the server or the person turned memory off | voice |

## 5. Hooks core v2 gives every module

- `settingsChanged(guild, changed)`: after staff change settings in /settings. `changed` names the module's own keys,
  or General's `core.timezone` and `core.staffRoles`, which every module hears. Not after `core.setSetting`.
- `recheck(guild, purpose)`: /settings' Recheck on one of its problems, after `post()`'s stop is cleared: resume what
  it paused.
- `sweep({ at, daily })`: hourly, bot-wide (core can't list a bot's servers), from one manifest schedule for all
  modules (`core:sweep`; `daily` on the first of each UTC day). Each module sweeps its own tables, which have
  `guild_id`. A module needs no manifest schedule of its own for tidying: economy's, collecting's and events' sweeps
  are this hook.
- Timers: `core.timers.set({ guild, kind, key, when, data, sooner })`. One row per kind and key: setting it again
  moves it (`sooner`: only ever earlier). A number over a year throws (a deadline goes in as a `Date`). An alarm does
  8 s of work, then the rest a second later.
- **A timer that throws.** Core deletes the timer before it runs the handler, and a throw undoes all of the
  handler's writes, a retry it set included. So "set the retry first" only holds when the risky part can't throw out
  of the handler: set the retry, then do the risky part inside `try` (or inside a `ctx.sql.transaction` the handler
  catches, which undoes only that part). A module whose occurrence must not be lost also has its sweep re-arm overdue
  rows (events' repair step).
- Each module's part of an event is atomic; `ctx.sql.transaction` nests (a savepoint).
- Time: `core.timezone(guild)` and `time.ts` (`zonedTime`, `zonedParts`, `localDate`, `nextRepeat`, `canonicalZone`).
  The typed-time parser `lib/core/when.ts` is built (events.md §8.2). Announce, events, giveaways and rp-community read
  typed times with it; no module keeps its own parser.

## 6. Commands

Every module's commands sit in its own group. Command events carry `event.group`, and core v2's compose routes by
group and name. The policy is `COMMAND_NAMES = "single-flat"` (decisions.md #6): a bot of one template module has its
commands without the group, and two or more are grouped. Previews name a grouped command with its group
("verify setup"). Two cases are planned:

- **Grouped (v1).** A name is unique within its group. `/mod setup`, `/verify setup` and `/welcome setup` live in one
  bot.
- **Fallback (names unique bot-wide)**, should routing ever go back to plain names. Only the names in the "Fallback"
  column change; everything else is already unique. (`"single-flat"` drops the group only for a bot of one module,
  where nothing can clash.)

A command with a form of its own (`modal:` on the command) needed a name unique bot-wide while its form's submit carried
only the name (announce's `post`, events' `plan`, the help desk's `note`). Since 2026-10-29 the submit carries the group too
(`event.group`), so it doesn't.

The names below are the same in both cases unless the Fallback column says otherwise. Names renamed earlier for a
clash stay renamed (`trivia play`, `trivia scores`, `count stats`, `fun coinflip`, `apply post-panel`,
`coins coin-history`, `coins change`), so a bot's commands don't change when routing changes.

**Who sees them.** Two kinds of staff command, one pattern each:
- **Admin commands** have `requires` with a Discord permission, so Discord hides them from members.
- **Staff-role commands** (core's staff roles, a team, reviewers, hosts) are shown to everyone, refused in code with
  a plain sentence ("Only the staff can see orders."), and their description starts "Staff:".
- Buttons, selects and form submits have no `requires`: check `event.permissions` for Discord permissions, or
  `core.isStaff` for configured staff roles (or the module's own rule).

| Module | Group | Commands (who) | Fallback |
|---|---|---|---|
| core | none | `settings` (Manage Server), `help` | |
| logs | none | no commands: staff pick its channel in /settings, or in `/mod setup` | |
| moderation | `mod` | `setup` (Manage Server), `rules` (Manage Server), `warn`, `timeout`, `history` (Timeout Members), `kick` (Kick), `ban`, `unban` (Ban), `purge` (Manage Messages) | `setup` → `mod-setup` |
| verification | `verify` | `setup` (Manage Server), `pending`, `lookup`, `raid` (Timeout Members) | `setup` → `verify-setup` |
| roblox | `roblox` | `verify`, `whois`, `game` (anyone), `update`, `rank` (staff roles: "Staff: …"; `rank` also Can change ranks), `setup` (Manage Server) | `setup` → `roblox-setup`, `rank` → `set-rank` (leveling has `rank`) |
| welcome | `welcome` | `setup` (Manage Server), `menu` (Manage Roles), `roles` (anyone) | `setup` → `welcome-setup` |
| leveling | `level` | `rank`, `leaderboard` (anyone), `xp` (Manage Server), `level-reward` (Manage Roles) | |
| economy | `coins` | `balance`, `daily`, `work`, `give`, `shop`, `items`, `coin-history`, `richest`, `flip`, `slots` (anyone), `change`, `manage` (Manage Server) | |
| giveaways | `giveaway` | `start`, `end`, `reroll`, `cancel` (staff roles: "Staff: …"), `list` (anyone) | |
| collecting | `collect` | `pull`, `collection`, `view`, `swap`, `battle`, `collectors` (anyone), `adjust`, `staff` (Manage Server) | |
| tickets | `ticket` | `panel` (Manage Server), `open`, `close` (opener or staff), `add-member`, `remove-member` (staff, or the opener with `MEMBERS_MAY_ADD`), `queue` (staff: "Staff: …") | |
| applications | `apply` | `post-panel`, `positions` (Manage Server), `records` (reviewers: "Staff: …"), `status` (anyone) | |
| store | `store` | `catalog` (Manage Server), `orders` (order staff: "Staff: …"), `purchases` (anyone) | |
| trivia | `trivia` | `play`, `stop` (the starter, staff or the owner), `scores` (anyone), `questions`, `points` (Manage Server) | |
| voice | `voice` | `join`, `leave`, `ignore-me`, `forget-me`, `notes` (anyone, some checked in code), `ignore` (Timeout Members), `forget` (Manage Server) | `notes` → `call-notes` |
| counting | `count` | `stats` (anyone), `restore` (Manage Server) | |
| dice | `fun` | `roll`, `coinflip`, `pick` (anyone) | |
| announce | `announce` | `remind`, `reminders` (anyone), `post`, `posts` (Manage Messages) | |
| events | `events` | `upcoming` (anyone), `plan`, `manage` (Manage Messages) | |
| roster | `roster` | `departments` (Manage Server), `member` (anyone; changes checked in code) | |
| discipline | `discipline` | `issue` (issuers: "Staff: …"), `record` (anyone for their own) | |
| shifts | `duty` | `clock`, `hours`, `top` (anyone), `shifts` (staff: "Staff: …"), `board` (Manage Server) | |
| sessions | `session` | `host` (hosts: "Staff: …"), `pings` (anyone) | |
| erlc | `erlc` | `connect` (Manage Server), `server` (anyone), `command` (Manage Server; only with `COMMANDS`) | |
| streams | `stream` | `setup` (Manage Server), `list` (anyone) | `setup` → `stream-setup`, `list` → `stream-list` |
| helpdesk | `faq` | `ask` (anyone), `note`, `notes`, `import-notes`, `export-notes`, `unanswered` (Manage Messages) | |
| character | `chat`, and `memories` alone | `memories` (anyone, also in DMs), `restart`, `quiet`, `say`, `intro` (Manage Messages) | |

Plain names two or more modules share: `setup` (moderation, verification, welcome, roblox, streams), `notes` (voice,
helpdesk), `rank` (leveling, roblox) and `list` (giveaways, streams). Those are the fallback renames. A new module
checks this table before naming a command.

## 7. Shared settings

**Core's General page** (shown when a module sets the flag):

| Setting | Key | Flag on the module | Read with | Who uses it |
|---|---|---|---|---|
| Staff roles | `core.staffRoles` | `staff: true` | `core.isStaff(guild, user, roles?)`, `core.staffRoles(guild)` | every module with a staff button: moderation, verification, welcome (join log), giveaways, tickets, applications, store, economy, rp-community, helpdesk, announce, events and trivia |
| Time zone | `core.timezone` | `timezone: true` | `core.timezone(guild)`; UTC until staff pick one | moderation, economy, giveaways, tickets, announce, events, trivia, collecting, shifts, sessions, helpdesk (weekly summary), character (the starter's daytime), voice (`server_info`) |

- `core.isStaff` and `fetchMember` need no manifest flag. A staff check by role asks servers for nothing.
- Modules don't write General's settings (`core.setSetting` changes the module's own). A setup flow that wants them
  (moderation's setup step 2, events' and announce's composers) shows the current value and says "Change it in /settings, General
  page." until core offers a writer (section 11).
- Members' own reminder time zones are announce's (`announce_people.zone`), not core's.

**Settings two modules both touch**

| Thing | Modules | Rule |
|---|---|---|
| The rules' words | welcome, verification, moderation | Welcome's list is the server's rules when welcome is in the bot. Verification's Rules text and Full rules channel are unused (help: "This bot's rules are on the Welcome page."). Moderation's rules are what it enforces; its Import can read welcome's list. |
| Agreeing to the rules | verification, welcome | Whatever lets people in. With verification, its check is the agreement and welcome's agreeing role is ignored (its help says so). Without it, welcome's I agree. |
| Join and leave lines | welcome, logs | Welcome leaves out its plain joined and left lines only when `logs.joinLog(guild)` is `"all"`. |
| Raid length | moderation (15 minutes after its last sign, 3 hours at most), verification (`Raid mode lasts`, 30 minutes) | Core keeps the later end: a start while on only moves the end later. |
| FAQ | tickets, helpdesk | With the help desk, its notes are the only FAQ; tickets' FAQ channel and typed FAQ aren't read (their help says so). |
| Answering mentions | helpdesk, character | With the character, the help desk's `answerAddressed` starts off. |
| What it should know, Memory | character, voice | With both, the character's settings; voice's `serverNotes` and `memory` leave voice's page. |
| Text replies | voice, character, helpdesk | With either AI text module, `TEXT_REPLIES = false` and voice's Answers when typed to leaves its page. |
| Quiet tickets | tickets, store | Unpaid orders end with tickets' Close quiet tickets after. The store has no timer setting. |
| Order staff | tickets, store | Tickets' Order team (else Ticket staff) on the Tickets page. |
| Verified role, join roles, menus | verification, welcome | Join roles and menus refuse the Verified role and leveling's reward roles. |
| Log channels | every module with one | Each has its own setting. Two may name the same channel. The server log is logs'; moderation's setup picks it through `logs:use-channel`. |
| The `moderation` queue lane | moderation, verification, welcome, applications | Shared, 100 a minute. Welcome holds join roles during a raid so moderation's raid timeouts go first. |
| Nicknames | roblox (`NICKNAMES`), roster (`NICKNAMES`) | With roblox's on, it is the bot's only nickname writer: roster's stays off, and its callsign reaches the name through `{callsign}`. |
| Roblox accounts | roblox, verification, rp-community | roblox's, from camel's link page. Others read `account`, `namesOf`, `check` and `discordOf`, never its tables. |
| The gate with Roblox | roblox, verification | With verification, its Verified role opens the server and roblox gives Roblox roles only to verified members; roblox's Role for linked members and panel are hidden. Alone, roblox's Role for linked members. |
| Roles kept in sync | verification (Verified), leveling (rewards), roblox (binds), roster (rank roles) | Each refuses the others' roles. Welcome, economy and store refuse all of them; applications refuses binds unless `ranksFromDiscord`. |
| Group ranks from Discord | roblox, applications | Only roblox calls `setRank`: its own command, an accepted application's single-rank bound role (with Rank from accepted applications on), and `custom`'s `roblox:set-rank`. Roster promotions setting group ranks are later (roblox.md and rp-community.md, section 14). |
| The `other` queue lane | roblox, roster (fetches without the intent) | roblox's checks; raid mode pauses its bulk ones. |
| camel's breaker | moderation, roblox, roster and anything else that bans, kicks or ranks | One per bot: rank changes and removals pause together. ER:LC's in-game kicks and bans (erlc, with `COMMANDS`) have camel's separate `erlc` kind. |
| Ping roles | welcome, streams | Proposed: welcome's 🔔 Pings preset offers streams' ping roles, and makes its own ping roles mentionable now that bots ping roles (`mentionRoles`, decision 16); welcome.md still says bots can't. |
| Feeds | streams, `custom` | camel allows 20 feeds a bot (100 an owner). Streams' YouTube channels use them, so a bot's own feeds share that cap. Each module's `feed` handler keeps to its own URLs. |

"Leaves its page" means the module's `hidden(guild, ctx, core)` leaves the setting out of /settings in that server
(core's README). Specs written before it say the help text says it isn't used; either is fine until each is built.

## 8. Default permissions

What each module asks servers for when added with no changes, and the switch (in `config.ts` unless noted) that asks
for more. `roles` (Manage Roles) is for giving and taking roles, never for staff checks.

| Module | Default flags (what servers are asked for) | Opt-in |
|---|---|---|
| moderation | `moderation` (Kick, Ban, Timeout, Manage Nicknames), `messages` (Manage Messages), `channels` (Manage Channels, Manage Threads), `audit`, `history`, `edits`, `members` | `ROLE_PINGS`: `mentionRoles` ("Ping a role" on urgent cards) |
| logs | `edits`, `members`, `audit` | |
| verification | `roles`, `members` | `CHANNELS`: makes #verify (Manage Channels, Manage Threads, Create Threads); `KICKS`: `moderation` |
| roblox | `roles`, `members`, `robloxRanks` (with `RANKING`, on: shown on the publish card, asks servers for nothing) | `NICKNAMES`: `moderation` (camel-builder turns it on when the bot already asks for it); `GAME_EVENTS`: `webhooks: [{ name: "roblox" }]` |
| welcome | `members`, `roles` | `WELCOME_DM`: `messages`; `INVITES`: `invites` (Manage Server) |
| leveling | `roles`, `members` | |
| economy | `roles` (shop roles) | change 11: `voice` (voice coins); later `members` |
| giveaways | nothing | `GIVEAWAYS_DM`: `messages`; a winner role: `roles` |
| collecting | nothing | `COMPLETE_ROLE`: `roles` |
| tickets | `channels`, `roles` (adding and removing people in a ticket, channel mode), `history` | `TRANSCRIPT_DM`: `messages` |
| applications | `roles`, `channels`, `history` | DM results: `messages` |
| store | `roles` (product and customer roles); tickets brings the rest | key DMs: `messages` |
| trivia | `history` | `TRIVIA_CHAMPION`: `roles` |
| counting | `history` | timeouts for wrecking a count: `moderation` |
| dice | nothing | |
| voice | `listen`, `speak` | `TALKS = false`: no `speak` |
| announce | `history` | `ROLE_PINGS`: `mentionRoles` (off); `DMS`: `messages`; `EVERYONE`: `mentionEveryone` |
| events | `history` | `ROLE_PINGS`: `mentionRoles` (off); `EVERYONE`: `mentionEveryone` |
| roster | `roles`, `members` | `NICKNAMES`: `moderation` |
| shifts (the on-duty role), discipline (suspension roles) | `roles` | `DM_NOTICES`: `messages` |
| sessions | nothing (hosts are checked with `fetchMember`, no flag) | |
| erlc | `erlc` (the private server's logs; asks servers for nothing) | the module itself is opt-in; `COMMANDS`: `erlcCommands` (shown on the publish card) |
| streams | `roles` (Notify me, Make a ping role), `mentionRoles`, `twitch`, `feeds` (YouTube, from `FEATURED`; the rest with `ctx.feeds.watch`) | `PING_EVERYONE`: `mentionEveryone`; `NOTIFY_ME = false`: no `roles` |
| helpdesk | `history`, `edits` | `ADDRESSED_ONLY`: `messageEvents: "addressed"` |
| character | nothing beyond reading and sending | `DM_CHAT`: `dmChat`; `HEAR_BOTS`: `hearBots` |

`messageEvents`: compose keeps `"all"` when any module with a message handler wants it; voice and `ADDRESSED_ONLY`
ask for `"addressed"`.

## 9. Who owns what

| Thing | Owner | The others |
|---|---|---|
| Raid mode (the state) | core (`core.raid`) | Verification starts it from presses and joins, moderation from message waves. Either's End raid mode ends it for all. |
| Raid response | moderation: timeouts for raiders, holding new accounts, its live card. It locks no channels: the card tells staff how to lock by hand. | Verification tightens its check. Welcome posts wave cards and holds join roles. Tickets and applications pause new members. The AI modules don't join in. Nobody locks anything. |
| The server log | logs (deleted and edited messages, joins and leaves, role changes, staff's actions, server changes) | Moderation tells it about deleted and edited messages (`moderation:deleted`, `moderation:edited`) and picks its channel in setup (`logs:use-channel`). Welcome reads `logs.joinLog`. |
| Who lets people in | verification when it's in the bot | Welcome's I agree otherwise. |
| The rules' words | welcome (its list, editor and 📜 Rules button `welcome:rules`) | Verification shows welcome's Rules button on its check card; alone, it keeps its own Rules text. |
| Agreeing to the rules | whatever lets people in (verification, else welcome) | |
| Staff roles, time zone | core (General page) | |
| Appeals | moderation (its card, and an `appeal` ticket through `tickets:open` when tickets is in the bot) | Tickets' default Appeal type is for members who appeal on their own. |
| The FAQ and notes | helpdesk's notes when it's in the bot | Tickets' FAQ otherwise. The character's What it should know is a few lines of server facts for chat, not a FAQ. |
| Help channels and chat channels | helpdesk owns help channels, character owns chat channels | |
| The persona file | `lib/character/persona.ts` when the character is in the bot, else `lib/voice/persona.ts` | Voice's `persona.ts` becomes `export { CHARACTER } from "../character/persona.ts";` and its instructions include the character's `SHARED_RULES` (files camel-builder writes, read at load). |
| Notes about people | character (`character_notes`) when it's in the bot | Voice saves and forgets through `character:remember` and `character:forget`, reads through the registry. Alone, voice keeps `voice_notes`. |
| Sessions | rp-community's `sessions`: a roleplay session's vote, live post, end and attendance, and its own card | |
| Scheduled posts and reminders | `announce`: posts staff write (now, later or repeating) and members' own reminders | Events' sign-up pings are events', not announce's. |
| Events | `events`: anything planned for a set time with sign-ups (a game night, a training, a planned session) | A planned session is an event; the host starts it with `/session host`, Start now. They share core's time zone and the ping format. |
| Birthdays | nobody in v1 | A later `birthdays` module. |
| Coins | economy | Others pay and charge through `economy:reward` and `economy:charge`. |
| Trades | nobody in v1 | Economy's two-sided trades are later. Coins never ride in a collecting swap. |
| Swaps | collecting (one item for one, or a gift) | Members send coins with `/coins give`. |
| Levels | leveling | Read with `levelOf`, never `leveling_members`. |
| Ticket threads, transcripts, reminders, quiet close | tickets | Store orders, appeals, prizes and requests are tickets of their own types. Applications run their own threads and are not a ticket type. |
| Applications | applications (rp-community's departments included) | Roster and `custom` listen to `applications:decided`; a position that gives the Verified role lets people in through `verification:grant`. |
| Discipline of staff | rp-community's `discipline` | Members' warnings, timeouts and bans are moderation's. |
| Roblox accounts and binds | roblox (from camel's link page) | Verification asks `check` for its gate; roster reads `account` and `namesOf`; erlc reads `discordOf`. |
| Group ranks | the Roblox group; roblox is the only module that changes them | Applications asks by giving a bound rank role (with the toggle on); `custom` asks with `roblox:set-rank`. |
| Nicknames | roblox when it's in the bot with `NICKNAMES` | Roster's callsign through `{callsign}`. |
| The game's status and in-game events | roblox, for a game the server makes | ER:LC private servers are rp-community's `erlc` (`ctx.roblox.erlc`, the `erlc` feed). |
| Stream alerts and the stream ping roles | streams | Others hear `streams:live`, `streams:video` and `streams:ended`. |
| Stream schedules | events (a repeating post or a planned event) | Streams posts no schedule. |

## 10. Staff checks, in one place

- Admin command: `requires: ["manageServer"]` (or the Discord permission the action needs). Hidden from members.
- Staff-role command: no `requires`, description starts "Staff:", refused in code.
- Staff button or select: `core.isStaff(guild, user, roles?)` (pass the roles when you fetched the member), or the
  module's own rule (tickets' `isTicketStaff`, applications' `canReview`, discipline's `canDiscipline`). Set
  `staff: true` so /settings shows General's staff roles.

## 11. Core v2: done in this pass, and still asked

Done: `templates/lib/core/events.ts` now matches sections 3 and 4 (`npx tsc -p templates` is clean). That is
`tickets:update`'s `side`; `heading` and `answers` optional on `tickets:open`; `name` on applications' events; the
economy, collecting, trivia, events, welcome and character requests; the rp-community events as the spec has them
(core's placeholders `roster:apply` and `discipline:issue` went); `Apis` for welcome, moderation, economy, store,
trivia and `character.memoryOn`. `character.persona` stays, though nothing reads it in v1: the persona is read at
load, from the file (section 2).

Also done: compose routes `webhook` events to the module whose hook is named `<id>` or `<id>-…` (af0ce75f). Since
7ccc00d8 it fans `feed` and `erlc` events out to every module with that handler (each keeps to its own feeds), joins
manifest `feeds` by URL, names one ER:LC key secret for the bot and joins the log kinds (an `erlc` handler alone gets
`erlc: {}`), and keeps `robloxRanks`, `erlcCommands`, `pins`, `scheduledEvents`, `manageEvents` and
`manageExpressions`. Modules hide settings with `hidden(guild, ctx, core)`.

Still asked:

- core's README says a timer should "set your own retry first", but a throw undoes that retry with everything else
  (section 5). Either the README says to catch, or core keeps a retry a handler set before it threw.
- A writer for General's settings from a module's setup (moderation's staff roles, events' time zone).
- `mayActOn` (the highest-role rule) as a shared helper: moderation and discipline both use it. Until then
  discipline keeps its own copy in `discipline/rules.ts`.
- events.ts gets the roblox and streams events (section 3.1), the roblox and streams `Apis` and roster's `rankRoles`
  and `callsignOf` (section 4), and `max` in `erlc:status`'s answer.
- Optional: a failure in a guild-less event or timer (`isolated()` with no server counts it under `""`) shows on the
  module's /settings page in every server, rather than in the logs only (streams' `twitch` and `feed` fan-outs).
