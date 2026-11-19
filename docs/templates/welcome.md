# Welcome and self-roles (`welcome`)

Everything a new member meets in their first minutes: a welcome card made for them, the roles they get on joining, a
Start here card with the channels to begin in and the rules, and role menus where they pick their own roles. Staff set
it all up inside Discord in about two minutes, with no code and no dashboard. Most of it also works when Discord
doesn't let the bot see members join.

Module id `welcome`, catalog `order: 30` (after moderation, before leveling), command group `welcome`, tables
`welcome_…`, customIds `welcome:…`, modals `welcome-…`. No message handler: it costs nothing per message.

Catalog summary (one line, for the builder's tool description):

> Welcome cards (one per person, shared when busy, no names or pings in a wave or raid, names checked first), a Say
> hi button, roles on joining, goodbyes, a join log, a Start here card with a channel guide and the
> rules (with I agree when nothing else lets people in), and role menus staff build in Discord (any, one, one for
> good, up to N; private pickers that show what you have).

---

## 1. Who it's for

**What people build.** From production (2026-10-28, 1,721 published bots, one-line summaries; summaries are short, so
every feature below is a lower bound):

- **233 bots include a welcome (13.5% of all), and 60 include self-roles. 259 have one or both.** 123 are mainly a
  welcome bot. It is the third most common kind of bot by mentions, after moderation and tickets.
- **It is rarely alone.** Next to welcome: moderation 84, tickets 79, verification 64, self-roles 60, games 33, server
  setup 26, leveling 25. Inside all-in-one bots, 39% include a welcome. So this module must compose cleanly, stay small
  in commands, and cost nothing on the message path.
- **Verification sits beside it.** 147 bots verify members; 52 of the 233 welcome bots do both. The seam (section 5,
  "Verification") matters.
- **What the summaries ask for.** The broad count (report of 2026-10-28): welcome message 88%, picking roles 42%,
  channel guide 24%, verification 22%, rules 21%. My stricter count over the 259: verification or a gate 25%, rules
  21%, explicit role menus 10%, "customizable message" 10%, a log of arrivals 8%, channel guide or introductions 8%,
  game or RP servers 7%, AI-written welcomes 4%, member counts 3.5%, goodbyes 3%, pictures or GIFs 2–3%, invite
  tracking 1.5%, DMs under 1%.
- **Platform use.** 222 of the 259 ask for `members` (joins), 178 for `roles`, 65 use forms, 21 reactions, 8 images.
  A third (88) run on their own Discord app, where the members intent is the owner's to switch on.
- **Servers are mostly small.** The median biggest server is 6 members (many are test servers). The biggest are 2,766,
  2,687 and 1,391 members. The defaults must be right for a 20-person friend group and still hold in a 50,000-member
  server during a raid.
- **Use and retention.** 91 of 233 welcome bots (39%) were used by someone other than their owner in the last 7 days
  (34% across all bots). But of the bots that are *mainly* a welcome and are over a week old, only 9% were used by
  others in the last 7 days, against 22% of all-in-one bots. A bare welcome message is easy to build and then
  forgotten; what lasts is the bundle (roles, guide, rules) that members keep touching.
- **What breaks today.** Hand-built welcome bots fail in ways this template prevents: posting where the bot isn't
  allowed (the top bot error overall, member events included), a hand-built join batch whose table was never made
  ("no such table: welcome_pending", 111 failures), and invite-tracking SQL that broke on a schema change (89).

**The jobs it does for a server.**

1. Make each newcomer feel noticed, once, without flooding the channel.
2. Point them to where to start: rules, roles, the main chat.
3. Give the roles everyone should have, and let members pick the rest themselves.
4. Get agreement to the rules, and hand off to verification when the server has it.
5. Tell staff who came and went, and when something is wrong (a raid, a role it can't give).

**Who touches it.**

- **The owner** describes the bot to camel-builder ("welcome people in #welcome, give them @Member, a color menu").
- **Staff** (Manage Server for setup, Manage Roles for role menus) set it up and change it in Discord.
- **Members** see the welcome card and Start here card, press Rules, I agree, Say hi and Pick your roles, and use role
  menus. They never type a command unless they want to (`/… welcome roles`, the same picker as Pick your roles).

## 2. What's out there

**How the most-used welcome and role bots work.**

- **Welcome messages** go to a channel, as text, an embed or both. Most also offer a DM on join, which their own guides
  advise leaving off. Placeholders are standard: the member's mention, name and id, the server's name, the member
  count (often as an ordinal, "8,102nd"), sometimes the inviter. Some pick from a pool of random lines.
- **Image cards** are the showpiece: a background, the round avatar, the name, "member #N". They are drawn on a canvas
  by the bot's own server. Custom layouts, fonts and backgrounds are usually paid.
- **Cleanup.** A few delete the welcome when the person leaves within minutes or days. A few have a greet button for
  other members. A few wait to welcome until the person passes Discord's rules screening or onboarding.
- **Goodbyes** are a line in a channel. Discord sends the same "member left" for a leave, a kick and a ban, so a bot
  that doesn't also watch bans says a friendly goodbye to a banned raider.
- **Join roles** are given at once or after a delay (minutes to days), for humans, bots or both. The better ones can
  wait for Discord's rules screening, because a role given early lets people skip it (admins report this; Discord's
  docs only say verification levels don't apply to members with roles).
- **Role menus** started as emoji reactions (at most 20 per message, silent failures, and menus that stop working
  after the bot was down or the message was deleted). Buttons and select menus replaced them: buttons 5 to a row,
  selects 25 options. Modes are similar everywhere: toggle; one at a time (picking another swaps it); add only; remove
  only; one choice for good; a limit per menu; "only members with role X may use it"; temporary roles (paid).
  Confirmations are private. A posted menu looks the same to everyone, so members can't see what they already have;
  the best pattern found opens a private picker with their current roles already marked.
- **Invite tracking** compares invite use counts on each join. It needs Manage Server, can't tell two joins at once
  apart, can't place vanity links or Discovery joins, and loses joins while the bot is down.
- **Join waves.** No mainstream welcome bot batches welcomes or goes quiet in a raid. Anti-raid is a separate feature
  (or Discord's own raid protection, which can require a CAPTCHA for an hour).
- **Sticky roles** (roles given back on rejoining within 30 days) exist in the bigger bots, mostly so people can't
  leave and rejoin to shed a punishment role.

**Discord's own features** (most need a Community server):

- **Onboarding**: questions before or after joining that give roles and channels; at least 7 default channels, 5 of
  them open for chat; Discord suggests about 6 answers a question. Members change answers in **Channels & Roles**, and
  find the rest in **Browse Channels**. Members finish onboarding before they can post. Discord recommends removing
  bot verification steps that block access, because they confuse new members.
- **Server Guide**: a welcome sign from the owner, 3–5 new-member to-dos, resource pages.
- **Rules Screening**: up to 16 rules to accept before talking, reacting or DMing members. Until then a member is
  "pending". Bots see the pending flag on join and an update when it clears.
- **The system join message**: a random line from a pool nobody can edit, with a "Wave to say hi" sticker button.
  Many servers leave it on, so a bot welcoming in the same channel doubles every welcome.
- **Links into these pages**: `<id:customize>` (Channels & Roles), `<id:browse>` (Browse Channels) and `<id:guide>`
  (Server Guide) render as links in a bot's message.

**What admins like:** free basics, a card with the member's picture, simple placeholders, one-at-a-time role groups,
private confirmations, waiting for rules screening, the welcome disappearing when someone leaves at once.

**What they complain about:**

- Paywalls on the basics: welcome messages, join roles, image layouts, goodbye channels.
- Dashboards that overwhelm beginners.
- Ping spam: the wave sticker pings the newcomer each time anyone presses it.
- Join roles that skip rules screening.
- "Why can't the bot give this role?" Role order causes most permission problems.
- Reaction menus that silently stop working.
- Welcome DMs that fail on closed DMs or feel like spam.
- Menus with too many roles.
- Two welcomes for one join (two bots, or a bot plus Discord's own).
- Member counts that include bots.

**What a template should do with Discord's features:** complement them. Most small servers aren't Community servers,
so for them this template *is* the onboarding. For Community servers it points to Channels & Roles and the Server
Guide instead of copying their questions, waits for rules screening when asked, and tells staff to turn off the
duplicate system join message.

## 3. Principles

1. **One welcome, sized to the moment.** The first join in a quiet spell gets its own card at once. Anyone joining
   after it waits for the next card and shares it, each pinged once: a minute later in a small server, up to 15
   minutes in a big one, so a busy #general isn't a wall of cards. A card for 10 or more people (a wave) names
   nobody, pings nobody and shows no pictures. While a raid is on (core v2's shared raid state, which moderation and
   verification start) every card is a wave card and join roles wait until it ends. Someone who leaves within 10
   minutes is taken off their card and gets no goodbye. Someone who comes back within a week gets their roles but no
   second card. A raid of 200 joins costs one message a batch and no AI.
2. **Members do the welcoming.** A Say hi button on every card. Each press adds a name to the card's last line ("👋
   Ann, Bo and 3 others said hi") by editing it, so nobody gets a new message or a ping, and the newcomer sees real
   people greeting them. Presses that come fast share one edit.
3. **Role menus that people understand.** Staff build them in Discord from Discord's own role picker, in a private
   panel with a live preview; presets make a color, pings, pronouns or region menu in one click. Members get a private
   picker where the roles they have are green with a ✓. Every rule (any, one at a time, one for good, up to N, only for
   members with a role) is said in plain words on the menu, and every refusal tells the member what happened and the
   staff how to fix it.
4. **It works without joins.** Discord doesn't always let the shared camelBot app see members join. The Start here
   card, the rules with I agree, role menus and `/… welcome roles` don't need it. While joins don't arrive, pressing
   I agree welcomes anyone who joined in the last week, with no setting to change. Setup checks whether joins arrive
   and says what works and what doesn't in plain words.
5. **Safe by default.** A name is checked before it is broadcast (a link check, then one `ctx.decide`): slurs and ads
   are left out of the card and shown to staff. Only the newcomer is ever pinged. Staff can't put a role above their
   own, a staff role, a level reward or the role that opens the server into a menu. The bot asks for Manage Roles
   only. DMs (Manage Messages) and invites (Manage Server) are off in code.
6. **Work with Discord, not against it.** Links to Channels & Roles and the Server Guide when staff want them; a delay
   before join roles for servers that use rules screening; a setup line telling staff to turn off Discord's own join
   message where it would double ours.
7. **Cheap and quiet for the bot.** No message handler. A join is a few queries, one Discord post and one decision
   (about $0.00001); in a wave it is one insert and no AI. Role actions go through core's queue under camel's caps,
   and members are slowed down before they can use up the bot's role actions for everyone.
8. **One owner for each job in an all-in-one bot.** The rules' words and the Rules button are welcome's. Agreeing to
   them belongs to whatever lets people in: verification when it's in the bot (one tap verifies and agrees), welcome's
   I agree otherwise. Join and leave lines belong to moderation's server log when moderation is in the bot. Raids
   belong to moderation and verification; welcome only goes quiet. Modules talk through core v2's event bus
   (`core.emit`, `on: { … }`) and its read-only module registry, never by importing each other.

**The design questions, answered.**

- **Quiet hours: none.** A welcome is for the person arriving now; one held until morning greets someone who has
  gone. The noise problem is solved by batching, wave mode and pinging only the newcomer. (A server that wants them
  asks camel-builder: a timer in `join.ts`.)
- **The inviter: not in v1.** Reading invites needs Manage Server, a big ask for a welcome bot, and two joins at once
  can't be told apart, so "invited by" would sometimes thank the wrong person in public. Later, behind INVITES, as a
  name, never a ping.
- **A generated image per member: no.** About 10 s and $0.01 a join, holding the bot's one event lane, and the text on
  it is unreliable. The card is a layout: the member's avatar beside the words, an optional banner or GIF below.
- **Who owns agreeing to the rules: whatever lets people in.** Verification's own spec has a rules step too, and two
  rules lists in one bot would drift apart, while two agree steps would make newcomers agree twice. So welcome keeps
  the rules' words (the list, the editor, the 📜 Rules button) in every bot. Without verification, welcome's I agree
  is the gate (it can give the role that opens the server). With verification in the bot (the registry says so),
  welcome shows no I agree and offers no agreeing role; verification's check is the agreement, and its card carries
  welcome's 📜 Rules button (`welcome:rules`), which welcome answers. That needs a line in verification's spec (see
  Review).
- **In a raid: wave cards, not silence.** Real people join during raids too (a raid can be a false alarm, or a
  streamer's shout-out). A wave card greets them without naming or pinging anyone, which is all a raider wants from a
  welcome bot. This matches verification's seam ("welcome stops naming and pinging people while it's on").

## 4. Out of the box

**The moment it's added, with no setup** (and Discord letting the bot see joins):

- A person joins. They get the welcome card in the server's system channel (the one Discord posts joins and boosts
  in), if the bot is added there: "Welcome, Sam!", "Hi @Sam, make yourself at home in **Cozy Corner**. We're glad
  you're here!", their picture beside it, a 👋 Say hi button, and "You're member #1,234." at the foot.
- Their name is checked first. Bots that join get nothing.
- No roles are given, no DM is sent, no goodbye is said, and nothing is logged. There are no role menus or rules yet.
- If the system channel is missing or the bot isn't added there, nothing is posted, and the problem shows in setup and
  `/settings` (core's problems), with the fix. A camel bot posts only in channels it is added to, so camel-builder's
  last message to the owner says so: "Add the bot to your welcome channel (or to all channels), then run `/…
  welcome setup`." This is the most common reason a welcome bot "does nothing".

**Day one, three servers.**

| | 20 members (friends) | 2,000 members (a community) | 50,000 members (a big public server) |
|---|---|---|---|
| Joins | One a week or so | 10–20 a day, a few at once after a post somewhere | ~400 a day, 5–10 a minute at peaks, now and then a raid of hundreds |
| Owner does nothing | Each join gets its own card in the system channel; friends press Say hi. Discord's own join line shows too, until someone turns it off. | Most joins get their own card; two close together share one, a minute apart. Discord's line doubles each welcome until it's turned off. | Cards come every 15 minutes at most, each for the few who joined since, all pinged once. At peaks a card has 10 or more and names nobody. A raid that moderation or verification calls gets wave cards only (still one a batch), held join roles and no AI. Without moderation or verification, welcome's own wave cards still keep a raid to one quiet message a batch. |
| Two minutes of setup | Pick #welcome, point to #general, press Start from common rules, make a Colors menu. Friends pick colors from the private picker. | Pick #welcome, give @Member on joining (with a 10-minute wait if they use Discord's rules screening), point to #rules, #roles and #general, add Pings and Pronouns menus, post the Start here card in #start-here and pin it. | The same, plus a join log in a staff channel (account ages, hidden names, waves). Role menus are best on one Choose roles button and in the Start here card's Pick your roles, since camel allows 30 role changes a minute per bot (section 11). |
| What could go wrong | The bot isn't added to the system channel: nothing happens. The checklist, and camel-builder's note, say so. | Their @Member is above the bot's role: the first join shows "I couldn't give @Member" in setup and `/settings`. | A new menu posted in #announcements: the first minute's rush gets "Discord is busy right now. Try again in a minute." for some. |

Without the members intent (the shared app at times, or an own app with the intent off), none of the join rows above
happen. Setup says so at the top, and the server still has the Start here card, rules, I agree (which welcomes
anyone who joined in the last week) and role menus.

**The two-minute setup** (`/… welcome setup`, Manage Server, private). One panel, every change saved at once:

1. **Where welcomes go.** A channel picker, starting on the current one.
2. **Channels to point to.** Up to 5. Each gets a short note, filled in from its name ("#rules" → "Read these first.")
   and changed with Channel notes.
3. **Roles everyone gets.** Up to 5, from Discord's role picker.
4. **Rules.** "Start from common rules" fills 7 plain rules; add, change or remove one at a time; pick the role
   agreeing gives (not offered when verification is in the bot).
5. **Role menus.** "New menu from… Colors" makes the roles it lacks and opens the menu, ready to post.
6. **Post the Start here card** in the channel where setup is open.
7. **Send a test.** The real card, for the staff member, in the welcome channel. It proves the bot can post there and
   deletes itself after a minute.

The panel shows a live preview of the welcome card (as the staff member would get it) and a checklist of what works
and what doesn't. Everything else is on the Welcome page of `/settings` ("More settings").

## 5. Members' side and staff's side

Copy rules for every string here: plain words, short separate sentences, no colon joins. `{…}` are placeholders.
`/…` in this spec is the bot's command (`/camelBot` on the shared app, `/` on an own app). Core's `commandPath` gives
only the part after it ("welcome setup"), and the module can't tell which app it is on, so member-facing copy never
names a command; staff copy may say "the welcome setup command". Emoji in labels are `emoji` fields, not part of the
label text.

### The welcome card (one person)

Posted in the welcome channel with `core.post({ purpose: "welcome" })`.

```
container (accent ACCENT, config.ts; COLORS.brand by default)
  section
    text   "## Welcome, {name}!"                               WELCOME_TITLE
    text   the Welcome message setting, placeholders filled     default "Hi {user}, make yourself at home in **{server}**. We're glad you're here!"
    accessory  thumbnail: their avatar
  text     guide (only with Channels to point to):
           "**Start here**"
           "<#rules> Read these first."        one line a channel: mention, then its note (no note: the mention alone)
           "<id:customize> Pick channels and roles in Discord's menu."   only with Also point to set
  gallery  [the Picture or GIF setting]                          only when set
  row      👋 "Say hi"           welcome:hi       (only with Say hi button on)
           🎭 "Pick your roles"  welcome:tour:0   (only when a role menu has roles)
           📜 "Rules"            welcome:rules    (only when there are rules)
  text     "-# You're member #{count}."                         + " 👋 {greeters} said hi." once someone has
```

**What it looks like in Discord.** A rounded box with a colored bar down its left edge. At the top, in large bold
type, "Welcome, Sam!", and under it the server's words, with Sam's name as a blue mention that pinged them. To the
right of those two lines sits Sam's picture, a small rounded square (Discord sizes a section's thumbnail itself). Below
them, when staff point to channels, a "Start here" line and one line a channel, each channel a clickable pill. A banner
or GIF fills the box's width when staff set one. Then a row of grey buttons, and at the foot a line of small grey text:
"You're member #1,234." It reads as a card made for one person, on phones and desktop alike, and never as a wall of
text.

**Little moments** (they are what make it feel made, not generated):

- **Milestones.** When `{count}` lands on one of MILESTONES (config.ts: 10, 25, 50, 100, 250, 500, 1,000, then every
  1,000), the foot reads "-# 🎉 You're member #100! That's a milestone." For a 20-person friend group, reaching 25 is
  a real moment. Only single cards get it (a group card's foot says how many joined).
- **Say hi** fills the foot over the next hour: "👋 Ann, Bo and 3 others said hi."
- **Nothing generic.** The newcomer's own picture and name, the server's own words, the server's own channels.

**Placeholders and fallbacks:**

- `{user}` mentions (and pings) them; `{name}` is their display name, markdown escaped; `{server}` the server's name;
  `{count}` the member count ("1,234"); `{nth}` the same as an ordinal ("1,234th", English). The count is Discord's
  estimate (`getServer`, read once a card), made steady: never lower than the last one shown plus the people the card
  counts for the first time (one for a single card; staff's Welcome them by name was counted on the first card), so two
  quick joins never both say #1,234. The first card says the estimate as it is, since Discord has already counted the
  joiner.
- Greeters: "Ann said hi.", "Ann and Bo said hi.", "Ann, Bo and Cy said hi.", "Ann, Bo and 3 others said hi."
- **Name left out** (the name check, section 8): title "## Welcome!", text "Welcome to **{server}**, new member! We're
  glad you're here.", no mention, no avatar. Staff see why in the join log.
- Buttons from other modules (a Verify button, say) go on the Start here card, not here: by the time a welcome card
  is posted, verification has already let them in.

### The group card (2–9 people in one card)

```
container
  text     "## Welcome, everyone!"
  text     the Welcome message, {user} as "@Ann, @Bo and @Cy", {name} as "Ann, Bo and Cy"   (9 at most)
  gallery  their avatars, only for 2–4 people, each described by its name
  text     guide, as above
  row      as above (Say hi greets them all)
  text     "-# {n} new members." + greeters
```

Each person in it is pinged once (mentions in an edit never ping, so later edits don't). People whose names were left
out are counted ("Ann, Bo and 1 more"), never named or shown. Avatars only for up to 4: a gallery of 2 to 4 is a neat
grid; 9 faces is a wall.

### The wave card (10 or more in one card, or any card while a raid is on)

```
container
  text     "## Welcome, everyone!"
  text     "{n} people just joined. Welcome to **{server}**, all of you!"
  text     guide, as above
  row      as above, without Say hi
  text     "-# We're {count} now."
```

No mentions, no pictures, no Say hi, no name check (nobody is named, so there is nothing to check). After a card of
10 or more, every card for the next 10 minutes (WAVE_QUIET_MS) is a wave card too, so a raid's tail isn't pinged one
by one; a raid in core's shared state does the same for as long as it lasts. The join log (if set) gets one line a
minute instead of one a person (below).

### When cards go out (the batch)

- **A quiet spell** (no card in the last BATCH window, no batch waiting, no wave, no raid): the card goes out at once.
- **Otherwise** they wait. The first person to wait starts a batch, due at the later of "the last card + BATCH" and
  "now + 10 s". Everyone after them joins the batch without moving that time, so a stream of joins can never push the
  card back. When it's due, the batch is one card: single, group (2–9) or wave (10+).
- **BATCH grows with the server** (BATCH_BY_SIZE in config.ts, by Discord's member count): 1 minute under 1,000
  members, 5 minutes under 10,000, 15 minutes from 10,000. A 50,000-member server then gets at most 4 welcome posts an
  hour in its channel, however busy, and a 20-member server gets each card within the minute.

### Say hi (`welcome:hi`, anyone)

All replies private.

- First press: their name is stored and the card's last line edited to add it. "You said hi to Sam. 👋" (group: "You
  said hi to everyone here. 👋")
- Presses close together share one edit: a card edited in the last 5 s is edited again by a `hi` timer 5 s after its
  last edit (set once, never moved), so 30 quick presses are a handful of edits, not 30 (Discord slows a bot that edits
  one channel more than about 5 times in 5 s).
- Again: "You already said hi to Sam."
- The newcomer pressing their own: "This is your welcome! Say hello in the chat when you're ready."
- A card over 30 days old (its row is gone): "This welcome is too old to say hi to now."

### Goodbyes (off by default)

`core.post({ purpose: "goodbye" })` in the Goodbye channel (empty: the welcome channel): "**{name}** left. We're
{count} now." `{user}` isn't offered (a mention of someone who left shows as a number). No goodbye for bots, for anyone
who stayed under 10 minutes, or during a wave or raid. A goodbye says only a name somebody has checked: one a welcome
card showed, or an older member's (no row of their own, or only the quiet one that agreeing in a raid leaves) when it
isn't a link or invite. So none for someone still waiting in a batch or for the rules or verification, welcomed in a
wave or raid (no card), or hidden. A goodbye that has to wait for Discord is said later (a `bye` timer), unless 10
minutes have passed.

### The join log (off by default; staff only)

`core.post({ purpose: "join-log" })` in the Join log channel. Lines are gathered and posted together at most once a
minute (a `log` timer, set by the first unposted line and never moved), so a raid of 300 is a few messages, not 300.
Up to 10 lines a post; beyond that, one summary line ("🌊 And 190 more. 120 of their accounts are under a week
old."). When moderation's server log shows every join and leave (`core.module("moderation")?.joinLog(guild)` is
`"all"`: a Server log channel set and "Log joins and leaves" on Every join and leave), the plain joined and left lines are left
out, and only welcome's own lines below stay: came back, names left out, waves, and roles it couldn't give. With
moderation's log off or on "Joins of new accounts", welcome keeps them, so no join goes unlogged. Lines:

- "📥 {mention} joined. Their account is {age} old. Member #{count}." (`{age}` from the id's timestamp: "2 hours",
  "3 days", "4 years"; under 7 days the line starts with ⚠️.)
- "📥 {mention} came back. They left {when}. No second welcome." (a rejoin within 7 days)
- "📤 **{name}** left after {duration}." (from the stored join; an older member: "📤 **{name}** left.")
- "🙈 I left {mention}'s name out of the welcome. It looked rude or like an ad." A section, with the button "Welcome
  them by name" (`welcome:log:name:<user>`) beside it. The click checks `core.isStaff`: others get "Only the staff can
  do that." Staff: the normal single card is posted (pinging them once), and "Done. I welcomed them by name." A second
  press: "They've been welcomed by name already." Over 7 days later (their row is gone): "That was too long ago to
  change now."
- "🌊 {n} people joined since the last welcome. I welcomed them in one message, without names or pings." (one a wave
  card), or in a raid: "🌊 A raid is on, so I welcomed {n} people without names or pings. Their roles wait until it's
  over."
- "⚠️ I couldn't give @Member to {mention}. Move my role above it in Server Settings > Roles." (once an hour at most;
  the same problem shows in `/settings`)

The post is a layout: a container, the lines as text, and each 🙈 line as a section with its button (10 lines are at
most 31 components).

### The Start here card (staff post it; works without the members intent)

Posted from setup's "Post Start here card" in that channel, with `core.post({ purpose: "start-here" })`. Staff
usually pin it. It updates itself (one edit) whenever the guide, notes, rules or role menus change.

```
container (accent ACCENT)
  section
    text   "## 👋 Start here"
    text   the Start here text setting                    default "Welcome to **{server}**! Here's where to begin."
    accessory  thumbnail: the server's icon (left out when it has none)
  text     guide lines, as on the welcome card (without the heading)
  row      📜 "Rules" welcome:rules · 🎭 "Pick your roles" welcome:tour:0 · EXTRA_BUTTONS   (each only when it applies)
  text     "-# New here? Press Rules first."              (only when there are rules)
```

EXTRA_BUTTONS (config.ts, at most 2) are buttons another module answers, such as verification's
`{ customId: "verification:go", label: "Verify", emoji: "✅" }` or a tickets button. camel-builder sets them when it
composes those modules; welcome only shows them.

Posting it again elsewhere deletes the old one (the bot's own message): "Posted. I removed the old one from #x." Its
self-updates are edits outside the press that made it, so it should be in a channel the bot is added to: posting it
in another one adds a line to the reply, "I can't keep it up to date there. Add me to #x, or post it in a channel I'm
in." An edit that fails (deleted, or the bot removed) marks it "⚠️ The Start here card is gone. Post it again." in
setup's checklist.

### The rules (`welcome:rules`, anyone; private)

```
container
  text   "## 📜 Rules of {server}"
  text   "1. Be kind. No insults, hate or harassment." … one line a rule, numbered
  row    ✅ "I agree"  welcome:agree    (only when agreeing does something, below)
  text   "-# Press I agree to get @Member."  (role set) / "-# Press I agree once you've read them."  (no role)
         with verification in the bot, instead: "-# You agree to these when you verify."
```

**Agreeing does something** when there is a Role for agreeing, or Welcome them is "Once they agree to the rules", or
joins don't reach the bot (the probe, section 10). With verification in the bot it never shows: verification's check
is the agreement (principle 8), and its card carries this Rules button.

- **I agree** (`welcome:agree`): gives the agreeing role, then edits the private message: "Thanks for agreeing! 🎉 You
  now have @Member." and, with role menus, "Next, pick your roles." with 🎭 "Pick your roles". Their welcome card
  goes out now (the welcome path, section 8) when Welcome them is "Once they agree" or joins don't reach the bot,
  and in both cases only if they joined in the last 7 days (`fetchMember`'s `joinedAt`) and haven't been welcomed (no
  `welcomed` row). A regular who agrees, say when rules are added to an old server, is thanked, never welcomed as new.
- **I agree during a raid** holds the agreeing role, as join roles are held (`agree_held` on their row; a quiet row is
  made for a regular who has none): nothing is given, and they read "Thanks for agreeing! 🎉 Your role is on its way."
  When the raid ends the role is queued with the held join roles, for everyone still in the server.
- They already have the role: "You've already agreed. Thanks!" (no second welcome; `core.cooldown` of a day on
  agreeing also stops repeats when no role is set).
- The role can't be given: "Thanks for agreeing! I couldn't give you @Member, though. I've let the staff know." The
  refusal shows in `/settings` (purpose `rules`).
- Discord busy: the role goes in the queue. "Thanks for agreeing! 🎉 Your role is on its way."

### Role menus: what members see

**A posted menu** (`core.post({ purpose: "role-menu" })`):

```
container (accent ACCENT)
  text   "## {title}"                                          e.g. "## 🎨 Pick a color"
  text   "{text}"                                              e.g. "Your name's color in the chat."
  text   notes, only when some role has one: "🔴 **Red** Bold and bright."   one line a role
  rows   look "A button per role": a button per role, 5 a row, 20 at most:  "{emoji} {role name}"  welcome:r:<menu>:<role>  (secondary)
         look "One Choose roles button": 🎭 "Choose roles"  welcome:open:<menu>  (primary)
  text   "-# {rule line}"
```

Rule lines, by how many:

- Any number: "Pick as many as you like. Press one again to take it off."
- Just one: "Pick one. Picking another swaps it."
- Just one, for good: "Pick one. It stays, so choose carefully."
- Up to N: "Pick up to {N}. Press one again to take it off."
- With Only for: " Only for members with @Verified." added.

A menu over 20 roles always uses the Choose roles look.

**The private picker** (after any press on a menu, `welcome:open:<menu>`, or a step of the tour). Every press edits it
in place, so members see what they have:

```
container
  text   "## {title}"  + "\n{text}"  + "\n-# Step {i} of {n}" in the tour
  text   "> {what just happened}"                               only after a press
  rows   a button per role, 5 a row, 25 at most:  "✓ {name}" success style when they have it, "{name}" secondary when not
         welcome:p:<menu>:<role>:<step>
  text   "-# {rule line}"
  row    tour only: "◀ Back" welcome:tour:<i-1> (disabled on the first) · "Next ▶" welcome:tour:<i+1>, or ✅ "Done" welcome:done on the last
```

A press on a public message (a menu button, Choose roles, Pick your roles) answers with a new private picker; presses
inside it edit that one. At 25 roles it is 37 components, under a layout's 40. Each press is one `fetchMember` (their
roles, and Only for), the role change (two for a swap), and one edit. customIds stay under 60 characters
(`welcome:p:10:<role id>:3` is about 36).

What a press says (the `>` line), and what happened:

- Added: "Added 🎮 **Gaming**."
- Taken off: "Took off 🎮 **Gaming**."
- Swapped (just one): "Swapped 🔴 **Red** for 🔵 **Blue**." The new role is given first; the old one goes only once it
  is.
- Over the limit: "You can have up to {N} from this menu. Take one off first."
- Just one, for good, already picked: "You picked 🦁 **Lions**, and it stays. Ask the staff if you need to change it."
- Only for, without the role: "This menu is for members with @Verified." With rules and that role as the agreeing
  role: "Agree to the rules first." and a 📜 Rules button.
- The bot can't give it: "I couldn't give you 🎮 **Gaming**. My role needs to be above it in the server's settings.
  I've let the staff know." (problem, purpose `role-menu`)
- The role was deleted: "That role doesn't exist any more. I've let the staff know." The menu's posted message is
  edited to drop it.
- Discord busy (Discord or camel says slow down): "Lots of people are changing roles right now. Try again in a
  minute." Nothing is queued: the picker must show what they really have.
- Too fast (more than 1 change in 2 s, or 10 in a minute, per member): "Slow down a little. Try again in a few
  seconds."
- The menu was deleted: "This menu isn't in use any more. Ask the staff for a new one."
- Done: the picker becomes "You're all set. 🎉 Press Pick your roles any time to change them." with no buttons. (No
  command in member copy: the bot's command reads `/camelBot …` on the shared app and `/…` on its own, and the module
  can't tell which.)

**The tour** ("Pick your roles", `welcome:tour:<i>`, and `/… welcome roles`): every menu with roles, in their order,
one step each, skipping menus the member may not use. No menus: "There are no role menus here yet."

### Staff: the setup panel (`/… welcome setup`, Manage Server, private)

Two containers in one private layout; every change saves at once and redraws the panel in place.

**Container 1, the preview:** "-# Preview. New members get this in #welcome." (or "-# Preview. Nobody gets it yet.
Pick a welcome channel below."), then the welcome card exactly as the staff member would get it, its buttons disabled.

**Container 2, setup:**

```
text  "## 👋 Welcome setup"  then the checklist, one line each:
row   channelSelect  welcome:su:channel  "Where welcomes go"                      text and announcement channels, 0–1, starts on the current one
row   channelSelect  welcome:su:guide    "Channels to point new members to"        0–5, starts on the current ones
row   roleSelect     welcome:su:roles    "Roles everyone gets on joining"          0–5, starts on the current ones
row   ✏️ "Message"  welcome:su:message (form welcome-message) · 📝 "Channel notes"  welcome:su:notes (form welcome-notes)
      📜 "Rules"  welcome:su:rules · 🎭 "Role menus"  welcome:su:menus
row   📌 "Post Start here card"  welcome:su:start · 📨 "Send a test"  welcome:su:test · ⚙️ "More settings"  core:s:go:welcome:0  (core's /settings page)
```

**Send a test** posts the real single card for the staff member in the welcome channel through `core.post` (so a
refusal shows in the checklist at once), with "-# A test from the welcome setup." in place of the member count, and
deletes it after a minute (a `test` timer). Notice: "> Sent a test to #welcome. It goes away in a minute." or the
refusal in plain words.

The checklist (✅ good, ⚠️ needs a fix, ℹ️ worth knowing), most important first:

- ✅ "Joins reach me." / ⚠️ "Discord isn't telling me when people join right now, so I can't welcome them as they
  arrive. Until it does, I welcome people when they press I agree on the rules. Post the Start here card where new
  people land, and pin it." then "-# A bot with its own Discord app needs Server Members Intent. Its owner turns it on
  in the Discord Developer Portal, on the Bot page." (the module can't tell which app it runs on, so both lines show)
- ✅ "Welcomes go to #welcome." / ⚠️ "I can't post in #general. Add me to that channel, or pick another one below." /
  ⚠️ "There's no welcome channel yet. Pick one below."
- ✅ "Verification lets people in, so I welcome them once they're verified." (verification in the bot, Welcome them
  Automatic) / ⚠️ "Welcome them waits for verification, but this bot doesn't verify people. I welcome them as they
  join instead."
- ℹ️ "If Discord also posts its own join message in #welcome, people get two welcomes. Turn off "Send a random
  welcome message" in Server Settings > Engagement. Keep the system channel itself, so boost messages still come."
  (when the welcome channel is the system channel: the bot can't read that setting, section 11)
- ✅ "New members get @Member." / ℹ️ "New members don't get a role." / ⚠️ "I couldn't give @Member last time. Move my
  role above it in Server Settings > Roles."
- ⚠️ "@Admin sounds like a staff role, and everyone who joins gets it." (a join role or agreeing role whose name
  matches STAFF_WORDS, config.ts: admin, mod, staff, owner, manager, helper, support, dev)
- ✅ "7 rules. Agreeing gives @Member." / ✅ "7 rules. Members agree to them when they verify." / ℹ️ "No rules yet."
- ✅ "2 role menus." / ℹ️ "No role menus yet."
- ⚠️ "The Start here card is gone. Post it again." (only after an edit of it failed)

Saving notices (a `>` line under the heading): "> Saved. Welcomes go to #welcome now.", "> Saved. New members get
@Member.", "> Saved." The guide picker also stores the channels' names (from the select's `resolved`) and fills
empty notes from GUIDE_NOTES (config.ts: rules → "Read these first.", general or chat → "Say hi and chat.", roles →
"Pick your roles.", announcements or news → "News from the team.", intro → "Tell us about yourself.", help or support
→ "Ask for help here.", events → "What's coming up.").

Refusals in the panel, for join roles, the agreeing role and menus alike (each role left out, the rest saved):

- "@Server Booster belongs to Discord or a bot. Nobody can give it, so I left it out." (`managed`)
- "You can only pick roles below your own highest role." (not the owner; positions from `listRoles`, theirs from
  `fetchMember`)
- "@Mods is one of this server's staff roles, so I left it out." (core v2's staff roles, from /settings > General)
- "@Level 10 is a level reward. Members earn it by chatting, so I left it out." (with leveling in the bot: its reward
  roles, read through the registry)
- "@Verified is the role verification gives. Giving it here would let people skip verifying, so I left it out." (with
  verification in the bot: its Verified role, read through the registry)
- In menus and join roles only: "@Member is the role for agreeing to the rules. Giving it here would let people skip
  them, so I left it out."

**Forms** (manifest `modals`; Discord can't fill a form in, so each field says "Leave empty to keep it", and the panel
above shows the current values):

- `welcome-message` "Welcome words": `message` (paragraph, 1,000, optional) "Welcome message", description "{user}
  pings them. {name}, {server}, {count} and {nth} fill in."; `start` (paragraph, 500, optional) "Start here card
  text"; `picture` (short, 300, optional) "Picture or GIF link", description "A link ending in .png, .jpg, .gif or
  .webp. Type - to remove it." A Discord file link is refused: "Discord file links stop working after a day. Use a
  link from an image site." A link that isn't a picture: "That link doesn't look like a picture."
- `welcome-notes` "Channel notes": `note1`…`note5` (short, 80, optional) "Note for channel 1"… with the description
  "Leave empty to keep it. Type - to clear it." The panel lists the channels numbered, with their notes.

### Staff: rules (setup's 📜 Rules)

```
text  "## 📜 Rules"  "-# Members see these when they press Rules. 15 at most."
text  the rules, numbered / "No rules yet. Add your own, or start from common ones."
text  "**Agreeing gives** @Member" / "**Agreeing gives** nothing. People are just thanked."
      "-# Anyone can press I agree, spam accounts too. To keep them out, add verification to this bot."   (with an agreeing role, no verification)
      with verification in the bot, instead: "Members agree to these when they verify. Verification gives the roles."
row   roleSelect  welcome:ru:role  "Role for agreeing (optional)"  0–1                       (not with verification)
row   select      welcome:ru:when  placeholder "Welcome them: {current} (change)"  options below
row   ➕ "Add a rule" welcome:ru:add (form welcome-rule) · "Start from common rules" welcome:ru:common (only with none)
row   select  welcome:ru:edit  "Change a rule"  options "1. Be kind…" (form welcome-rule)
row   select  welcome:ru:del   "Remove a rule"  options as above
row   ◀ "Back" welcome:su:back
```

Welcome them options (the `when` setting): "Automatic (recommended)", "As soon as they join", "Once they agree to the
rules" (not with verification), "Once verification lets them in" (only with verification).

`welcome-rule` "A rule": `rule` (paragraph, 200, required) "Rule", description "It replaces the rule you picked, or
is added at the end." Notices: "> Added rule 8.", "> Changed rule 3.", "> Removed rule 2.", "> That's 15 rules, the
most there can be." (15 rules of 200 characters fit one private message with room to spare.)

COMMON_RULES (config.ts):

1. Be kind. No insults, hate or harassment.
2. Keep it safe for work. No NSFW pictures, links or names.
3. No spam. No ads or invites to other servers unless the staff say yes.
4. Use the right channel, and keep chats on topic.
5. Don't share anyone's personal information.
6. Follow Discord's Terms of Service and Community Guidelines.
7. Listen to the staff. If you disagree, talk to them privately.

### Staff: role menus (`/… welcome menu`, Manage Roles, private; or setup's 🎭 Role menus)

**The list:**

```
text     "## 🎭 Role menus"  "-# Members pick roles from these. 10 menus at most, 25 roles each."
section  "**🎨 Pick a color** · 7 roles · just one\n-# Posted in #roles."  accessory ✏️ "Change"  welcome:mb:<menu>:open    one a menu
         ("-# Not posted. It's in Pick your roles." / "-# ⚠️ Its message was deleted. Post it again.")
text     "No role menus yet." when none
row      select  welcome:mn:new  "New menu from…"  options: Empty · 🔔 Pings · 🎨 Colors · 💬 Pronouns · 🌍 Where you are
```

A preset makes the roles the server lacks (found by name first, any case; made with its color, no permissions, not
mentionable) and opens the new menu. Notice: "> Made @Red, @Blue and 5 more. Rename or recolor them in Server
Settings > Roles."

**The menu panel:**

```
container 1  "-# Preview" + the menu's text as members will see it (title, text, the roles in one line, the rule line)
container 2
  text   "## Role menu" + its lines:
         "**Roles** 🔴 Red, 🔵 Blue, 🟢 Green"
         "**How many** Just one"   "**Looks** A button per role"   "**Only for** Everyone"
         "**Posted in** #roles" / "Not posted. It's still in Pick your roles."
         warnings: "⚠️ @Moderator sounds like a staff role. Anyone who picks it from this menu gets it."
                   "⚠️ A name shows the color of its highest colored role. @Member is colored and sits above these, so
                   members who have it won't see their pick. Drag these above it in Server Settings > Roles."
                   (a menu whose roles have colors, when another colored role that isn't in the menu sits above
                   them in `listRoles`)
  row    roleSelect  welcome:mb:<menu>:roles  "Roles in this menu"  1–25, starts on the current ones
  row    select      welcome:mb:<menu>:mode   placeholder "{current} (change how many)" Any number · Just one (picking another swaps it) · Just one, for good · Up to 2 · Up to 3 · Up to 5
  row    select      welcome:mb:<menu>:look   placeholder "{current} (change the look)" A button per role · One Choose roles button
  row    roleSelect  welcome:mb:<menu>:only   "Only for members with… (optional)"  0–1
  row    select      welcome:mb:<menu>:role   "Give a role an emoji or a note…"  one option a role ("🔴 Red", its note as the description), opens form welcome-menu-role
  row    ✏️ "Words" (form welcome-menu) · 📌 "Post here" / "Update" · 🗑️ "Delete" · ◀ "Menus"
```

At most 22 components. New roles from the picker go at the end, in the server's role order; the preset's order is
kept.

- `welcome-menu` "Menu words": `title` (short, 80, optional) "Title"; `text` (paragraph, 400, optional) "What it's
  for".
- `welcome-menu-role` "A role in this menu" (the role picked in the select comes as `values`): `emoji` (short, 40,
  optional) "Emoji", description "One emoji, like 🎮. Leave empty to keep it. Type - to remove it."; `note` (short,
  100, optional) "Note", description "A few words members see next to it. Leave empty to keep it. Type - to remove
  it." An emoji Discord won't take is left off, with "> I couldn't use that emoji. Paste a single emoji, like 🎮."
  One role at a time is slower than one big paste, but nobody has to keep lines in order.
- A menu is in Pick your roles as soon as it has a role. Posting it in a channel is extra.
- Changes to a posted menu edit its message at once. "> Saved. The menu in #roles shows it now."
- "Members who already have a role keep it when you take it out of the menu." (under the roles picker's notice when a
  role is removed)
- Delete asks once ("🗑️ Delete it" / "Keep it", `welcome:mb:<menu>:confirm`): "Deleted. Members keep the roles they
  picked." The posted message is deleted.
- Refusals: as in setup (managed roles, roles at or above the staff member's highest, staff roles, level rewards, the
  Verified role, the agreeing role), plus "A menu holds 25 roles at most." and "That's 10 menus, the most a server
  can have. Change or delete one first." (MAX_MENUS 10, 25 roles each: the lead's cap.)
- "Post here" in a channel the bot isn't added to: posted (the event's channel works), with "I can't keep it up to
  date there. Add me to #x, or post it in a channel I'm in." as for the Start here card.

**Presets** (PRESETS in config.ts, which camel-builder edits for what the owner asked):

- 🔔 "Pick your pings", "Choose what you want to hear about.", any number: 📢 Announcements, 🎉 Events, 🎁 Giveaways.
  Made not mentionable, so only staff who may mention all roles can ping them (bots can't ping roles at all).
- 🎨 "Pick a color", "Your name's color in the chat.", just one: Red, Orange, Yellow, Green, Blue, Purple, Pink (with
  their colors and matching circle emoji).
- 💬 "Your pronouns", "So people know how to refer to you.", up to 2: He/him, She/her, They/them, Any pronouns, Ask me.
- 🌍 "Where are you?", "Find people near you.", just one: North America, South America, Europe, Africa, Asia, Oceania.

### Commands (group `welcome`; about 170 characters in all)

| Command | Who | What |
|---|---|---|
| `setup` | Manage Server, private | "Set up welcomes, rules and the Start here card" |
| `menu` | Manage Roles, private | "Make or change role menus" |
| `roles` | everyone, private | "Pick your roles" |

Moderation and verification also have a `setup`. The platform now puts the group on command events and core v2's
compose routes by group and name, so this is `/welcome setup`. In a bot where names must be unique bot-wide, `setup`
becomes `welcome-setup` (still in group `welcome`) and the copy changes with it; `menu` and `roles` are unique already
([seams.md](seams.md), section 6).

### Who may press what

- Public buttons (Say hi, Rules, I agree, Pick your roles, menu buttons, Choose roles) are for everyone. They act only
  on the person pressing.
- Staff panels are private replies to commands with `requires`. Discord shows them to that person alone, so only they
  can press them (core's `/settings` works the same way). Nothing on a public message is a staff button except the
  join log's "Welcome them by name", which checks `core.isStaff` or Manage Server (the module sets `staff: true`).
- What a staff member puts in a menu or join roles is limited to roles below their own highest role (the owner may
  pick any), and never a managed role, a staff role, a level reward, the Verified role or (in menus and join roles)
  the agreeing role.
- "Welcome them by name" takes `core.isStaff(guild, user, roles)` with the roles from one `fetchMember` (core v2), or
  anyone with Manage Server.

### Seams with other modules

All through core v2, as [seams.md](seams.md) sets out: its event bus (`core.emit(name, data)`, and `on: { name:
handler }` in `defineModule`, run in the same event and transaction) and its read-only module registry
(`core.module(id)`: null when that module isn't in the bot, else what it lets others read). Welcome reads
`verification.verifiedRole(guild)`, `moderation.joinLog(guild)` and `leveling.rewardRoles(guild)`; its own `api` is
`rules(guild)` (the rules list, in order), for verification's agree step and moderation's rules import. After it posts
a welcome card or a group card (never a wave card), it emits `welcome:welcomed` `{ guild, channel, people: [{ id,
name }] }`, which an AI character can answer with a line in its voice (ai-character.md, seams). No module imports another, and nothing here depends on another module being present.

**Verification** owns real gates (questions, a check, account age, staff review).

1. **It lets someone in.** Welcome listens with `on: { "verification:verified" }`. The data is verification's:
   `{ guild, user: { id, name, avatar }, via, newHere }`. When Welcome them is Automatic or "Once verification lets
   them in", and `newHere` is true, welcome runs the same path as a join's card (the batch, the name check, no second
   card within a week). `newHere: false` (members from before verification started, people coming back) is never
   welcomed, so turning verification on doesn't post 500 cards for regulars. On joining, such a server's join roles
   and log line still happen; the card waits for the event.
2. **Without verification in the bot**, "Once verification lets them in" acts as "As soon as they join", and the
   checklist says so (section 5).
3. **Rules.** Welcome keeps the words; verification's check is the agreement (principle 8). With verification in the
   bot, welcome shows no I agree and no agreeing role, and verification's check card carries welcome's 📜 Rules button
   (`welcome:rules`, answered here). Verification's own Rules text and Full rules channel settings are then unused
   (verification.md, the check), and with no rules written here its agree step is left out.
4. **Its Verify button** goes on the Start here card through EXTRA_BUTTONS:
   `{ customId: "verification:go", label: "Verify", emoji: "✅" }`, verification's panel button. camel-builder sets
   it when it composes both.
5. **Roles that open the server.** Join roles and menus refuse verification's Verified role (registry), and its
   setup warns about opening roles; welcome's README says never to give an opening role on joining in a verified
   server.

**Moderation and verification: raids.** Welcome reads core v2's shared raid state (`core.raid.get(guild)`) and
starts nothing itself: a big streamer shout-out is a wave, not a raid, and welcome can't tell them apart.

- While raid mode is on, every card is a wave card, no DM is sent, and join roles are held (state `raid` on the join
  row), and so is the role for agreeing when someone presses I agree (`agree_held`). camel allows a bot 30 role changes
  a minute; 300 join roles would hold the queue's moderation lane for 12 minutes while moderation needs it for raid
  timeouts. Older accounts aren't special-cased: one rule is easier to trust.
- `on: { "raid:ended" }`: the held join roles and agreeing roles are queued (lane `moderation`) for everyone still in
  the server (a job whose member left is done). The join log says "🌊 The raid is over. I'm giving 41 people the roles
  they waited for.", counting the people with a role job queued (no line when none is owed).
- Moderation's own join and leave lines take over from welcome's when its log shows every join (`joinLog` is
  `"all"`; the join log, section 5).

**Leveling.** Its reward roles can't go in a menu or join roles (members would skip the levels). Welcome reads them
through the registry; leveling needs nothing from welcome.

**Tickets and others.** Through EXTRA_BUTTONS on the Start here card (an "Open a ticket" button, say).

## 6. Settings

Core settings, on the Welcome page of `/settings` in this order. Setup changes the first ones too.

| Key | Kind | Label | Default | Why |
|---|---|---|---|---|
| `channel` | channel (text, announcement) | Welcome channel | empty: "The server's system channel" | Zero setup: Discord's own join channel. |
| `message` | text, 1,000 | Welcome message | "Hi {user}, make yourself at home in **{server}**. We're glad you're here!" | Warm, short, pings once, and doesn't say "welcome" twice under a "Welcome, Sam!" title. |
| `guide` | channels, 5 | Channels to point to | none | 2–3 next steps is what guides advise; 5 at most. |
| `startText` | text, 500 | Start here text | "Welcome to **{server}**! Here's where to begin." | |
| `picture` | text, 300 | Picture or GIF | "" | A link (no lasting files: section 11). |
| `when` | choice | Welcome them | `auto` "Automatic. As soon as they join, or once verification lets them in when this bot verifies people." (`join` "As soon as they join", `rules` "Once they agree to the rules", `verified` "Once verification lets them in") | Most servers have no gate, and a server that adds verification later shouldn't have to find this. A card in a channel new people can't see yet is a card nobody reads. |
| `autoRoles` | roles, 5 | Roles for everyone who joins | none | Opt-in: a wrong role here is costly. |
| `roleDelay` | duration, 0–7 d | Wait before giving them | 0 | Help: "Using Discord's rules screening? Wait 10m, so people read the rules first." |
| `agreeRole` | role | Role for agreeing to the rules | empty: "None. Agreeing just says thanks." | Ignored (and its help says so) with verification in the bot. |
| `botRoles` | roles, 3 | Roles for bots that join | none | Apps get no welcome; some servers group them. |
| `sayHi` | toggle | Say hi button | on | Principle 2. |
| `checkNames` | toggle | Check names first | on (the lead's decision) | Help: "Leave rude names and ads out of welcomes. An AI check, about $1 for 100,000 joins." |
| `goodbye` | toggle | Goodbye messages | off | Goodbyes can't tell a ban from a leave. |
| `goodbyeChannel` | channel | Goodbye channel | empty: "The welcome channel" | Many want leaves in a staff channel. |
| `goodbyeMessage` | text, 300 | Goodbye message | "**{name}** left. We're {count} now." | |
| `logChannel` | channel | Join log | empty: "Off" | Staff see arrivals, account ages, hidden names, waves. Help with moderation in the bot: "Moderation's server log lists joins and leaves. This log keeps welcome's own notes." |
| `discordPage` | choice | Also point to | `none` "Nothing more" (`customize` "Channels & Roles", `browse` "Browse Channels", `guide` "Server Guide") | Help: "Discord's own pages. They work in Community servers that use them." |
| `dm`, `dmMessage` | toggle, text | Welcome DM, its message | off, "Welcome to **{server}**, {name}! Say hi in the server when you're ready." | Shown only with WELCOME_DM on. |

**In welcome's own tables, through its panels** (not core settings): role menus, rules, channel notes, the Start here
card's message.

**In code** (`config.ts`), what camel-builder changes for the owner:

- Words: WELCOME_TITLE, GROUP_TITLE, WAVE_TEXT, FOOTER, HIDDEN_TEXT, START_TITLE, the rule lines, every member reply
  (one `COPY` object, so a translation is one file).
- WELCOME_DM (false: no `messages`, no Manage Messages), INVITES (false; later), EXTRA_BUTTONS ([], Start here card
  only).
- BATCH_BY_SIZE (1 minute under 1,000 members, 5 under 10,000, 15 from 10,000: the most often a card goes out),
  GATHER_MS 10 s (the least a batch waits), WAVE_LINE 10 (people in one card), WAVE_QUIET_MS 10 minutes (wave cards
  after a wave), QUICK_LEAVE_MS 10 minutes, REJOIN_MS 7 days, GALLERY_MAX 4, NAME_LINE 0.8, HI_EDIT_GAP_MS 5 s.
- MILESTONES (10, 25, 50, 100, 250, 500, 1,000, then every 1,000).
- PRESETS, COMMON_RULES, GUIDE_NOTES, STAFF_WORDS, ACCENT, MAX_MENUS 10, MAX_RULES 15, RULE_MAX 200.
- CLICK_GAP_MS 2,000 and CLICKS_A_MINUTE 10 (per member, for role menus).

## 7. Data

Every table has `guild_id` first in its key; ids are TEXT. Nothing holds anyone's messages. The prototype's
`welcome_panels` never shipped, so its migration is replaced; from release on, migrations are append-only.

```sql
-- A join (or someone welcomed from a button or verification), for the batch, quick-leave cleanup, rejoins, held
-- roles and the join log. Deleted 7 days after their last join or leave.
create table if not exists welcome_joins (guild_id text not null, user_id text not null, joined_at integer not null,
  name text not null, avatar text,
  state text not null,                 -- waiting | welcomed | hidden | quiet (back within a week, or waits for rules or verification) | left
  roles text not null default '',      -- '' nothing owed | later (the delay's timer) | raid (held until the raid ends)
  card_id text, welcomed_at integer, left_at integer,
  named integer not null default 0,    -- 1: staff said their name is fine (Welcome them by name), so it isn't checked
  agree_held integer not null default 0, -- 1: the agreeing role is held until a raid ends
  primary key (guild_id, user_id))
create index if not exists welcome_joins_state on welcome_joins (guild_id, state, joined_at)
create index if not exists welcome_joins_card on welcome_joins (guild_id, card_id)

-- Welcome cards posted, for Say hi and cleanup. 30 days. users: JSON ids. hi_due: when the coalesced Say hi edit runs.
create table if not exists welcome_cards (guild_id text not null, message_id text not null, channel_id text not null,
  kind text not null, users text not null, posted_at integer not null, edited_at integer not null default 0,
  hi_due integer, primary key (guild_id, message_id))
create table if not exists welcome_hi (guild_id text not null, message_id text not null, user_id text not null,
  name text not null, at integer not null, primary key (guild_id, message_id, user_id))

-- Join log lines not posted yet (the log goes out once a minute at most). Deleted once posted.
create table if not exists welcome_log (guild_id text not null, at integer not null, user_id text not null,
  kind text not null, line text not null, primary key (guild_id, at, user_id, kind))

-- One row a server: the steady count, the batch, the wave, the log's timing, the Start here card, the joins probe.
create table if not exists welcome_state (guild_id text primary key not null, count integer not null default 0,
  last_card_at integer not null default 0, batch_due integer, wave_until integer not null default 0,
  last_log_at integer not null default 0, log_due integer, last_wave_at integer, last_wave_n integer,
  start_channel text, start_message text, start_ok integer not null default 1,
  joins_ok text not null default '', joins_checked_at integer not null default 0)

-- Role menus. roles: JSON [{ "id", "name", "emoji"?, "note"? }], in order. stale: its message couldn't be edited.
create table if not exists welcome_menus (guild_id text not null, menu_id integer not null, position integer not null,
  title text not null, text text not null, mode text not null, max_picks integer not null default 0, look text not null,
  only_role text, roles text not null, channel_id text, message_id text, stale integer not null default 0,
  updated_at integer not null, primary key (guild_id, menu_id))

create table if not exists welcome_rules (guild_id text not null, position integer not null, text text not null,
  primary key (guild_id, position))
create table if not exists welcome_notes (guild_id text not null, channel_id text not null, name text not null,
  note text not null, primary key (guild_id, channel_id))
```

- `welcome_joins` holds a name and an avatar link for at most 7 days (the batch needs them; quick-leave, rejoins and
  the join log need the times). A leave sets `left_at` and clears `avatar`. A daily `sweep` timer (guild "") deletes
  joins 7 days after their last join or leave, cards over 30 days and their greeters, and log lines over a day old
  (a log channel that stopped working).
- Role menu rows and rules are the server's own content: kept until staff delete them.
- `/settings` panelText for this module: "2 role menus · 7 rules · Start here card in #start-here" and "Last join
  wave: 48 people, 2 hours ago." (from `welcome_state`), plus the joins line when joins don't arrive.

## 8. Using the platform well

**A join** (`member` handler, `action: "join"`):

1. An app (`member.bot`): give Roles for bots that join, nothing else.
2. A join proves joins arrive: `joins_ok` is set (no probe needed).
3. Upsert `welcome_joins`. A row `welcomed` or `hidden` within REJOIN_MS: state `quiet`, roles only, log "came back".
4. **Roles.** Raid on (`core.raid.get`): roles `raid`, held. With a delay: roles `later` and `core.timers.set({ kind:
   "role", key: user, when: roleDelay })`; when it fires, they're given if they're still a member (a refusal "isn't
   a member" is done). Otherwise `addRole` now, or into the queue (`kind: "role"`, lane `moderation`) when others
   wait there, Discord says slow down, or a batch is waiting.
5. **The welcome**, when Welcome them works out to "join" (Automatic without verification, or "As soon as they
   join"): the welcome path below. Otherwise state `quiet`, to be welcomed by I agree or `verification:verified`.
6. **DM** (WELCOME_DM and the setting; never in a wave or raid): now, or the `dm` lane when it waits or is busy. A
   closed DM is logged only.
7. **Join log** line into `welcome_log` (the `log` timer posts it, section 5).

**The welcome path** (`batch.ts`: from a join, I agree, `verification:verified` and "Welcome them by name"; one function):

- Welcomed or hidden within REJOIN_MS: nothing.
- No row yet (the join was never seen: no intent, or the bot came later): one is made, `joined_at` from
  `fetchMember` (I agree) or now (`verification:verified`).
- **A quiet spell** (`batch_due` empty, `last_card_at` older than BATCH, `wave_until` past, no raid): check the name
  and post the single card now; `last_card_at` = now.
- **Otherwise** state `waiting`. When `batch_due` is empty, this person starts the batch: `batch_due` = the later of
  `last_card_at` + BATCH and now + GATHER_MS, and the `flush` timer is set for it. Later joins only add rows, so the
  time never moves.

BATCH is BATCH_BY_SIZE for the count welcome last showed (`welcome_state.count`). Everything runs in one event at a
time, so `batch_due` needs no lock.

**The flush** (`timer`, kind `flush`, key guild): read the `waiting` rows by `joined_at`. One `getServer` (name and
count). Then:

- Raid on, `wave_until` ahead, or WAVE_LINE or more waiting: a wave card. No names are checked. With WAVE_LINE or
  more, `wave_until` = now + WAVE_QUIET_MS. `last_wave_at` and `last_wave_n` for `/settings`.
- 2 to 9: all names in **one** `ctx.decide({ items })`, then a group card.
- 1: a single card. 0 (they all left): nothing.

Then mark them `welcomed` (or `hidden`) with the card's id, `last_card_at` = now, `batch_due` = null. A single join
is about 6 queries, one `getServer`, one post, one `ctx.decide` and its roles. A join while a batch waits is 3
queries and maybe a queue insert. The bot's events run one at a time across all its servers, so a raid must never
cost a decision and a post per person: here it costs neither.

**A leave** (`action: "leave"`):

- Joined under QUICK_LEAVE_MS ago: no goodbye, the log line "left after 3 minutes", and they come off their card.
  Waiting: state `left`, out of the batch. A single card: deleted (`ctx.discord.delete`, the bot's own message, no
  `messages` needed). A group card: drawn again from its other rows (`card_id`) and edited, or deleted when nobody is
  left. A wave card names nobody, so it stays.
- Otherwise the goodbye (when on, not in a wave or raid, and only for a checked name, see Goodbyes), the log line, and
  the steady count goes down by one for someone it counted (on a card, or a member from before), not for someone still
  waiting.
- Set `left_at` on their row and clear `avatar` (the row stays 7 days, so a rejoin is known). Held roles are dropped.

**A raid ends** (`on: { "raid:ended" }`): rows with roles `raid` (join roles) or `agree_held` (the agreeing role) are
queued (`role` jobs, lane `moderation`), and the log says how many people they are for.

Account age, for the join log, comes from the id: `Number(BigInt(id) >> 22n) + 1420070400000` is when the account
was made.

**The name check** (`checkNames`): first a pattern (a link, an invite, `@everyone`, "nitro"): hidden without AI. Then:

```ts
const NAME_CHECK = {
  unfit: { type: "noul", instructions: "This is a Discord member's display name. It is a slur, hateful, sexual, a threat, or an advertisement (a link, a server invite, a shop, free Nitro). Ordinary names, nicknames, jokes, emoji and names in other languages are not." },
} satisfies Questions;
```

Above NAME_LINE (0.8): HIDDEN_TEXT, no mention, no avatar, state `hidden`, the join log line with "Welcome them by
name". A blank or invisible name isn't hidden: it reads "new member". When the AI budget is used up (or camel refuses
the request), `ctx.decide` throws: the pattern alone decides, and nothing else changes. Any other failure is camel not
answering now (a 429, an outage, a timeout, decisions being down, or no answer for any name): the card waits, is due
again in 30 seconds, and only after NAMES_BUSY_MS (10 minutes) does the pattern decide alone. When camel answers for
some names and not others, the card goes at once: the answers stand, and only the names it couldn't read are left out
(the join log says "I couldn't check it"). A wave card names nobody, so its people aren't checked.
Avatars aren't checked (`ctx.decide` reads text; a picture check would need `ctx.ai` with images on every join):
that is why a group card shows at most 4 small ones and a wave card none.

**Where the rest of the platform fits:**

- **Layouts** for every card, menu and panel (core's `card` where it fits; the welcome card and panels build their
  own containers to place the thumbnail, gallery and rows).
- **Forms** for words (the message, notes, rules, menu words). **Discord's pickers** (`roleSelect`, `channelSelect`
  with `defaults`) for every role and channel, so staff never type an id or a name.
- **Edits in place** for the private picker, staff panels, Say hi and posted menus (`ctx.discord.edit(event.message.id
  …)`).
- **`core.post`** for everything posted in a channel a server chose (welcome, goodbye, join-log, start-here,
  role-menu), so refusals stop after 3 and show in `/settings`. Member replies are `ctx.reply`.
- **`core.queue`** for join roles under load and held roles after a raid (`moderation` lane, 100 a minute) and DMs
  (`dm` lane, 8). Menu presses are direct: a member is waiting, and "busy" is said to them.
- **`core.timers`**: `flush` (the batch), `log` (the join log, once a minute at most), `hi` (Say hi's shared edit),
  `role` (a delay), `card` (a quick leaver's card drawn again or deleted), `bye` (a goodbye that waited), `start` and
  `menu` (an edit of the Start here card or a posted menu that waited), `delete` (setup's test card after a minute, or
  an old message that couldn't be deleted at once). The daily clean-up is core's sweep. Never `ctx.schedule`.
- **`core.cooldown`** for menu presses (per member, CLICK_GAP_MS) and agreeing (a day).
- **Core v2** ([seams.md](seams.md)): the bus (`on: { "verification:verified", "raid:ended" }`, and `welcome:welcomed`
  out), the registry (`verification.verifiedRole`, `moderation.joinLog`, `leveling.rewardRoles`, and its own
  `rules`), the shared raid state (`core.raid.get`), the server's staff roles
  (refused in menus and join roles), `isStaff` with roles already fetched, and `settingsChanged` (a change to the
  guide, Start here text or Also point to in `/settings` redraws the Start here card, one edit).
- **No agent, no `ctx.ai`, no images in v1.** Generated pictures take about 10 s each and hold the bot's one event
  lane, and cost $0.01 a join; there is nowhere to keep a picture made once (section 11).

**Manifest:** `members: true` (joins), `roles: true` (roles, `isStaff`), `messages: true` only with WELCOME_DM,
`invites: true` only with INVITES, the three commands, the five modals (`welcome-message`, `welcome-notes`,
`welcome-rule`, `welcome-menu`, `welcome-menu-role`: five of a bot's 25). No `channels`, `moderation`, `history`,
`reactions`.

**Files** (short, one job each, as leveling's): `index.ts` (the module, manifest and routing), `config.ts` (words,
numbers, presets), `settings.ts`, `store.ts` (migrations and queries), `join.ts` (joins and leaves), `batch.ts` (the
welcome path and the flush), `names.ts` (the name check), `cards.ts` (welcome, group, wave and Start here cards),
`hi.ts`, `log.ts`, `rules.ts` (the rules, I agree and the rules panel), `menus.ts` (the menu builder), `picker.ts`
(posted menus, the private picker, the tour), `roles.ts` (giving and taking roles, refusals, the role checks),
`setup.ts` (the panel, checklist, probe and test).

**Cost per day** (defaults, name check on). A name check is one `ctx.decide` question of about 100–150 tokens: at
camelRun's $0.042 per million input tokens (output is free), about $0.000006 each. That is an estimate from the
decisions guide's prices; menus, rules and Say hi use no AI.

| Server | Joins a day | Decisions | AI cost | Discord actions |
|---|---|---|---|---|
| 100 members | ~1 | ~1 | **about $0.00001** | a few |
| 5,000 members | ~40 | ~40 (groups in one call) | **about $0.0003** | under 40 posts, ~40 roles, plus menu presses |
| 50,000 members | ~400, plus a 300-join raid | ~400 (none for the raid) | **about $0.003** | under 100 posts (15-minute batches), a few wave posts for the raid, 400 roles and 300 held ones given after the raid (12 minutes at 25 a minute) |

**When the AI budget runs out:** names are checked by the pattern alone until it comes back. Everything else works.
When camel is slow or down instead, a card waits up to 10 minutes for the check, and then the pattern decides.

## 9. Changes people will ask for

1. **"Say *Welcome to the Cafe, grab a coffee!*"** The Welcome message default in `config.ts` (WELCOME_TEXT, in
   COPY), which `settings.ts` uses. A server already using the bot changes it in setup (✏️ Message). The title is
   WELCOME_TITLE.
2. **"A color / pronoun / game role menu."** Add or change a preset in PRESETS (`config.ts`); tell the owner to open
   `/… welcome menu` and pick it. Roles are made if missing. Never build menus in code that bypass the table.
3. **"Give everyone @Member when they join."** Tell them to pick it in setup. To default it for every server: not
   possible (role ids are per server); the builder explains. "And everyone already here": a staff command that pages
   `listMembers` and queues the roles (`role` jobs, 100 a minute), in its own file (`bulk.ts`); later scope.
4. **"A welcome image with their avatar."** The card already shows the avatar; a banner or GIF is the Picture setting.
   A drawn card (name on a background) isn't possible yet (section 11): say so once, offer the layout.
5. **"DM new members."** WELCOME_DM = true in `config.ts` (servers are then asked for Manage Messages), and the Welcome
   DM setting's default in `settings.ts` if every server should DM.
6. **"Reaction roles with emoji."** Explain once that buttons do the same and keep working after downtime. If they
   still want reactions: `reactions: true`, a `reaction` handler in `reactions.ts` using `roles.ts`'s `changeRole`,
   menus keyed by message and emoji in a new table.
7. **"Show who invited them."** INVITES = true (later scope): `invites: true` (Manage Server), `{inviter}` (a name,
   never a ping), invite uses stored per server in `welcome_invites`, "Invited by **Ann**" only when one invite's count
   went up.
8. **"In French / Spanish."** The COPY object, COMMON_RULES, PRESETS and the defaults in `config.ts`. `{nth}` makes
   English ordinals, so translated words use `{count}`.
9. **"Goodbye messages" / "log who joins and leaves."** Tell them to turn on Goodbye messages, or pick a Join log
   channel, in `/settings` (with moderation in the bot, its server log's "Log joins and leaves" instead). Words in
   `config.ts`, what is logged in `log.ts`.
10. **"Verify people before welcoming them" / "a captcha."** Add the verification template (`use_template`). Nothing
    to change here: Welcome them is Automatic, so welcome listens for `verification:verified` and hides its own I agree.
    Put its Verify button on the Start here card in EXTRA_BUTTONS (`verification:go`).

Also likely: "don't ping them" (`{user}` becomes `{name}` in the message default, `config.ts`; servers change it in
setup), "a few different welcome lines" (WELCOME_LINES in `config.ts`, one picked at random when a server kept the
default message; `cards.ts`), "ping @Greeters when someone joins" (bots can't ping roles: a Join log channel
greeters follow, with notifications on, does it), "delete the welcome after an hour" (a `delete` timer per card in
`batch.ts`), "a newcomer role for the first week" (later scope: a role plus a timer that takes it away), "thank
boosters" (`boosts: true` and a `boost` handler in its own file).

## 10. Edge cases and abuse

- **The bot can't give a role** (no Manage Roles, or its role is below): join roles show a problem (purpose
  `join-roles`) with the fix; menus tell the member and show a problem (`role-menu`); I agree too (`rules`). Discord's
  one error covers both causes, so the words name both: "Make sure I have Manage Roles, and move my role above
  @Member in Server Settings > Roles."
- **A role deleted:** join roles skip it ("@deleted-role was deleted, so new members don't get it. Pick the join roles
  again."); menus drop it and edit their message; the agreeing role is cleared with a problem.
- **A channel deleted or the bot removed from it:** `core.post` stops after 3 refusals and shows it; the checklist says
  it; a deleted Start here or menu message is noticed on the next edit (Unknown Message) and marked "Post it again".
- **No system channel and no welcome channel:** nothing is posted; a problem "There's no welcome channel. Pick one with
  the welcome setup command." once.
- **Joins don't arrive** (no members intent): setup probes with `listMembers(guild, { limit: 1 })` (it throws without
  the intent), at most once a day per server, and keeps the answer in `welcome_state`; a join in the last day says yes
  without asking (written at most once an hour), so a server with joins is never probed. Discord or camel saying wait
  is not a "no": the old answer and the time it was asked stay. The checklist and `/settings` say it. Interactions keep working, and I agree welcomes recent joiners. If
  the intent comes back, a joiner who already pressed I agree isn't welcomed twice (their row is `welcomed`).
- **DMs closed:** the DM is skipped and logged. Nothing else waits on it.
- **Raids:** in raid mode (core's shared state) only wave cards, no DMs, join roles held until it ends, log lines a
  minute apart. Without raid mode (welcome alone), a batch of 10 or more is a wave card and the next 10 minutes stay
  wave cards. No AI is spent on a raid either way. Quick leavers come off their cards. Kicking and timeouts are
  moderation's job (it locks no channels: its raid card tells staff how to lock by hand); raid mode starts in moderation and
  verification; the join log's ⚠️ new-account lines help staff spot a raid.
- **A join rush that isn't a raid** (a streamer's shout-out): the same wave cards, with join roles through the queue
  (100 a minute). Nobody is pinged, which is what a busy channel wants anyway.
- **Join-and-leave spam:** a card is deleted when someone leaves within 10 minutes; a rejoin within a week gets no card.
- **A banned raider:** looks like a leave (section 11). Within 10 minutes there's no goodbye anyway; goodbyes are off
  by default and say "left", never anything warm.
- **Offensive names:** hidden from cards and shown to staff; a wrong call is undone with "Welcome them by name". An
  offensive name the check missed: staff delete the card (anyone with Manage Messages can).
- **Many servers, one bot:** every row is per server; the bot's caps are shared (120 role actions a minute, 10 DMs a
  minute, one event at a time). The queue keeps join roles under 100 a minute, and member presses are slowed per
  member so one busy server can't use them all.
- **Spam-clicking menus:** CLICK_GAP_MS and CLICKS_A_MINUTE per member.
- **Privilege escalation:** a Manage Roles moderator can't add roles above their own highest role to a menu or join
  roles; managed roles, the server's staff roles (core v2), level rewards and the Verified role are refused;
  staff-sounding names are warned (the bot can't see a role's permissions, section 11). Only the person pressing is
  ever changed.
- **Color roles that don't show:** a name takes the color of its highest colored role, so a color menu below a
  colored @Member does nothing visible. The menu panel warns (section 5); the bot can't move roles it didn't make
  above others safely without knowing its own position.
- **Say hi spam:** one press per person per card (the key); edits shared every 5 s; a raid's wave cards have no Say
  hi.
- **An offensive avatar:** not checked (section 8). Staff delete the card; group cards show 4 avatars at most and wave
  cards none.
- **Two staff editing one menu:** each press re-reads the row; the last save wins; panels redraw from the table.
- **A role in two menus:** each menu handles its own roles; "just one" swaps only within its menu.
- **Mentions in staff's words:** camel never pings roles, @everyone or @here, so a role mention in a message is shown,
  not pinged. Only `{user}` pings.
- **Text too long:** core's fitting (4,000 characters a layout); names are cut at 80, a group card holds 9 people.
- **The count:** Discord's estimate can lag or include bots. Each card reads it once and shows the larger of it and
  the last count shown plus one; a leave takes one off.
- **A big server's first menu:** the bot has 30 role changes a minute across all its servers (section 11). Members
  slowed by it are told to try again in a minute, and nothing is half done (a swap gives the new role first). The
  README tells big servers to announce a new menu in waves (or not at all: it's in Pick your roles).
- **Previews:** `listRoles` gives sample roles, joins come from the preview's member event, nothing is really changed;
  the builder fires `core:timer` by hand for the flush.

## 11. Platform gaps

| Gap | Workaround in v1 | What would fix it |
|---|---|---|
| Joins and leaves need the members intent, which the shared app has only while Discord allows. | Start here card, rules, I agree, menus and `roles` work without it; while joins don't arrive, I agree welcomes anyone who joined in the last week; setup probes and says so. | camel turns Discord's own join message (type 7, in the system channel) into a `member` join for bots with `members` when the app lacks the intent, as it does for boosts. (That fix would need Discord's join message left on, against the checklist's advice: the advice changes with it.) |
| The bot can't read whether Discord posts its own join message (the system channel's flags). | The checklist's ℹ️ line shows whenever the welcome channel is the system channel, worded "If Discord also posts…". | The flags on `ServerInfo`. |
| camel allows a bot 30 role changes a minute across all its servers. A big server's new menu, or a raid's join roles, outrun it. | Per-member slowing, honest "try again in a minute", join roles through the queue, held during raids. | A per-server share of the cap, or a higher cap for role changes members ask for themselves. |
| (Done) A command event carried only the plain name, so `setup` in welcome, moderation and verification collided. | The platform now puts the group on command events and core v2 routes by it. Fallback: `welcome-setup` (section 5). | Done (`event.group`). |
| The module can't tell whether it runs on the shared app or its own, so it can't write the command as members type it. | Member copy names buttons, never commands; the joins line shows both the shared and own-app advice. | An `app: "camel" \| "own"` on events or ctx. |
| Editing a message outside the press that made it, in a channel the bot isn't added to, may fail. | Start here cards and posted menus say when they can't be kept up to date, and are marked "Post it again" when an edit fails. | (Check on a real server; maybe nothing to fix.) |
| No `pending` (rules screening) flag on joins, and no event when screening is passed. | The Wait before giving them delay, with help text naming rules screening. | `member.pending` on join, and an `action: "pass"` from GUILD_MEMBER_UPDATE when it clears. |
| A ban arrives as a leave. | Goodbyes off by default and neutral; no goodbye within 10 minutes. | `MemberEvent.reason: "ban"` (from GUILD_BAN_ADD). |
| The bot can't see its own highest role, or a role's permissions. | Role order failures explained after the fact; staff-hierarchy check; STAFF_WORDS warnings. | `GuildRole.permissions` and an `own` flag in `listRoles`. |
| Select options have no emoji and no default. | A private picker of buttons that shows state (✓, green); emoji in labels. | `emoji` and `default` on select options. |
| Forms can't be filled in (they're fixed in the manifest). | "Leave empty to keep it"; current values in the panel; rules, and a menu role's emoji and note, edited one at a time from a select. | A `value` per field when a button opens the form. |
| No lasting files: attachment links expire in about a day, and a made image lives one event. | The picture is a link to an image site; no generated or drawn cards. | A small file store for a bot's pictures. |
| No drawing (canvas) to put a name on a background. | A layout with the avatar beside the text and an optional banner. | A card renderer in camel (`ctx.images.card`), or the file store plus a template image. |
| (Ours, not the platform's) Modules can't tell each other things today. | Core v2's bus (`verification:verified`, `raid:ended`, `welcome:welcomed`), registry and shared raid state (seams.md); EXTRA_BUTTONS for buttons. Welcome ships after core v2. | (Core v2.) |
| Discord doesn't say whether a server is a Community server. | Also point to is a manual choice. | `ServerInfo.features`. |
| Invites need Manage Server and are ambiguous. | Off in code (INVITES), later. | Discord's own join-method data has no bot API. |
| No roles on a leave, no role-change events. | No sticky roles (Discord's own timeouts already survive a rejoin). | Roles on the leave event. |

## 12. Out of scope

- **Drawn welcome images** and per-join generated pictures: not possible to keep, slow, and $0.01 a join (section 11).
- **Real verification** (questions, checks, account-age gates, staff approval, alt detection): the verification
  template. This module has the I agree step (when nothing else lets people in) and the seam.
- **Anti-raid actions** (kicks, bans, timeouts, starting raid mode): moderation and verification; moderation locks no
  channels, and its raid card tells staff how to lock by hand. This module posts wave cards, holds its join roles and tells staff.
- **A member-count channel** ("Members: 1,234" as a channel name): it needs Manage Channels and Discord allows 2
  renames per 10 minutes. A stats template's job.
- **Invite tracking and invite rewards:** later, behind INVITES.
- **Sticky roles, temporary self-roles, role shops, level roles:** sticky roles need data the platform lacks; shops are
  economy; level roles are leveling.
- **Reaction roles:** buttons replace them (they survive downtime and deleted reactions, tell members what happened,
  and need no `reactions` flag); a change on request (section 9).
- **Editing Discord's Onboarding or Server Guide:** no API in camel; the module links to them instead.
- **AI-written welcome lines:** the staff's own words are the server's voice, and an AI riffing on usernames is a
  risk. Later, as an option.
- **Several welcome channels or languages per server:** one channel and one message per server; a translation is a
  code change.

## 13. Acceptance scenarios

Each is a `TemplateRig` test (`tests/templates-welcome.test.ts`) or a builder-eval task. Server A (300 members, so
BATCH is 1 minute) unless said; `rig.member("join")` is Cy by default. Tests that need core v2 (the bus, the
registry, raid state) are marked ².

**Joining**

1. Given no settings and a system channel the bot is in, when Cy joins, then one layout goes to the system channel
   with "Welcome, Cy!", "Hi <@Cy>, make yourself at home in **Server A**. We're glad you're here!", Cy's avatar as the
   thumbnail, a "Say hi" button and "You're member #N.", and no role is given, no DM sent.
2. Given an app joins (`bot: true`) with Roles for bots that join = @Bots, then it gets @Bots and no card.
3. Given Roles for everyone = @Member, when Cy joins, then `addRole(@Member)` comes before the post.
4. Given Discord says slow down on the first role, then the rest go into the queue (`role`, `moderation` lane) and the
   card is still posted.
5. Given Wait before giving them = 10m, when Cy joins, then no role now; after the `role` timer fires, @Member is given;
   if Cy left before, nothing fails.
6. Given a card was posted 20 s ago, when Dee joins, then nothing is posted now and a `flush` timer is due 40 s later;
   when Eve joins 30 s after Dee, the timer is still due at the same time; when it fires, one group card has Dee and
   Eve.
7. Given 4 joins in one batch, when the flush fires, then one group card mentions all 4, its gallery has 4 avatars,
   and "4 new members." is at its foot; given 6, it mentions 6 and has no gallery.
8. Given 12 joins in one batch, then the wave card says "12 people just joined.", mentions nobody, has no gallery and
   no Say hi, `ctx.decide` isn't called, and the join log (if set) gets one 🌊 line, not 12.
9. Given a wave card 3 minutes ago, when 2 more join, then their card is a wave card too (WAVE_QUIET_MS).
10. Given a group of 3 waiting, when the flush fires, then `ctx.decide` is called once with `items` of 3.
11. Given a server of 20,000 members (Discord's estimate) and a card 2 minutes ago, when Dee joins, then the flush is
    due 13 minutes later (BATCH 15 minutes).
12. Given Cy joined 3 minutes ago and got a single card, when Cy leaves, then the card is deleted, no goodbye is
    posted (even with goodbyes on), and Cy's row has `left_at` and no avatar.
13. Given a group card for Ann, Bo and Cy 3 minutes ago, when Cy leaves, then the card is edited to welcome Ann and Bo;
    when both of them leave too, it is deleted.
14. Given Cy was welcomed 2 days ago and left, when Cy rejoins, then roles are given, no card is posted, and the join
    log says "came back".
15. Given the name "join discord.gg/abc", then the card says "Welcome!" with HIDDEN_TEXT, no mention, no thumbnail,
    and `ctx.decide` isn't called (the pattern caught it).
16. Given `ctx.decide` answers 0.95 for a name, then it is hidden and the join log has the 🙈 line with "Welcome them
    by name"; Alex (not staff) pressing it gets "Only the staff can do that."; the owner pressing it posts the normal
    card, and pressing again says "They've been welcomed by name already."
17. Given the AI budget is used up (`decide` throws), when Cy joins, then the card is posted with Cy's name.
18. Given two joins with Discord's estimate staying at 60 (it counts the first), then the cards say #60 and #61.
19. Given Discord's estimate is 100, when the first card goes out, then the foot reads "🎉 You're member #100! That's a
    milestone."
20. Given the welcome channel refuses three times (`rig.refuse`), then the fourth join tries nothing there and
    `/settings` shows the welcome problem with Recheck.

**Raids and the other modules** ²

21. Given raid mode is on (`core.raid`), when 3 people join, then their card (after GATHER_MS) is a wave card, no role
    is given (their rows hold `raid`), and no DM is sent; when `raid:ended` is emitted, their roles are queued, and the
    one who left meanwhile is skipped.
22. Given verification in the bot and Welcome them Automatic, when Cy joins, then no card; when `verification:verified` comes
    with `newHere: true`, Cy's card is posted; when it comes for Ann with `newHere: false`, nothing is posted.
23. Given verification in the bot, when Alex presses Rules, then the rules show with "You agree to these when you
    verify." and no I agree; the rules panel offers no agreeing role.
24. Given leveling in the bot with @Level 10 as a reward, when the owner picks @Level 10 for a menu, then it is left
    out with the level-reward line.
25. Given @Mods is a staff role in /settings > General, when the owner picks it as a join role, then it is left out
    with "@Mods is one of this server's staff roles, so I left it out."
26. Given moderation in the bot and a Join log set, when Cy joins and later leaves, then welcome's log has no
    joined or left line for Cy; a hidden name still gets its 🙈 line.
27. Composed with moderation, verification, tickets and leveling, the bot checks clean, this module's command text is
    under 600 characters, the `setup` commands route by group (or the fallback names are used), and a join, a menu
    press and `/settings` work together.

**Say hi, goodbyes and the log**

28. When Alex presses Say hi on Cy's card, then the card is edited to end "👋 Alex said hi." and Alex privately gets
    "You said hi to Cy. 👋"; again: "You already said hi to Cy."; Cy pressing it: "This is your welcome!…".
29. Given 6 people press Say hi within 3 s, then the card is edited at most twice, and its last edit names all 6
    ("Ann, Bo and 4 others said hi.").
30. Given goodbyes on and Cy joined 2 days ago, when Cy leaves, then "**Cy** left. We're N now." goes to the goodbye
    channel (or the welcome channel when empty).
31. Given a Join log and 30 joins in a minute, then the log gets at most one post that minute, with 10 lines and "And
    20 more."

**Rules and I agree**

32. Given no rules, when the owner presses "Start from common rules", then 7 rules are stored and the panel lists them.
33. Given rules and Role for agreeing = @Member, when Alex presses Rules, then a private layout lists them with "I
    agree"; pressing it gives @Member and shows "Thanks for agreeing! 🎉 You now have @Member."; pressing again: "You've
    already agreed. Thanks!"
34. Given Welcome them = Once they agree, when Cy joins, then no card; when Cy presses I agree, then Cy's card is
    posted.
35. Given joins don't reach the bot (the probe failed) and rules with no agreeing role, when Dee (joined 2 days ago)
    presses I agree, then Dee's card is posted; when Ann (joined 2 years ago) presses it, she is thanked and no card
    is posted.
36. Given Welcome them = Once verification lets them in and no verification module, then joins are welcomed as they
    come and the setup checklist shows the warning.
37. Given 15 rules, when "Add a rule" is submitted, then "That's 15 rules, the most there can be." and nothing is added.

**Role menus**

38. When the owner picks the Colors preset in a server without those roles, then 7 roles are made with their colors
    and the menu panel opens with them, mode Just one.
39. Given a Colors menu and a colored @Member above its roles, then the menu panel shows the color-order warning.
40. Given a posted Colors menu, when Alex presses Red, then Alex gets @Red and a private picker shows "Added 🔴
    **Red**." with Red as "✓ Red" in success style.
41. Given Alex has @Red, when Alex presses Blue in the picker, then @Blue is given before @Red is taken, and the line is
    "Swapped 🔴 **Red** for 🔵 **Blue**."; given @Blue is refused (`refuseRoles`), then @Red stays and the refusal is
    said and shown in `/settings`.
42. Given a menu Up to 2 and Alex has two, when Alex presses a third, then nothing changes and "You can have up to 2
    from this menu. Take one off first."
43. Given Just one, for good, when Alex has picked Lions and presses Tigers, then nothing changes and the "it stays"
    line is said.
44. Given Only for @Verified, when Sam (without it) presses, then "This menu is for members with @Verified." and no role
    action.
45. Given a role in a posted menu is deleted, when Alex presses it, then "That role doesn't exist any more…", the
    menu's message is edited without it, and a problem shows.
46. Given Alex presses 11 times in a minute, then the 11th gets "Slow down a little…" and no role action.
47. Given a moderator (Manage Roles, not owner) picks a role above their own highest for a menu, then it is left out
    with "You can only pick roles below your own highest role."
48. Given a menu with 23 roles and look "A button per role", when posted, then it shows one "Choose roles" button.
49. When the owner picks Red in "Give a role an emoji or a note…" and submits "🍒" and "Bold and bright.", then the
    menu shows "🍒 **Red** Bold and bright." and its buttons use 🍒.
50. Given two menus, when Alex runs the roles command, then a picker shows step 1 of 2; Next shows step 2; Done ends
    with "You're all set. 🎉 Press Pick your roles any time to change them."
51. Given a posted menu, when the owner changes its roles, then its message is edited at once; when it is deleted
    (with the confirm), its message is deleted and members keep their roles.
52. Given 10 menus, when the owner picks "New menu from… Empty", then "That's 10 menus, the most a server can have…"
    and nothing is made.

**Setup, the Start here card, without joins**

53. When the owner runs setup, then a private layout has the preview (the owner's own card, buttons disabled) and the
    checklist; picking #welcome in "Where welcomes go" saves `channel` and redraws "> Saved. Welcomes go to #welcome
    now."
54. When the owner presses Send a test, then the owner's card is posted in #welcome through `core.post` and deleted
    when the `test` timer fires; given #welcome refuses, then the notice says why and the checklist shows it.
55. Given `listMembers` throws (no intent), then the checklist starts with the "Discord isn't telling me when people
    join" line, and `/settings`' Welcome page shows it too; the Start here card, Rules and menus still work.
56. When the owner picks #rules and #general as guide channels, then their notes are "Read these first." and "Say hi
    and chat.", and the card's preview lists them.
57. When "Post Start here card" is pressed in #start, then the card is posted there; after a rule is added, it is
    edited to match; after the guide is changed in `/settings` (`settingsChanged` ²), it is edited too; posting it
    again in #lobby deletes the one in #start.
58. Given the picture "https://cdn.discordapp.com/attachments/1/2/a.png", then the form is refused with "Discord file
    links stop working after a day…"; given "https://media.example.com/hi.gif", then the card has a gallery with it.
59. Given servers A and B, then menus, rules, notes, counts, cards, batches and log lines never mix.

**Builder eval tasks**

- "Welcome people in #welcome with their picture, give them @Member, and add a color picker." → uses the template;
  changes the message default only if asked; tells the owner to add the bot to #welcome, then pick @Member and the
  Colors preset in setup.
- "Welcome new members in Spanish and DM them the rules." → COPY and defaults in Spanish, WELCOME_DM on, a note that
  servers are asked for Manage Messages.
- "Reaction roles for pronouns." → explains buttons once; uses the Pronouns preset; builds reactions only if they
  insist.
- "Welcome people after they verify, and give them a Verify button." → composes verification, changes nothing in
  welcome's settings (Automatic), sets EXTRA_BUTTONS to `verification:go`.
- "Don't ping people in the welcome." → `{user}` to `{name}` in the message default, and tells the owner existing
  servers change it in setup.

## 14. Scope

**v1 must have:**

- Joins: single, group and wave cards; the batch (never pushed back, sized by the server); wave cards after a wave
  and in raid mode; quick-leave cleanup (single and group cards); no second card within a week; the steady count and
  milestones; the name check (pattern, then one decision, one call for a group, none for a wave); join roles now,
  queued, delayed, or held in a raid; bot roles; the DM behind WELCOME_DM.
- Say hi, with shared edits. Goodbyes and their channel. The join log, gathered once a minute, with account age,
  hidden names (and Welcome them by name), rejoins, waves, and moderation taking the plain lines when present.
- The Start here card, self-updating, with guide notes, Also point to and EXTRA_BUTTONS.
- Rules: common rules, add, change and remove one at a time, the agreeing role, I agree, Welcome them (Automatic,
  join, rules, verified), the no-joins fallback, and no I agree when verification is in the bot.
- Role menus: presets, the builder (roles, how many, looks, only for, words, a role's emoji and note, post, update,
  delete), posted menus, the private picker with state, the tour and the roles command, self-repair, refusals said to
  members and staff, the role checks (hierarchy, managed, staff roles, level rewards, Verified, agreeing role),
  staff-name and color-order warnings, per-member slowing.
- Setup: the preview, the checklist with the joins probe, pickers, forms, Send a test, More settings.
- The core v2 seams: `on: { "verification:verified", "raid:ended" }`, `welcome:welcomed`, the registry checks and
  `api.rules`, `core.raid`, `settingsChanged`.

**Later:**

- Invite tracking behind INVITES.
- A newcomer role that goes away after a week.
- Giving join roles to everyone already in the server.
- AI help in the menu builder (emoji and notes suggested from role names, one `ctx.ai` call).
- An optional AI-written welcome line.
- Drawn cards or a kept banner, once camel can keep files or draw.
- Queued menu presses for big servers (needs a "what they want" row per member, so the picker stays honest).
- Joins from Discord's join message without the intent, `pending`, bans told apart: once the platform has them
  (section 11), the module uses them with no change for servers.

**If v1 must be smaller,** cut in this order: the join log (and Welcome them by name), bot roles and Also point to,
the "for good" and "up to N" modes (keep any and one), Only for, a role's emoji and note, milestones. Keep batching,
wave cards, quick-leave cleanup, the name check, Say hi, the Start here card, the rules step, the private picker and
the verification and raid seams: they are what make it better than the usual bot, and what keep it safe beside the
other tier-1 templates.

## Review

Second author's pass (2026-10-28). What changed and why, shortest first.

**Changed**

- **Batching made simpler and safer.** The minute counters (`minute_at`, `minute_joins`, `wave_since`, a cached
  `getServer`) are gone. Now one rule: a quiet spell posts at once; anyone else waits in a batch whose time is set
  once by its first member and never moves (the bug a stream of joins would cause). Waves are judged at flush time by
  batch size, and stay on for 10 minutes so a raid's tail isn't pinged one by one. Fewer columns, one function, the
  same behaviour for every way someone gets welcomed (join, I agree, verified, by name).
- **Big servers.** The batch window grows with the server (1, 5, 15 minutes). At 1 minute, a 50,000-member server's
  #general would get up to 400 cards a day.
- **Raids** use core v2's shared state: wave cards only (matching verification's seam), no DMs, and join roles held
  until `raid:ended`, because 300 join roles would hold the queue's moderation lane while moderation needs it for raid
  timeouts. Names in a wave aren't checked (nobody is named), so a raid costs no AI.
- **Costs** were about 100 times too high ($0.0005 a decision). At the decisions guide's prices a name check is about
  $0.000006 (an estimate); a 50,000-member server is about $0.003 a day.
- **Rules ownership decided** (principle 8, section 3): welcome keeps the words and the Rules button; agreement
  belongs to whatever lets people in. With verification in the bot, welcome shows no I agree and no agreeing role.
- **Verification seam** moved to the bus: `on: { "verification:verified" }`, skipping `newHere: false`, instead of
  `greet()` through `core.of`. Verify button is `verification:go`, on the Start here card only (a welcome card is
  posted after verifying, so a Verify button there made no sense). Welcome them defaults to Automatic, so adding
  verification later needs no settings change.
- **Without the members intent** I agree now welcomes recent joiners by itself (by `joinedAt`, so regulars aren't
  greeted). Staff no longer have to find a setting. The checklist line says what still works in plain words.
- **Role checks** now use core v2's staff roles, leveling's reward roles and verification's Verified role (registry),
  and refuse the agreeing role in menus and join roles: each was a way to skip a gate.
- **Menu builder:** the "one line per role" paste form became a select of the menu's roles that opens a two-field
  form (emoji, note). A color-order warning, because "I picked Red and nothing changed" is the classic color-menu
  failure.
- **The card:** a description of how it looks in Discord, milestone lines, a default message that doesn't say
  "welcome" twice, avatars only for groups of 2–4. Say hi stays (it's quiet, and the newcomer sees real names), with
  edits shared every 5 s against Discord's per-channel edit limits.
- **Join log** gathered once a minute (a raid was 300 posts), and with moderation in the bot it keeps only welcome's
  own lines. "Welcome them by name" no longer disables the button (that needed redrawing a multi-line log).
- **Setup:** Send a test (admins expect it, and it proves the channel works before a real join does). Day-one table
  for 20, 2,000 and 50,000 members. "Add the bot to your welcome channel" in camel-builder's last message, the
  likeliest cause of "it does nothing".
- **Copy:** member copy no longer names commands (`commandPath` doesn't add `/camelBot`, and the module can't tell
  which app it's on). The Discord join-message advice says to turn off only the random welcome message, keeping boost
  messages. Rules capped at 200 characters so 15 fit one message.
- **Feasibility notes:** the `setup` command collision (plan: core v2 adds the group; fallback names), the 30 role
  changes a minute cap, and edits outside the bot's channels are now platform gaps with workarounds.

**Kept on purpose**

- **Say hi.** It's a quiet button (no message, no ping) that turns a bot's card into people greeting someone, and it
  disappears in waves. In a big server few will press it, and it costs nothing then.
- **The five menu modes.** They are one select of six plain options ("Any number", "Just one", "Just one, for good",
  "Up to 2/3/5"), plus the optional Only for picker. Cutting "for good" or "up to N" saves a few lines of code and
  loses team picks and pronoun pairs; they are next on the cut list, not in it.
- **The Start here card.** It's welcome's, and it's what works with no members intent. It doesn't overlap
  verification: verification's panel gates the server, the Start here card guides people once in, and carries a
  Verify button when it sits in a channel unverified people can see.

**Seams pass** ([seams.md](seams.md), 2026-10-28): events are `verification:verified` and `raid:ended`; welcome
emits `welcome:welcomed` for the AI character and exports `rules(guild)`; its plain join lines step aside only when
moderation's log shows every join (`joinLog`), so a server with moderation's log off still sees joins; only `setup`
needs a fallback name; channel locking is moderation's opt-in, not verification's.

**For the founder or lead to settle**

1. **Verification's matching change.** Done (seams.md, 2026-10-28): with welcome in the bot, verification's Rules
   text is unused, its check card carries welcome's 📜 Rules button (`welcome:rules`), and agreeing stays
   verification's, since it is what lets people in.
2. **Wave cards in a raid, or nothing?** I kept wave cards (real people join during raids, and verification's spec
   says welcome stops naming and pinging, not posting). Silence is the stricter choice.
3. **Holding join roles during a raid** delays real newcomers up to the raid's length (moderation's lasts 15 minutes
   past its last sign). I chose safety and a free moderation lane over speed.
4. **The batch window for big servers** (15 minutes from 10,000 members) is my judgment, not measured. The biggest
   welcome server in production today is 2,766 members, where it's 5 minutes.
5. **Reading another module's data through the registry.** Settled: core v2's registry gives each module's `api`
   functions (`leveling.rewardRoles`, `verification.verifiedRole`, `moderation.joinLog`), seams.md section 4.
6. **Size.** This is a big module (about 15 files, likely 1,800 lines against leveling's 475). It's tier 1, and each
   part is one file with one job, but if the implementer's first cut is too big for camel-builder to change well, the
   cut list in section 14 is the order.
