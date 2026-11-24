# Stream alerts

Template id `streams` (`templates/lib/streams/`), tier 3 (45 KB), catalog order 76, command group `stream`. It posts
when a Twitch channel goes live and when a YouTube channel posts a new video. A live alert turns into an "ended" card
with the replay when the stream ends. It pings a role that members give themselves with 🔔 Notify me. Staff add the
server's channels in one form, up to 10 at a time. With one switch, members link their own Twitch channel, proved
with a code in their Twitch bio.

Twitch uses camel's own Twitch app (`ctx.twitch`, the `twitch` event), which is on in production: no keys, no polling,
alerts within seconds. YouTube uses its public feeds through camel's shared feed watching (`ctx.feeds`, the `feed`
event): no key, no polling in the bot, usually within 15 minutes. A Live now role, weekly clips, Kick and YouTube live
alerts are later (section 14). TikTok is left out (section 12).

## 1. Who it's for

**What people build** (production, 1,721 published bots):

- **About 13 bots do Twitch or YouTube alerts** (4 name Twitch, 9 YouTube). All poll with `ctx.fetch` and a pasted
  key or a scraped page: keyless go-live alerts were impossible until main's Twitch support. The count is low because
  they couldn't, not because nobody wants it.
- **They are almost all all-in-ones** (only 3 are alert bots alone). So the module composes cheaply: no message
  handler, two commands, seams that cost nothing when the other module isn't there.
- **6 of the 13 were used by people other than the owner in the last 7 days**: small servers with one creator, or a
  community of a few streamers (a Minecraft SMP posting its members' uploads; a Twitch gaming community).
- **Reports** (30 days): 3 people said role and @everyone pings from bots didn't ping (now the manifest's
  `mentionRoles` and `mentionEveryone`, decision 16). 4 asked for a safe place for API keys, one of them for Twitch
  (now `ctx.secrets`, and Twitch needs none). 3 asked for a "live" role from presence (later, section 14).

**Jobs it does for a server**

- **A creator's own server**: "I'm live" the moment the stream starts, pinging the fans who asked, and "new video" when
  one goes up. After the stream it shows the replay, not a stale "LIVE".
- **A community of streamers** (gaming groups, SMPs, creator collectives): each streamer's alerts in one channel,
  without staff typing every channel in one by one, without one role pinged for everyone's every stream, and without
  someone else's channel passed off as a member's own.

**Who touches it**

- **The owner or staff** (Manage Server) add channels, pick the alerts channel and the ping role, and may turn on
  members' own channels. Two minutes, once.
- **Streaming members** (only when staff turn it on) link their Twitch channel from a panel.
- **Everyone else** sees alerts, presses Watch, and presses 🔔 Notify me to be pinged.

## 2. What's out there

How the most-used stream alert bots work (genre level; ideas, not copies): setup in a web dashboard or a long
command (platform, channel, Discord channel, ping role, a message with placeholders); an alert card with the title,
game, preview, the streamer's picture and Watch; the better ones edit it to "was live" with the replay at the end.
Many-streamer servers get a role per streamer and members adding themselves. YouTube posts new uploads, with
switches for Shorts and lives. Free tiers cap streamers at 5 to 10 and keep live roles, filters and clips for paid
tiers.

What admins and members complain about: pings that don't ping, with nobody saying why; late alerts from polling, and
alerts that stop silently; a stream that drops for a minute pinging again; "is live" posts hours after the end;
YouTube noise (Shorts, old videos made public, stream replays as new videos); one role pinged for every member's
every stream, and people adding channels that aren't theirs; paywalls and dashboards.

**Discord's own features**: Connections and the Twitch and YouTube integrations (subscriber roles) aren't touched.
Onboarding can ask new members whether they want stream pings: staff point it at the ping role (README tip).
Announcement channels: bots here can't publish, so staff press Publish (section 11).

## 3. Principles

1. **Alerts at the speed of the platform, and honest about it.** Twitch is pushed to the bot within seconds. camel
   reads each YouTube feed every 5 to 15 minutes, and YouTube's feeds ask readers to cache them for 15 minutes
   (`cache-control: public, max-age=900`, checked 2026-10-29), so the copy says "usually within 15 minutes". Nothing
   scrapes a page, and nothing needs a key.
2. **One alert per stream, and it tells the truth at the end.** The alert is refreshed once, 5 minutes in, for the
   first preview picture and any late title. When the stream ends it becomes "was live", with how long it ran and the
   replay. A stream that drops and comes back within 10 minutes reuses its alert without a ping. A channel that goes
   live again within 2 hours gets its alert without the ping.
3. **Pings that work, or say why not.** One button makes a pingable Stream pings role. Every alert pinging that role
   carries 🔔 Notify me, so people opt in right where they see it. Each streamer may have their own ping role, and a
   role staff pick themselves is pinged without the button: the bot hands out only the role it made (a staff role may
   be a subscriber or moderator role). Test alert, and every alert that pings, check that the role can be pinged and
   say what to change when it can't.
4. **Members' channels are safe by default.** Off until staff turn them on. A member links only their own channel
   (proved), one each, posted in the members' channel, pinging nobody. A cheap AI check holds back streams whose
   title or channel name breaks the rules, 18+ streams stay out unless staff allow them, and a channel staff remove
   stays removed.
5. **It never holds the bot up.** No message handler. A go-live followed in many servers is split over core timers.
   The bot fetches no YouTube feed: camel does, and a new video arrives as one `feed` event.
6. **It fails loudly.** A channel it can't post in, a role it can't ping or give, a YouTube channel that hasn't
   answered for a day, a Twitch channel that was renamed: each shows on /settings and on the setup card, with what to
   do.

## 4. Out of the box

**Added with no setup.** If camel-builder made the bot for a creator ("post when I go live on twitch.tv/sam_plays"),
their channels are in `FEATURED` (config.ts), and the Twitch ones in the manifest's `twitch.channels`. A go-live
reaches:

- **the bot's only server**, found with `ctx.discord.getServer()` (no server given), when the bot is in one; and
- **any server where staff opened `/stream setup`** or someone pressed one of its buttons. That first event there
  makes the server's `FEATURED` rows. A bot can't list its servers (section 11), so in a bot in several servers, a
  server that never did either gets nothing. camel-builder's reply says to run `/stream setup` once.

There, the alert posts in the **Alerts channel** setting, else in the server's system channel (where Discord posts
joins). With neither, nothing posts and /settings shows "Pick an Alerts channel on this page." Nobody is pinged and
the alert has no 🔔 Notify me until Make a ping role made one. The alert is refreshed 5 minutes in and turns into "was
live" with the replay when the stream ends. With nothing in `FEATURED`, nothing happens until staff add a channel.
`/help` lists `/stream setup`.

`/stream setup` in this spec's copy is the name the bot registers: `/setup` in a bot of streams alone (decision 6),
named in one place in `views.ts`.

**The two-minute setup**

1. `/stream setup` in #streams shows the setup card (private).
2. **Add channels** opens a form. Paste one link a line ("twitch.tv/sam", "youtube.com/channel/UC…"), up to 10.
   "Following **Sam**, **Jo** and **Ann** on Twitch. I'll post in #streams when they go live." The first add also sets
   the Alerts channel to the channel the card was opened in.
3. **Make a ping role** makes @Stream pings (mentionable) and picks it. Alerts now ping it and carry 🔔 Notify me.
4. **Test alert** posts a sample in #streams (no ping) and says privately what works.
5. For a community: **Members link their own: Off** turns it on, and **Post the panel** puts a "Share your streams"
   card in the channel.

Most servers never open /settings. The defaults: show the end with the replay, ping again only after 2 hours, no
Shorts, members' channels off.

**Day one, a streamer's own server.** camel-builder put `sam_plays` in `FEATURED`. Sam goes live that evening, and
within seconds "**Sam** is live on Twitch!" shows in #general (the system channel), pinging nobody. After the stream
the card says "was live · 3 h 12 min" with Watch the replay. Sam opens `/stream setup`, picks #announcements in Where
alerts go, presses Make a ping role and Test alert, and the next stream pings @Stream pings. Fans join the role from
the alert itself.

**Day one, a community with 10 streamers.** Staff paste the 10 Twitch links into one Add channels form and press Make
a ping role. Two streamers with big fan bases are added again with their own role in Ping for these. Each alert pings
its own role, so Jo's fans hear about Jo only (staff hand out @Jo fans; the alert has no Notify me for it), and each
channel pings at most once in 2 hours. To
let members add themselves, staff turn on Members link their own and post the panel in #self-promo. Members' streams
post there and ping nobody.

**The three sizes**

| | 100 members | 5,000 members | 50,000 members |
|---|---|---|---|
| Typical use | The owner's Twitch and YouTube, @Stream pings | 5-10 server channels, 10-20 members' channels | 25 server channels (the cap), 25 members' (the cap) |
| A day | 1-2 alerts, 3-4 edits | 15-30 alerts, about 60 edits | 40-60 alerts, about 150 edits |
| Cost | No AI. No feed fetches by the bot | Under a cent a month of `ctx.decide` | A few cents a month |

## 5. Members' side and staff's side

All copy is final unless marked. `{name}` is the channel's display name, escaped. Titles and games are escaped, cut to
140 and 60 characters, and have mentions defused (section 10).

### 5.1 The live alert (Twitch)

A layout message, posted with `core.post({ guild, channel, purpose: "live" })` (`"member-live"` for members'
channels):

```
text       {the Live message, filled}                         e.g. "@Stream pings **Sam** is live on Twitch!"
container  accent 0x9146FF
  section  "### 🔴 [Sam](https://www.twitch.tv/sam) is live"
           "**{title}**"
           "🎮 {game}"
           accessory: thumbnail, the channel's picture
  gallery  the stream's preview picture (1280x720), description "{name}'s stream"
  text     "-# Started <t:S:R>"
  row      link button "Watch on Twitch" → the channel's page
           button "🔔 Notify me" (secondary, `streams:ping:<role id>`; only when the alert pings the role Make a
           ping role made: any other role is pinged without it)
```

- The first text is the only place a ping can be, so the ping always lands, and edits never ping.
- No game: that line is left out. No title in the event: `ctx.twitch.stream(login)` once; still none, it's left out.
- No channel picture: the section's accessory is the Watch button, and the row keeps only Notify me.
- **The refresh**, once, 5 minutes in (`REFRESH_AFTER`): a new title or game, and the preview's new URL (camel gives
  one every 5 minutes, so Discord fetches a current frame rather than the one it saw at the start).
- **Back live.** A go-live within 10 minutes of the same channel's end (`REUSE_MS`) edits the same alert back to live,
  with "-# Back live <t:B:R> after a short break · Started <t:S:R>" (S the first start). No new message, no ping.

**When the stream ends** (the When a stream ends setting):

- **Show it ended, with the replay** (default). The alert becomes:

```
text       (unchanged)
container  accent 0x4F545C
  section  "### ⚫ [Sam](https://www.twitch.tv/sam) was live"
           "**{title}**"
           "🎮 {game} · ⏱️ 3 h 12 min"
           accessory: the channel's picture
  gallery  the replay's picture, when Twitch has one yet
  text     "-# Streamed <t:S:f> to <t:E:t>"
  row      link "Watch the replay" → the replay (else link "Visit the channel")
           button "🔔 Notify me" (as the live alert: only for the role Make a ping role made)
```

  The replay is `ctx.twitch.videos(login, { type: "archive", limit: 1 })[0]` when it was made within 15 minutes of
  the stream's start (a channel that doesn't keep past broadcasts has none). The length is the replay's `seconds`
  when there is one, else end less start.
- **Delete the alert**: the message is deleted.
- **Leave it as it was**: nothing changes.

### 5.2 The new video post (YouTube)

A plain message (not a layout), so Discord shows its own player:

```
content   "{the New video message, filled}\nhttps://www.youtube.com/watch?v={id}"
          e.g. "@Stream pings **Sam Plays** posted a new video!\nhttps://www.youtube.com/watch?v=abc"
row       "🔔 Notify me" (only when it pings the role Make a ping role made)
```

- A Short (with Shorts on): "{ping} **{name}** posted a new Short!" and its `https://www.youtube.com/shorts/{id}` link.
- More than 3 from one channel within 10 minutes (camel sends each new video as its own event, up to 10 a check):
  the first 3 are posted, then one line `…and {n} more new videos from **{name}**:
  <https://www.youtube.com/channel/{id}/videos>` (no ping), edited as more come.
- The link always goes on its own line under the message, even when staff take `{url}` out, since the player is the
  point.

### 5.3 🔔 Notify me (anyone; private answers)

The button carries the role it gives, and it sits only on alerts pinging the role **Make a ping role** made here (its
id is kept in `ctx.kv`, `streams:join:<guild>`). A role staff picked in Who gets pinged or Ping for these is still
pinged, and carries no button: it may be a subscriber, member or moderator role, which the bot must not hand out.

- Not holding the role: gives it. "🔔 You'll be pinged when they go live or post a video. Press again to stop."
- Holding it: takes it. "🔕 You won't be pinged for these any more."
- The role isn't a ping role here any more: "These pings aren't set up here any more."
- The role isn't the one Make a ping role made (an old alert's button, say): "Staff picked this role themselves, so I
  can't give it out. Ask them for it, or ask them to press **Make a ping role**."
- The role carries permissions, or is a bot's or an integration's (staff edited the role the bot made): "@Moderator
  carries permissions, so 🔔 Notify me can't give it out. Press **Make a ping role** for a role members can join." The
  problem goes on the setup card and /settings (purpose `"notify-role"`).
- Discord refuses the role (role order): "I can't give @Stream pings. Staff need to move my role above it in Server
  Settings → Roles." The problem also goes on /settings (purpose `"ping-role"`).
- A 3-second cooldown per member (`core.cooldown`), silent. A "slow down" from Discord goes to
  `core.queue.add(guild, "role", …, "moderation")` with "🔔 Done in a moment."

### 5.4 `/stream list` (anyone; public)

```
container
  text  "## 🔴 Live now"
        "**[Sam](url)** · Minecraft · since <t:S:R>"     (one line each, 15 at most)
        or "Nobody is live right now."
  text  "## 📺 Channels"
        "🟣 Twitch: Sam, Jo, Ann"
        "🔴 YouTube: Sam Plays"
        "🎥 Members' channels: 14"                        (with members' channels on)
  row   "🔔 Notify me"                                     (with the role Make a ping role made)
```

Names past 3,000 characters end with "…and 12 more". It reads only the module's table (no Twitch call). A 10-second
cooldown per member: "You just asked. Try again in a few seconds." (private). With nothing followed: "No channels
yet. Staff add them with /stream setup."

### 5.5 `/stream setup` (Manage Server; private)

```
container  accent 0x9146FF
  text  "## 📺 Stream alerts"
  text  "Alerts go to #streams. They ping @Stream pings."            (or "They ping nobody.")
        "Members can't link their own channels."                    (or "Members can link their own Twitch channel.
                                                                      Their alerts go to #self-promo.")
        "Members can't add that role themselves: press **Make a ping role** to give them one they can."
                                                                     (only with a ping role the bot didn't make)
        "⚠️ {problem}"                                               (each open problem, 3 at most)
  text  "**Channels** (3 of 25)"
        "🟣 **Sam** · twitch.tv/sam · 🔴 live"
        "🟣 **Jo** · twitch.tv/jo · #jo-streams · pings @Jo fans"
        "🔴 **Sam Plays** · YouTube"
        "⚠️ **Old Name** · Twitch can't find this channel. Did they change their name?"
        "🎥 14 members' channels"                                    (with any)
        or "No channels yet. Press **Add channels**."
  row   "Add channels" (primary, opens form streams-add) · "Test alert" · "Make a ping role" (only with no ping
        role, or with one the bot didn't make)
  row   select "Remove a channel…" (only with some)
  row   channel select "Where alerts go" (text and announcement; starts on the current one)
  row   role select "Who gets pinged" (0-1; starts on the current one)
  row   "Members link their own: Off" (or "On") · "Post the panel" (only when on)
  text  "-# Wording, Shorts and members' settings are in /settings → Stream alerts."
```

Every press edits this card in place and adds one private line when there is something to say. Its buttons sit only
on this private reply to a Manage Server command, so only that person can press them, and they don't check again (as
leveling's and giveaways' confirms). Opening the card also checks the ping role can be pinged (`listRoles`), so a
warning shows here. The remove select lists the server's channels, then members' channels marked "member", 25 at
most.

**Add channels** (form `streams-add`, title "Add channels"):

- `links` (paragraph, required): label "Twitch or YouTube channels", placeholder "twitch.tv/sam\nyoutube.com/channel/UC…",
  description "One a line, up to 10. A Twitch name works too. For YouTube, the channel's link or ID."
- `where` (channel select, optional, text and announcement): label "Post their alerts in", description "Leave empty
  for the alerts channel."
- `ping` (role select, optional): label "Ping for these", description "Leave empty for the server's ping role."

The answer is one private message with a line per link (and the card refreshed):

- Twitch: "Following **Sam** on Twitch. I'll post in #streams when they go live." Several in one form are joined:
  "Following **Sam**, **Jo** and **Ann** on Twitch. …"
- YouTube: "Following **Sam Plays** on YouTube. New videos go to #streams, usually within 15 minutes."
- With a ping role picked: "-# Their alerts ping @Jo fans."
- The first add, with no Alerts channel yet: "-# Alerts go to this channel. Change it here with Where alerts go."
- Already there: "**Sam** is already on the list. I changed where it posts and who it pings." (when `where` or `ping`
  was given; else "**Sam** is already on the list.") A member's channel added by staff becomes a server channel:
  "**Sam** was a member's channel. It's one of the server's channels now."
- Twitch has no such channel: "Twitch has no channel called **samm**. Check the spelling."
- Not a link it knows: "I can't read **{line}**. Paste a Twitch name or link, or a YouTube channel link."
- YouTube channel not found: "I can't find that YouTube channel. Paste its link, like youtube.com/channel/UC…"
- A YouTube @name without a key: "For a YouTube @name, I need the channel's ID. On YouTube, open the channel and press
  **more** under its name. Then press **Share channel**, then **Copy channel ID**, and paste it here." (With the
  owner's `YOUTUBE_KEY` secret, @names work: section 8.4.)
- More than 10 lines, or under 3 s of the event left (a slow YouTube): the ones done, then "-# I added the first 6.
  Add the rest in another form."
- Limits: "This server follows 25 channels, the most it can. Remove one first." The bot's 100 Twitch channels (camel's,
  across all its servers): "This bot follows 100 Twitch channels, the most camel allows. Remove one first." The
  owner's 300: "Your bots follow 300 Twitch channels together, the most camel allows." camel's 20 feeds a bot (a
  YouTube channel is one, two with Shorts on; 8.4): "This bot follows 20 YouTube feeds, the most camel allows. Remove
  a YouTube channel first." The owner's 100: "Your bots follow 100 feeds together, the most camel allows."
- Twitch or YouTube busy or down: "Twitch didn't answer just now. Try again in a minute." (or "YouTube didn't …")
- `ctx.twitch` says Twitch isn't available: "Twitch alerts aren't available right now. YouTube channels work."

**Remove a channel…**: "Stopped following **Sam**." A live alert of it is left as it is. Its Twitch follow (or its
YouTube feed) goes too, unless another server follows it; a feed camel refuses to unwatch is tried again by the daily
sweep (8.6). A member's channel removed by staff stays blocked for that member and channel (5.6): "Removed **sam**.
That member can't link it again unless you add it back."

**Where alerts go** / **Who gets pinged**: "Alerts go to #streams now." / "Alerts ping @Stream pings now." (+ the
mentionable check: "⚠️ @Fans can't be pinged by bots. In Server Settings → Roles → Fans, turn on **Allow anyone to
@mention this role**.") / "Alerts ping nobody now."

**Who gets pinged**: a role staff pick is pinged, whoever made it, and no alert carries Notify me on it: only a role
the bot made may be handed out, so the card says to press Make a ping role for one members can join.

**Make a ping role**: `createRole({ name: "Stream pings", mentionable: !PING_EVERYONE })`, keeps its id (`ctx.kv`'s
`streams:join:<guild>`), then sets it. It is the one role 🔔 Notify me gives. "Made @Stream pings. Members get it with
🔔 Notify me on each alert. Tip: add it to your server's Onboarding questions too."

**Test alert**: posts in the alerts channel a live alert for the first Twitch channel (else "Your channel"), title
"This is a test alert", game "Just Chatting", no preview picture, with `-# 🧪 A test from /stream setup. Nobody was
pinged.` in place of the Live message. Then privately:

- "✅ I posted a test in #streams." or "❌ I couldn't post in #streams. {Discord's reason, in core.post's words}"
- "✅ @Stream pings can be pinged." or the mentionable warning above, or "-# No ping role, so nobody is pinged. Press
  **Make a ping role** to add one."
- Always, quietly: "-# If other camel bots are in this server, my role pings don't notify anyone yet. The alerts
  still post." (section 11)
- With members' channels on and a different members' channel: the same post check there.

**Members link their own: Off / On**: flips `memberAdds`. On: "Members can now link their own Twitch channel from the
panel. Press **Post the panel** in the channel where it should be. Their alerts go to #self-promo."

**Post the panel**: posts the panel (5.6) in the setup card's channel. "Posted. Pin it so people find it."

### 5.6 Members' own channels (with Members link their own)

**The panel** (public, posted by staff):

```
container  accent 0x9146FF
  text  "## 🎥 Share your streams"
        "Stream on Twitch? Link your channel, and I'll post in #self-promo when you go live."
  row   "Link my channel" (primary, `streams:link`)
```

The panel's button is the only way in (no command, so a creator's server never sees one). It shows a private card:

- Members' channels off: "Members can't link their own channels here. Ask the staff."
- Without the Who may link their own role: "Only members with @Streamer can link a channel here."
- Staff removed this member's channel (a `blocked` row with their id): "Staff removed your channel from this server's
  alerts. Ask them if you'd like it back."
- A code waiting: the proof card again.
- None yet: "Link your Twitch channel, and I'll post in #self-promo when you go live." · "Link my channel" (opens form
  `streams-link`)
- Linked: "**twitch.tv/sam** is linked to you here. I post in #self-promo when you go live." · "Change it" (opens the
  form) · "Remove it" (danger) → "Removed. I won't post your streams any more." When its last stream was held back,
  the card adds why: "-# Your last stream wasn't posted. Its title or name looked against the rules here." (or "…
  It didn't seem to be about {topic}." or "… Twitch marks it for mature audiences, and this server doesn't post those.")

**Form `streams-link`** ("Your Twitch channel"): one field `link` (short, required), label "Your Twitch channel",
placeholder "twitch.tv/yourname". The submit reads nothing from Twitch (Check says why):

- Not a Twitch name (4-25 letters, digits or _): "That doesn't look like a Twitch channel. Type it like
  twitch.tv/yourname."
- Linked to someone else here: "That channel is already linked to another member here. If it's yours, ask the staff."
- A server channel already: "That channel is already on the server's list."
- Removed by staff (blocked): "Staff removed that channel from this server's alerts. Ask them if you'd like it back."
- Members' channels full (25): "The server's list of members' channels is full. Ask the staff."
- Otherwise the proof card:

```
"One more step, to show the channel is yours."
"Add **cb-7F3KQ** anywhere in your Twitch bio, then press **Check**. You can edit your bio at
 <https://www.twitch.tv/settings/profile>. Take the code out afterwards."
row  "Check" (primary, `streams:proof`) · "Cancel" (`streams:proof:no`)
```

- **Check** reads `ctx.twitch.channel(login)`:
  - No such channel: "Twitch has no channel called **samm**. Press Link my channel to try another name."
  - The code is in its `description` (case ignored): follows it, saves it as theirs (replacing their old one), and
    "Done. I'll post in #self-promo when **sam** goes live. You can take the code out of your bio now."
  - Not there: "I don't see **cb-7F3KQ** in your bio yet. Twitch can take up to 10 minutes to show me a change, so try
    again in a few minutes." camel keeps a channel's bio for 10 minutes once anything reads it, which is why the form
    submit reads nothing: a member who adds the code before the first Check is seen at once.
  - When a Twitch channel limit is reached in one of the owner's servers, "This bot can't follow more Twitch channels right now. Ask the server's staff to remove one."
    In someone else's server, "The bot can't follow more channels right now. Ask its owner."
  - Older than 30 minutes: "That code ran out. Press Link my channel to start again."
  - A 60-second cooldown per member: "Give it a minute, then try again."
- **Cancel**: "Okay. Nothing changed."

Codes are `cb-` and 5 characters from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, one at a time per member, kept in `ctx.kv`
for 30 minutes. At most 20 started a server an hour (a kv counter): past it, "Lots of people are linking channels
right now. Try again in a few minutes." That cap also keeps Check's Twitch reads far under the bot's 60 a minute.

Members' channels are Twitch only in v1. Members' alerts ping nobody (a ping role for them is later).

### 5.7 Who may press what

| Thing | Who | How it's checked |
|---|---|---|
| `/stream setup` | Manage Server | `requires: ["manageServer"]` (hidden from members) |
| The setup card's buttons, selects and form | whoever ran it | private reply: only they can press; no second check |
| `/stream list`, Notify me, the panel's button, the link form, Check | anyone | own data only; Notify me gives only the role Make a ping role made here, never one with permissions or a managed one; the link card checks `memberAdds`, the role and blocks |
| Removing a member's channel | that member (Remove it), or staff (setup card) | Remove it acts on `member_id = event.user.id` only |

The module sets `staff: false` (no staff-role checks) and no `timezone`.

## 6. Settings

The Stream alerts page in /settings (`settings.ts`, in this order). `hidden()` leaves out the four member settings
after the toggle while Members link their own is off.

| Key | Kind | Label | Default | Help / why |
|---|---|---|---|---|
| `channel` | channel (text, announcement) | Alerts channel | empty: "The server's system channel" | "Where alerts go. Add channels can pick another for some." The first add sets it. |
| `pingRole` | role | Ping role | empty: "Nobody" | "Pinged by each alert. Members add or drop it with 🔔 Notify me. It must allow anyone to @mention it." |
| `liveMessage` | text, 300 | Live message | `{ping} **{name}** is live on {platform}!` | "The line above each live alert. {ping} is the ping role. {name} is the channel. You can also use {title} and {game}." |
| `videoMessage` | text, 300 | New video message | `{ping} **{name}** posted a new video!` | "The line above each new video. The video's link goes under it." |
| `ended` | choice | When a stream ends | `edit` | edit "Show it ended, with the replay" · delete "Delete the alert" · keep "Leave it as it was" |
| `quietFor` | duration, 0-24h | Ping again only after | `2h` | "A channel that goes live or posts again sooner gets its alert without the ping." |
| `shorts` | toggle | YouTube Shorts | off | "Post Shorts too, not only videos." Off: the top YouTube complaint. |
| `memberAdds` | toggle | Members link their own | off | "Members link their own Twitch channel from the panel. A code in their Twitch bio proves it's theirs." Off: a creator's server doesn't want it. |
| `memberRole` | role | Who may link their own | empty: "Everyone" | "Only members with this role, like a Streamer role." |
| `memberChannel` | channel (text, announcement) | Members' alerts channel | empty: "The alerts channel" | Self-promo usually lives apart from the creator's announcements. |
| `memberTopic` | text, 200 | Only members' streams about | empty | "In plain words, like "Minecraft on our server". Leave it empty to post every stream. The AI checks each title and game." |
| `memberMature` | toggle | Members' 18+ streams | off | "Post members' streams that Twitch marks for mature audiences." |

**In code** (`config.ts`, what camel-builder changes):

| Constant | Default | What it is |
|---|---|---|
| `TWITCH` | `true` | Twitch alerts. False: YouTube only (no `twitch` in the manifest, no handler, and Twitch links get the "aren't available" line). |
| `FEATURED` | `[]` | Channels the bot follows in every server it knows: `{ platform: "twitch" \| "youtube", id, message? }`. Twitch ones go in the manifest's `twitch.channels`. |
| `NOTIFY_ME` | `true` | 🔔 Notify me and Make a ping role, which need `roles` (Manage Roles; `listRoles` for the mentionable checks too). False: no `roles`, no Notify me, no checks, and staff hand out the role their own way. |
| `PING_EVERYONE` | `false` | Adds `mentionEveryone` (Mention Everyone). `{ping}` is @everyone when no ping role is set (3 a channel an hour), and the bot can ping roles members can't, so Make a ping role makes one only the bot pings and the mentionable check is skipped. |
| `LIMITS` | `{ server: 25, members: 25, perForm: 10 }` | Server channels and members' channels a server; links a form. YouTube channels a bot are camel's 20 feeds (8.4). |
| `YT_FRESH` | 48 h | Older videos are never posted (old ones made public). |
| `YT_MAX_POSTS` | 3 | Posts from one channel in 10 minutes; the rest in one line. |
| `REUSE_MS` | 10 min | A restart this soon reuses the alert. |
| `REFRESH_AFTER` | 5 min | When a live alert is refreshed, once. |
| `TWITCH_TYPES` | `["live"]` | Add `"rerun"`, `"premiere"` to post those. |
| `TITLE_CHECK` | `true` | The AI check on members' streams. |
| `COLORS` | Twitch 0x9146FF, YouTube 0xFF0033, ended 0x4F545C | |

## 7. Data

One table, made by `migrations` (append-only).

**`streams_channels`**, primary key `(guild_id, platform, key)`; indexes `(platform, key)` for fan-out and
`(guild_id, member_id)`:

| Column | What |
|---|---|
| guild_id, platform (`twitch` \| `youtube`), key | Twitch login (lowercase) or YouTube channel id (`UC…`) |
| ext_id | Twitch's channel id (matches a renamed channel's events) |
| name, url, avatar | As shown; refreshed from events and feeds |
| source | `staff`, `member` or `config` (FEATURED) |
| member_id | The member a members' channel is linked to, or null |
| post_channel, ping_role, message | This channel's own destination, ping role and message, or null |
| state | `on`, `gone` (Twitch can't find it), `blocked` (a member's channel staff removed) |
| added_by, added_at | |
| live, stream_id, started_at, ended_at, title, game, checked_at | The current or last stream (Twitch) |
| alert_id, alert_channel | The current or last live alert |
| last_ping_at | For Ping again only after (live and video) |
| burst_at, burst_n, burst_message | YouTube: this channel's posts here in the last 10 minutes, and its "…and n more" line |
| skipped | Why a members' last stream was held back (`unsafe`, `topic`, `mature`, `role`), or null |

**`ctx.kv`** (no expiry of its own, so values carry their time and the daily sweep deletes stale ones):

- `streams:yt:<UC id>`: the channel's feed state for the whole bot: `{ feed, shorts, fails, since }` (`feed`:
  `uploads` or `all`; `shorts`: its Shorts feed is watched; `fails`: daily reads in a row that threw). camel keeps what
  it has sent, so the module keeps no seen list. A channel's entry goes only once camel watches none of its URLs, so
  an unwatch that failed is tried again rather than forgotten.
- `streams:join:<guild>`: the id of the role Make a ping role made: the only role 🔔 Notify me gives out.
- `streams:proof:<guild>:<user>` `{ login, code, at }` (30 minutes) and `streams:proofs:<guild>` `{ hour, count }`.
- `streams:own:<guild>` notes a server as the owner's.
- `streams:seeded:<guild>` lists the FEATURED channels already added to the server.
- `streams:left-checks` maps each server ID to its last daily check. `streams:unreachable-since` maps each server not
  noted as the owner's where Discord says the app is missing to the first such check since the last successful read.
  The daily sweep forgets servers with no channel rows in both maps.

**What is kept**: public channel data (names, the latest stream's title and game, which each new stream overwrites)
and message ids. No member messages, ever. A removed server channel's row is deleted. A member's row is deleted when
they remove it or when a go-live finds them gone from the server. A row staff removed is kept as `blocked` (its key
and member, nothing else) for 90 days, then deleted by the sweep, unless staff add the channel back.

## 8. Using the platform well

### 8.1 No message handler

The module reads no messages, so it costs nothing per message. Its events are two commands, clicks, two forms,
`twitch` and `feed` events, core timers and the hourly sweep.

### 8.2 The `twitch` event and the fan-out

The manifest: `twitch: { channels: <FEATURED's Twitch logins>, events: ["online", "offline"] }` (Twitch sends only
`online` unless asked), with `TWITCH`. Core joins it with other modules' and routes the event (commit af0ce75f). It
arrives once per bot, with no server, so the handler:

1. Finds the rows: `platform = 'twitch' and (key = ? or ext_id = ?) and state = 'on'`, every server, one indexed
   query. A `FEATURED` login with no rows makes them for the bot's only server (`getServer()` with no server, in a
   try: it throws for a bot in several). Still none: `unfollow` unless it's in `FEATURED`, and stop.
2. **online**: `stream.type` not in `TWITCH_TYPES`: stop. A title or game missing, or any members' row (for `mature`
   and tags): `ctx.twitch.stream(login)` once for all servers. A renamed login (matched by `ext_id`) updates the rows.
3. Runs servers one by one, 10 at most and only while `core.timeLeft()` is above 3,000 ms. The rest each get a `fan`
   timer due now (that server, key the login), so a streamer in 80 servers never holds the bot up for long. Each
   server's part runs in its own `try` and `ctx.sql.transaction` (a savepoint): an error undoes only that server's
   writes, is logged and shown with `core.problem(guild, "live", …)`, and the others go on.
4. **A server's part (online)**:
   - Already live with this `stream_id`: a repeat, stop.
   - A members' row: the member must still be in the server (`core.member`; gone: delete the row, stop) and hold Who
     may link their own; `mature` needs Members' 18+; then the AI check (8.5). Held back: save `skipped`, stop.
   - `ended_at` within `REUSE_MS` and the alert still there: edit it back to live, no ping, stop.
   - The ping: the row's `ping_role`, else the server's (members' rows: none), when `at - last_ping_at >= quietFor`.
     When it pings, one `listRoles` checks the role is mentionable (or `PING_EVERYONE`); if not, the alert still posts
     and /settings shows the warning (`"ping-role"`).
   - `core.post` to `post_channel`, else the Members' alerts channel (members' rows), else the Alerts channel, else
     the system channel. `ok`: save the alert, the stream and `last_ping_at`; a `refresh` timer; emit
     `streams:live`. `busy`: a `fan` timer in 30 s. Refused: core.post shows it.
5. **offline**: each live row, by the same fan-out: `ended_at`, the When a stream ends action (one `ctx.twitch.videos`
   read per login, shared), the `refresh` cancelled, emit `streams:ended`. An edit of a deleted alert clears
   `alert_id`.

### 8.3 The refresh, and the safety net

**`refresh`** (per server and login, once, `REFRESH_AFTER` after the post). It reads `ctx.twitch.stream(login)`
(camel caches it 30 s, so servers share one call):

- The same stream: edit in the title, game and new preview URL.
- A different stream id (a go-live camel missed): save it and edit the alert to it, no ping.
- Null: nothing. The offline event ends it.

**The hourly sweep** catches what an event missed. Live rows not checked for an hour get one `ctx.twitch.stream`
read per login (30 logins a sweep at most; the rest next hour). Null: end it as offline would. A different stream id:
as the refresh. So a lost offline event leaves "LIVE" up for an hour at most.

Twitch reads stay small: 1-2 per go-live, 1 per refresh, 1 per end, and Check's proofs (capped in 5.6). That is far
under the bot's 60 a minute.

### 8.4 YouTube: camel's feeds

camel watches feeds for bots (`ctx.feeds`, main fde19642, docs/guides.md "Feeds"). It polls each URL once for every
bot that watches it, every 5 to 15 minutes, and sends each new item as a `feed` event. The module fetches no feed and
keeps no poll timer. Core fans `feed` events out to every module with a `feed` handler (7ccc00d8), so this one keeps
to its own URLs.

**Which feeds.** YouTube's public Atom feeds (`https://www.youtube.com/feeds/videos.xml?…`) need no key, and
`ctx.feeds` takes any public https feed URL, so the module watches:

- **Uploads only**, `playlist_id=UULF<id without UC>`: long videos, no Shorts, no lives or their replays (checked
  2026-10-29 against NASA's channel: 15 uploads, where its channel feed had 12 lives, 2 uploads and a Short).
- **Shorts**, `playlist_id=UUSH<id>`, only while a server following the channel has Shorts on.
- **The channel feed**, `channel_id=UC<id>`, only as the fallback (below).

The handler reads the channel and the kind from `event.feed.url` (those three shapes). A URL of another shape, or one
no row follows, is another module's, and is left alone. The daily sweep is the one place a URL of one of those three
shapes is taken for this module's: one nobody follows is unwatched (8.6), and kv feed state is not a watch.

**One watch per channel for the whole bot.** The first server to add a channel calls `ctx.feeds.watch(url)`; the last
to remove it calls `unwatch`. The Shorts feed is watched while any server following the channel has Shorts on (kept
right on adds, removals and `settingsChanged`). `FEATURED`'s YouTube channels go in the manifest's `feeds` instead
(their uploads URLs), as its Twitch ones go in `twitch.channels`, and are never unwatched by code.
In one of the owner's servers, Add re-watches a YouTube channel's feed if the bot already watches it. This includes
channels the server already lists. Add also re-watches its existing Shorts feed when the server's row wants Shorts.
Turning Shorts on re-watches the Shorts feeds the bot already watches for this server's channels. camel counts each
re-watched feed as the owner's, outside other people's half. These claims skip a `FEATURED` channel's uploads feed,
which the manifest holds.

**The cap.** camel allows 20 feeds a bot and 100 an owner, shared with any other module's feeds. A channel is one
feed, or two while a server wants its Shorts. So a bot follows 20 YouTube channels at most (10 if every one has Shorts
on). In an owner's server, `watch` throws past either cap and `ctx.feeds.list()` having 20 says which (5.5's two
refusals). Other people's servers together can use at most half of camel's limits. That's 10 feeds and 50 Twitch
channels per bot, and 50 feeds and 150 Twitch channels across an owner's bots.

**Adding a channel.** One `ctx.feeds.read(uploads URL)` (cached 5 minutes; 30 reads an owner a minute, so a form of 10
links fits): it shows the channel exists, and the newest item's `author` is its name (no videos yet: the id, until the
first). A 404 reads the channel feed instead. That works: `feed = "all"`. That fails too: "I can't find that YouTube
channel…". Then `watch`.

**What's new.** camel's first poll of a new watch sends nothing, so adding a channel never posts its old videos. After
that, each new video is one `feed` event (`event.item`: `id` like `yt:video:abc`, `title`, `link`, `published`,
`author`, `image`), oldest first, at most 10 a poll. camel remembers what it sent for 30 days. The event has no
server, so the handler finds the rows following that channel (one indexed query) and fans out as 8.2 does (10 servers
in the event, the rest `fan` timers). For each server:

- `published` within `YT_FRESH` (2 days) and after that server added the channel, so old videos made public stay out;
- a Short (a `/shorts/` link) only with Shorts on;
- at most `YT_MAX_POSTS` (3) from a channel in 10 minutes, then the "…and n more" line (5.2), edited as more come.

A video deleted and uploaded again is a new id, and is posted.

**Failures.** camel retries a failing feed, backing off up to 6 hours, and doesn't tell the bot. So the daily sweep
reads each feed it follows once with `ctx.feeds.read` (cached, and it throws without fetching while a failing feed
waits for its retry), in a `try`; one refused for the owner's 30 a minute waits a day. After two daily reads in a row
that throw, the notice goes to each server following the channel while the day's sweep has room. On /settings and the
setup card it says "YouTube hasn't answered about **Sam Plays** for a day. I'll keep trying." The next read that
works clears the notice from both places, again while the sweep has room: a channel followed by hundreds of
servers can leave some without the notice, or keep it after the feed works again.

**The fallback.** When the uploads feed fails two daily reads in a row, the sweep reads the channel feed once. If that
works, it watches the channel feed instead (`feed = "all"`; camel's first poll is silent) and skips `/shorts/` links
unless Shorts are on. That covers a channel with only Shorts, or YouTube dropping those undocumented playlist ids.
The channel feed can't tell a scheduled live stream from an upload, which the README says. Once a day the sweep reads
the uploads feed again, and switches back (silently) when it works.

**Push.** WebSub would bring videos within a minute, but its subscription check is a GET that camel's inbound
webhooks can't answer (section 11). It would belong in `ctx.feeds`, not in this module.

**With the owner's `YOUTUBE_KEY` secret** (optional, a free YouTube Data API key; camel-builder asks with
`request_bot_secret` only when someone wants @names): Add channels accepts `@name` and `youtube.com/@name`, resolved
with `channels.list?part=snippet&forHandle=@name&key=` (1 unit of the key's 10,000 a day). Without it, @names need
the channel's ID (5.5): the channel page that holds the ID is 1.3 to 1.9 MB, and `ctx.fetch` refuses text over 1 MiB.

### 8.5 `ctx.decide` on members' streams

One call per members' go-live (not for server channels, which staff chose), with `TITLE_CHECK`. State
`{ name, title, game, tags }`:

```ts
questions: {
  unsafe: { type: "noul", instructions: "This live stream's title or channel name is sexual, hateful, harassing, or promotes self-harm or violence." },
  fits:   { type: "noul", instructions: `This stream is about what the server wants: ${memberTopic}.` },  // only with a topic
}
```

- `unsafe > 0.8`: not posted (`skipped = "unsafe"`, logged with its score). The name is checked too, since a hostile
  name would show even without the title.
- `fits < 0.4`: not posted (`skipped = "topic"`). Lenient, since a missed stream annoys more than an off-topic one.
- About 0.3 s and about $0.00001 (two questions, about 250 tokens at $0.042 a million).
- **Budget used up, or the call fails**: posted without the title, and the topic check passes. Alerts never stop for
  the AI.

### 8.6 Layouts, forms, timers, queue, post

- **Layouts** for live alerts, the setup card, the panel and the list (under 25 components each). YouTube posts are
  plain messages so Discord's player shows.
- **Forms**: `streams-add` and `streams-link`, 2 of the bot's 25.
- **Commands**: `setup` and `list`, about 120 characters of the bot's 8,000.
- **Timers**: `fan` (per server: fan-out and busy retries), `refresh` (per server and login, once). Each handler sets
  its next run first, then does its risky part in a `try`, since a throw undoes everything the handler wrote (seams
  5).
- **Queue**: only for Notify me's "slow down" (`moderation` lane).
- **`core.post`** for every alert (purposes `live`, `member-live`, `video`); edits are `ctx.discord.edit`, deletes
  `ctx.discord.delete`.
- **Sweep** (hourly): the live safety net (8.3). **Daily**, first: up to 10 `ctx.discord.getServer` reads of servers
  with active channels (10, "The bot removed from a server"), within 300 calls and the event's first 10 seconds;
  then the live safety net, leaving 450 calls and 8 seconds for the rest. Then one `ctx.feeds.read` per followed YouTube feed (failures and the fallback, 8.4), `ctx.feeds.list()` against
  the rows, watching what rows lack and unwatching every URL of ours no row wants any more (never `FEATURED`'s): a
  removal or feed switch whose unwatch failed, or an add that rolled back after its watch, would otherwise hold one
  of camel's 20 feeds a bot for ever; and one `ctx.twitch.following()`: rows whose login is `not_found` become
  `gone`, rows it lacks are followed again (follows are idempotent), logins it follows with no rows are unfollowed
  (never `FEATURED`'s). It also deletes `blocked` rows over 90 days old, kv proofs over a day old, and kv feed
  states no row follows.

### 8.7 Cost per day

| | 100 members | 5,000 members | 50,000 members |
|---|---|---|---|
| Alerts | 1-2 | 15-30 | 40-60 |
| Edits (refreshes, ends) | 3-4 | ~60 | ~150 |
| Twitch reads | ~5 | ~100 | ~250 |
| YouTube reads by the bot | 1 a channel (the daily check) | ~3 (3 channels) | ~10 (10 channels) |
| Server checks (Discord reads) | 10 at most | 10 at most | 10 at most |
| `feed` events | 0-2 | ~5 | ~15 |
| `ctx.decide` | 0 | ~15 ($0.0002) | ~40 ($0.0004) |
| `ctx.ai`, agents | none | none | none |

The cheap path for every event: a `twitch` event is one indexed query, then per server one settings read, one post and
one update. A `feed` event is one indexed query for its servers, then per server one settings read and one post.
Nothing runs per message. With the AI budget used up, members' alerts post without their titles; nothing else uses AI.

## 9. Changes people will ask for

1. **"Post when I go live on twitch.tv/sam_plays."** `FEATURED = [{ platform: "twitch", id: "sam_plays" }]`
   (config.ts), which also goes in the manifest's `twitch.channels`. Tell them to run `/stream setup` once.
2. **"Ping @everyone."** `PING_EVERYONE = true` (adds `mentionEveryone`); the Live message keeps `{ping}`.
3. **"Delete it when the stream ends."** /settings, When a stream ends.
4. **"Each streamer their own ping role."** Add channels with Ping for these picked. A different message for each:
   `FEATURED`'s `message`, or the row's `message` (`store.ts`).
5. **"Also YouTube uploads / Shorts."** Add channels with the channel link; Shorts in /settings.
6. **"Let members add their own channels."** /stream setup, Members link their own, then Post the panel.
7. **"Only post members' Minecraft streams."** /settings, Only members' streams about. For server channels, the same
   `fits` question added before the post in `live.ts`.
8. **"Hype it up as our AI character."** Compose `character` with its `STREAM_LINES` on (Changes to seams.md).
9. **"Coins (or XP) for the streamer when they go live."** The bot's own `custom` module listens to `streams:live`
   and emits `economy:reward` for `member` (members' channels).
10. **"Give our streamers a role while they're live."** Later's Live now role. Until then, `custom` gives and takes a
    role on `streams:live` and `streams:ended` for `member`.
11. **"Check YouTube faster."** camel checks every 5 to 15 minutes, and YouTube's own 15-minute cache means sooner
    gains little. Say so; there's nothing to change in the module.
12. **"Kick alerts", "YouTube live alerts", "weekly top clips."** Section 14's later parts.

## 10. Edge cases and abuse

- **Missing permissions.** No Send Messages or not added to the channel: `core.post` counts it, stops after 3, and
  /settings shows it with Recheck. Test alert checks the channel picked. Without Embed Links there, YouTube's player
  doesn't show (the link still does); the README says so.
- **Role order.** Notify me needs the bot's role above the ping role: a refusal answers the member (5.3) and goes on
  /settings.
- **A ping role staff picked, or a dangerous one.** 🔔 Notify me gives only the role Make a ping role made (5.3): a
  role staff picked in Who gets pinged or Ping for these is pinged and carries no button, so a subscriber, member or
  moderator role is never handed out by a member's press. If the role the bot made is later given permissions, or is a
  bot's or an integration's, Notify me refuses it and the setup card says why. The setup card offers Make a ping role
  whenever the ping role isn't the bot's own.
- **The bot removed from a server.** After a refused alert, the bot clears a server's channels only if camel no
  longer lists it. Before the rest of its daily work, the bot also checks up to 10 servers with active channels, even if
  they never post, those due to be cleared first. It clears a server at once if camel no longer lists it. If Discord
  says the app is missing, the setup stays for servers noted as the owner's (any streams command or button there
  notes it). For other servers the bot waits until Discord says the app is still missing at least 14 days later. A
  successful read clears that date. A slow or down Discord never clears a server's channels, and a busy one stops
  the day's checks. A cleared server's FEATURED channels come back with its next command or button. After removal,
  the bot lets go of the feeds and follows only that server used (8.4, 8.6). With few calls left, this or a later
  daily sweep releases the rest.
- **A ping role that can't be pinged.** Not mentionable: the setup card, Test alert, the role select and each alert
  that pings say how to fix it. Under a persona (a server with two or more camel bots), role pings fail whatever the
  role. The module can't see that, so Test alert says it in general terms (section 11).
- **A ping role gets spammed.** A role anyone may mention can be pinged by any member, not only by the bot. The README
  says how to stop floods: Discord's AutoMod rule **Block Mention Spam**, or the moderation module. A server that
  wants a role only the bot pings sets `PING_EVERYONE`, and Make a ping role then makes it not mentionable. The bot's
  own pings are few: once per channel per Ping again only after, none on Back live, edits or members' streams. Notify
  me has a 3-second cooldown, and past Discord's role rate the queue does it.
- **Deleted channel, role or alert.** core.post's problem for channels; the role checks for roles. A deleted alert:
  the refresh and the end skip it.
- **Mentions in titles.** Titles, games and channel names are escaped, and `@everyone`, `@here`, `<@…>`, `<@&…>` and
  `<#…>` get a zero-width space after the `@` or `<`, so a title can never ping through `mentionRoles`.
- **Flapping, repeats and lost events.** Back live, Ping again only after and the stream-id check (8.2); the refresh
  and the hourly sweep (8.3). A renamed channel still matches by `ext_id`; one camel can't hear any more is `gone` on
  the setup card.
- **Many servers.** Fan-out past 10 servers or 3 seconds left goes to core timers. The bot's 100 Twitch channels are
  shared by all its servers, and members' channels are capped at 25 a server so one community can't take them all.
- **Someone else's channel.** Members can't link a channel without the bio code. Staff can add any channel (they
  vouch for it).
- **A member adds an 18+ or hostile channel.** It must be their own. Twitch's mature flag keeps 18+ streams out unless
  staff allow them. The AI check holds back a stream whose title or channel name breaks the rules, and the member's
  card says why. Staff remove the channel from the setup card, and it stays blocked for that member and that channel.
  Preview pictures are Twitch's own; `ctx.decide` reads text, not pictures.
- **A member leaves, or loses Who may link their own.** Leaving: the row is deleted at its next go-live. The role:
  streams stop posting (`skipped = "role"`) until they get it back.
- **Raids.** Nothing here is triggered by joins or messages. Linking is capped: 20 codes a server an hour, one at a
  time per member, a 60-second Check cooldown.
- **YouTube floods.** 30 uploads at once: camel sends the 10 newest, and the module posts 3 and one line. Old videos
  made public: nothing (2 days). Premieres show as new videos when YouTube lists them.
- **Twitch unavailable.** `ctx.twitch` throwing "Twitch isn't set up" (a preview on a server without it): Twitch adds
  answer "Twitch alerts aren't available right now. YouTube channels work."
- **Rate limits.** `core.post`'s busy is a `fan` timer in 30 s. A Twitch read or fetch refused for the rate is
  retried by the next timer, uncounted.
- **Wrong calls by the bot.** A members' stream wrongly held back is logged with its score and shown on the member's
  card; staff clear or reword the topic, or camel-builder sets `TITLE_CHECK = false`. A wrong "new video" (fallback
  feed) is deleted by staff like any message.

## 11. Platform gaps

| Gap | Workaround in this design | What would close it |
|---|---|---|
| Persona role pings need an explicit per-message list | Add `pingRoles: [roleId]` to the alert along with its role mention | Supported without a capability for mentionable roles; `ctx.discord.getRole(guild, role)` reads mentionability without `roles` or `moderation`. `mentionRoles` alone still does not enable persona pings. |
| `ctx.feeds` polls every 5 to 15 minutes. YouTube's push (WebSub) would be within a minute, but its subscription check is a GET, and inbound webhooks take POST only and answer 202 before the handler | Videos usually within 15 minutes | WebSub in `ctx.feeds`: camel subscribes once per URL and answers the challenge |
| `ctx.feeds` allows 20 feeds a bot and 100 an owner | YouTube channels capped at 20 a bot (a Shorts feed counts as one), said in the refusal | A higher cap for alert bots |
| `ctx.feeds` tells a bot nothing when a feed fails (it backs off up to 6 hours) | The daily `ctx.feeds.read`, which throws for a failing feed; the problem after two days (8.4) | A failure count and last status in `ctx.feeds.list()` |
| A bot can't list its servers, and the `twitch` event has none | `FEATURED` reaches the bot's only server (`getServer()`), and servers where staff opened `/stream setup` or pressed a button | A read of the bot's servers |
| `ctx.twitch` keeps a channel's bio 10 minutes per node, for every bot | The link form reads nothing, so the first Check is fresh; the copy says up to 10 minutes | `ctx.twitch.channel(login, { fresh: true })`, a few a minute |
| A guild-less event's or timer's failure is counted under no server and shown on no /settings page | Each server's part in its own `try` and savepoint, shown with `core.problem` there; YouTube failures shown per server | core showing guild-less failures on the module's page in every server |
| A YouTube @name's channel page is over `ctx.fetch`'s 1 MiB of text | The channel ID or a `/channel/` link; or the owner's `YOUTUBE_KEY` | None needed with the key |
| The uploads-only and Shorts feeds are playlist ids YouTube never documented | The fallback to the channel feed; the README says scheduled lives may then post as videos | None |
| YouTube 404s every feed for hours now and then, and refuses some datacenter addresses | camel's backoff; failures shown only after two daily reads | None |
| No publishing (crosspost) in announcement channels | Staff press Publish; the Alerts channel help says so | A `crosspost` call |
| No Twitch team read | Staff paste up to 10 channels a form | `ctx.twitch.team` |
| The test harness has `rig.twitch(action, login, stream?)`, `rig.feed(url, item)` and `rig.webhook(name, body)`, but no `ctx.twitch` or `ctx.feeds` fake, a `fetch` that is always 404, no secrets, and a made-up stream id per call | The implementer adds `rig.twitchApi` (channels, streams, videos, follows, following), `rig.feedsApi` (watch, unwatch, list, and read answers or throws), `rig.fetches` (URL → status and body, for `YOUTUBE_KEY`), `rig.secrets`, `id` and `startedAt` on `rig.twitch`'s stream, and `published` on `rig.feed`'s item | The harness change |
| Not yet seen live: a role mention in a layout's text pinging, and the preview picture at go-live | The ping is the layout's first text; scenarios 35 and 36 check both live once. If the go-live preview is Twitch's grey placeholder, the go-live post leaves the gallery out and the refresh adds it | None |

## 12. Out of scope

- **TikTok.** TikTok has no official way to tell whether someone is live, and its video API needs each creator to
  sign in to the bot's TikTok app, which camel bots can't host. What exists is scraping its pages, against its terms
  and broken often. camel-builder says so in two lines.
- **Rewards for watching.** camel can't see who watches. Points for pressing "I'm watching" would be fake and farmed.
  `streams:live` lets the bot's own code reward the streamer.
- **Stream schedules.** Events owns them (a repeating post or a planned event).
- **Twitch chat, subscriber roles, follower counts.** Discord's own Twitch integration syncs subscriber roles; camel
  doesn't read chat.
- **Other feeds** (RSS, Reddit, X, game news): a feed template's.
- **A web dashboard.** Everything is the setup card and /settings.

## 13. Acceptance scenarios

Rig additions from section 11 are assumed: `rig.twitch("online" | "offline", login, { id, startedAt, title, game,
type })`; `rig.twitchApi` answers reads and records follows; `rig.feedsApi` answers `ctx.feeds` reads and records
watches; `rig.feed(url, item)` sends a `feed` event; `rig.fetches.set(urlPart, { status, body })` answers `ctx.fetch`.
"Ada" owns the server; Bo and Cy are members. Feed items are taken from real YouTube feeds.

**Adding and setup**

1. Given no channels and no Alerts channel, when Ada submits Add channels with `twitch.tv/sam` in #streams, then a
   follow of `sam`, a `staff` row, the Alerts channel is #streams, and the reply has "Following **Sam** on Twitch" and
   "Alerts go to this channel".
2. Given "sam", "twitch.tv/jo", "samm" and "youtube.com/channel/UC123" on four lines, then `sam` and `jo` are
   followed, the reply has "Following **Sam** and **Jo** on Twitch", "Twitch has no channel called **samm**" and
   "Following **Sam Plays** on YouTube", and there are three rows. Given 12 lines, 10 are added and the reply says so.
3. Given `sam` is followed, when Ada adds "SAM" with Ping for these @Sam fans, then no second follow, the row's
   `ping_role` is @Sam fans, and "already on the list".
4. Given 25 server channels, or `follow` throwing camel's 100-channel error, then "This server follows 25 channels" or
   "This bot follows 100 Twitch channels", and no row.
5. Given `rig.feedsApi` reading UC123's uploads feed with items by "Sam Plays", when added, then a `youtube`/`UC123`
   row named Sam Plays, one `ctx.feeds.watch` of `https://www.youtube.com/feeds/videos.xml?playlist_id=UULF123`, no
   fetch, and nothing posted. Given the bot already at 20 feeds, "This bot follows 20 YouTube feeds…" and no row.
6. Given no `YOUTUBE_KEY`, when Ada adds `@samplays`, then "Copy channel ID" and no fetch.
7. Given `ctx.twitch` throws "Twitch isn't set up on this camel-bots server", when Ada adds `twitch.tv/sam`, then
   "Twitch alerts aren't available right now." and no row. Given `TWITCH = false`, the assembled manifest has no
   `twitch` and no `twitch` handler.
8. When Ada presses Make a ping role, then a role "Stream pings" with `mentionable: true` is created and set; with
   `PING_EVERYONE`, `mentionable: false` and the manifest has `mentionEveryone`.
9. Given a ping role that isn't mentionable, when Ada presses Test alert, then a test alert posts in #streams with
   "Nobody was pinged" and no role mention, and the private answer has "Allow anyone to @mention this role". Given
   #streams refuses (`rig.refuse`), the answer starts "❌ I couldn't post in #streams."

**Twitch alerts**

10. Given `sam` followed in servers A and B with ping roles, when `sam` goes online with title "Speedruns" and game
    "Minecraft", then each server gets one layout whose first text mentions its role, with "is live", "Speedruns",
    "Minecraft", a gallery, a Watch link to twitch.tv/sam and Notify me; each row is live with `alert_id`, a `refresh`
    timer is 5 minutes out, and `streams:live` was emitted twice.
11. Given Jo's row has `ping_role` @Jo fans, when `jo` goes online, then the alert mentions @Jo fans, not the server's
    role, and has no Notify me (staff picked that role). After Make a ping role, a row with the role it made carries
    Notify me, and Cy gets it from the alert. A Notify me naming any other role changes nothing and answers "These
    pings aren't set up here any more." One naming a role staff picked answers "Staff picked this role themselves…";
    one naming a role with permissions is refused, and the setup card says why.
12. Given the online event has no title, then `ctx.twitch.stream("sam")` is read once (not per server) and its title
    used. Given type `rerun`, nothing posts. Given the same stream id twice, one alert.
13. Given a live alert, when its `refresh` fires and the title is now "Speedruns 2", then the alert is edited with it
    and a new preview URL, and no further `refresh` is set.
14. Given a live alert, when `sam` goes offline 3 h 12 min after starting with an archive video made at the start,
    then the alert says "was live", "3 h 12 min" and "Watch the replay", and the `refresh` timer is gone. With When a
    stream ends "Delete the alert", the alert is deleted.
15. Given an offline at 20:00, when `sam` is online at 20:06 with a new stream id, then no new message, the alert says
    "Back live", and no ping.
16. Given a ping at 18:00 and an end at 19:00, when `sam` is online at 19:30, then a new alert with no role mention;
    at 18:00 the next day, one with the mention.
17. Given a live row whose offline never came, when the sweep runs over an hour later and the stream read is null,
    then it is ended as offline would.
18. Given `sam` in 40 servers, then at most 10 alerts post in the event and 30 `fan` timers are due now; when they
    run, every server has exactly one alert.
19. Given a title "@everyone free <@&123> stuff", then the posted text has neither `@everyone` nor `<@&123>` as a
    mention.
20. Given an online event for a login no row follows and not in `FEATURED`, then `unfollow` and nothing posts.
21. Given server A's alerts channel refuses, then server B still gets its alert and A's /settings shows the problem.
22. Given `FEATURED` has `sam`, no rows, and a bot in one server with a system channel, when `sam` goes online, then a
    `config` row is made and the alert posts in the system channel with no ping.

**Members' channels**

23. Given members' channels off, when Bo presses the panel's Link my channel, then "Members can't link their own
    channels here."
24. Given them on, when Bo submits `twitch.tv/bo_live`, then a proof card with a `cb-` code and no Twitch read; Check
    with the bio lacking it answers "I don't see" and "up to 10 minutes"; with it, a follow of `bo_live`, a `member`
    row with Bo's id, and "Done."
25. Given Bo linked `bo_live`, when Cy submits it, then "already linked to another member". Given a code 31 minutes
    old, Check answers "That code ran out."
26. Given Bo's linked channel, when `bo_live` goes online, then the alert posts in the Members' alerts channel with no
    role mention and no Notify me.
27. Given a topic and `rig.decide` answering `fits` 0.2, then nothing posts and Bo's card says "didn't seem to be
    about"; at 0.6 it posts. Given `unsafe` 0.95, nothing posts (`skipped = "unsafe"`); given decide throws (budget),
    the alert posts without the title.
28. Given Bo's stream is mature and Members' 18+ is off, then nothing posts. Given Bo left the server, nothing posts
    and Bo's row is deleted.
29. Given staff removed Bo's `bo_live`, when Bo submits it again, then "Staff removed that channel", and the row is
    `blocked`; 91 days later the sweep has deleted it.

**YouTube**

30. Given UC123 followed in servers A and B, when `rig.feed(<UC123's uploads URL>, { id: "yt:video:abc", link:
    "https://www.youtube.com/watch?v=abc", published 5 minutes ago })` arrives, then one message in each server with
    "posted a new video!" and the watch link on the next line, and no fetch.
31. Given 6 such events for UC123 within a minute, then 3 posts and one "…and 3 more" line, edited to its last count.
    Given one published 5 days ago, nothing. Given a `feed` event for a URL no row follows (another module's), nothing.
32. Given Shorts off and an uploads feed that answers 404 when the channel is added while the channel feed works, then
    the channel feed is watched (`feed = all`), and a later `/shorts/` item isn't posted.
33. Given Shorts turned on in server A, then UC123's Shorts feed is watched once; turned off again, it is unwatched.
    Given the last server removes UC123, then both are unwatched; a `FEATURED` channel's never are. Given the unwatch
    throws on the removal, then the URL stays watched and its kv state stays; the next daily sweep unwatches it and
    only then deletes the state.
33b. Given a bot at camel's 20 feeds and 100 Twitch channels, then a YouTube channel's add and a Twitch channel's add
    are refused for the caps; removing a channel (unwatch, unfollow) frees the slot and the same add works.
34. Given the daily `ctx.feeds.read` of UC123's feed throwing on two days running, then both servers' /settings show
    "YouTube hasn't answered"; the next read that works clears them.
34b. Given A follows `sam` and only B follows `bob` and UC123, when B's alert is refused and camel no longer lists B,
    B's rows go, its Twitch follow and YouTube feed are released, and A keeps its channels. Any other answer to the
    server check keeps B's setup.
34c. Before the rest of the daily work, check up to 10 servers, including ones that never post. A server missing
    from camel's list loses its channels at once. If Discord says the app is missing, an owner-noted server keeps
    its setup. Another server loses its channels only if Discord still says the app is missing at least 14 days
    after the first such answer. A successful read clears the date. A timeout, 5xx or rate limit keeps the setup
    and any date already recorded.

**Live checks** (by hand, once, in the test server)

35. A real go-live with a mentionable @Stream pings: the alert pings it (the layout's first text), and the refresh and
    end edits ping nobody.
36. The go-live post's preview: a frame of the stream, or Twitch's grey placeholder (then the go-live post leaves the
    gallery out, section 11).
37. A server with a second camel bot: the alert posts under the persona, and the role ping doesn't notify.

**Builder-eval tasks**

- "Make a bot that posts when I go live on twitch.tv/sam_plays and pings my fans." → `use_template(["streams"])`,
  `FEATURED` and the manifest's `twitch.channels` have sam_plays, and the reply says to run the setup command once and
  press Make a ping role.
- "Alerts for my YouTube channel youtube.com/@samplays." → asks for the channel ID or a `YOUTUBE_KEY`, never scrapes.
- "Alerts for our 8 streamers, each with their own ping role." → the template, and the reply explains Add channels
  with Ping for these, not 8 hard-coded channels.
- "TikTok live alerts." → two lines: camel bots can't do TikTok lives, and Twitch and YouTube work.

## 14. Scope

**v1 must have** (in this order of importance):

1. Twitch live alerts: fan-out, the layout, the ping line, Watch, stream-id dedupe, Back live, Ping again only after,
   the 5-minute refresh, the end edit with the replay (or delete or keep), the hourly safety net.
2. `/stream setup`: Add channels (10 a form, with a channel and ping role each), remove, where, who, Make a ping role,
   Test alert with its checks; `/stream list`.
3. 🔔 Notify me, on the role Make a ping role made (a role staff pick is pinged without the button).
4. YouTube new videos from the uploads feed through `ctx.feeds` (one watch per channel per bot, camel's silent first
   poll): 2-day freshness, the 3-post cap, the fallback, the daily failure check; Shorts toggle; @names with
   `YOUTUBE_KEY`.
5. Members' own Twitch channels, off by default: the panel, the bio code, their channel, the AI check, the topic,
   18+, removal that sticks.

**If the module is over 45 KB, cut in this order**: the members' topic check; `YOUTUBE_KEY` @names; Shorts; members'
channels (and with them `ctx.decide`). What's left (Twitch alerts that end themselves, YouTube uploads, pings with
Notify me, the setup card) is still better than most bots of its kind.

**Later**

- **A Live now role**: given to a linked member while their channel is live, from the `twitch` events (presence is
  off on the shared app, and starting a stream never arrives as a presence event). Needs staff's "Whose channel is
  it?" on Add channels, a hierarchy problem on /settings, and welcome refusing the role in its menus.
- **Weekly top clips**: `ctx.twitch.clips(login, { days: 7, limit: 3 })` per server channel, a weekly card in a clips
  channel at the server's time (`timezone: true`).
- **Live updates** (viewers, a fresh preview every 10 minutes), and peak viewers on the end card.
- **YouTube live alerts**, with the owner's `YOUTUBE_KEY`: the live feed (`playlist_id=UULV<id>`), with new entries
  checked by `videos.list?part=liveStreamingDetails` (1 unit for 50 ids) for live, upcoming and ended. Without a key
  the feeds can't tell live from scheduled, so there is no honest keyless version.
- **Kick**, with the owner's Kick app (`KICK_CLIENT_ID`, `KICK_CLIENT_SECRET`): a client-credentials token in
  `ctx.kv`, and a timer every 2 minutes reading up to 50 channels in one call to Kick's public API, for the same
  cards. Kick's webhooks are RSA-signed and `ctx.crypto` does HMAC only, so a webhook could only nudge a read.
- YouTube push (WebSub), once `ctx.feeds` offers it (section 11).
- A ping role for members' streams; a topic check for server channels; per-channel messages from a form; members'
  YouTube channels proved by their description (with the key).

## Changes to seams.md

Applied to seams.md on 2026-10-29, as below.

**Section 1, the catalog table**, a new row between `erlc` (75) and `helpdesk` (78):

| 76 | `streams` | streams.md | 3 (45 KB) | | No message handler. Hears `twitch` and `feed` events. |

and in the paragraph under it: "Tiers stated in the specs: … streams 3; …".

**Section 3.1, a new block:**

**Streams**

| Event | Data | Emitted by | Listens |
|---|---|---|---|
| `streams:live` | `{ guild, channel, message, platform, streamer: { key, name, url }, member, title, game, list: "server" \| "members" }` (`member`: the linked member for members' channels, else null; `title` null when it was left out) | streams, after each live alert it posts (not a Back live edit, not a test) | character (with `STREAM_LINES`, proposed below), the bot's own `custom` module (a reward through `economy:reward`) |
| `streams:video` | `{ guild, channel, message, streamer: { key, name, url }, title, url, short }` | streams, after each new video post | character (with `STREAM_LINES = "all"`) |
| `streams:ended` | `{ guild, platform, streamer: { key, name, url }, member, ms }` | streams, when a live alert ends | nobody in v1 (`custom`, for a role while live) |

**Section 4, the registry, new rows:**

| streams | `pingRoles(guild)` | the server's ping role and the channels' own ping roles (ids) | welcome (its 🔔 Pings preset may offer them, proposed below) |
| streams | `liveNow(guild)` | `[{ name, platform, url, title, game, startedAt, member }]` | anyone (unused in v1; voice's `server_info` later) |

**Section 6, the commands table, a new row:**

| streams | `stream` | `setup` (Manage Server), `list` (anyone) | `setup` → `stream-setup`, `list` → `stream-list` |

and "Plain names two modules share": `setup` (moderation, verification, welcome, streams) and `list` (giveaways,
streams).

**Section 7, settings two modules both touch, a new row:**

| Ping roles | welcome, streams | Proposed: welcome's 🔔 Pings preset offers streams' ping roles, and makes its own ping roles mentionable now that bots ping roles (`mentionRoles`, decision 16); welcome.md still says bots can't. |
| Feeds | streams, `custom` | camel allows 20 feeds a bot (100 an owner). Streams' YouTube channels use them, so a bot's own feeds share that cap. Each module's `feed` handler keeps to its own URLs. |

**Section 8, default permissions, a new row:**

| streams | `roles` (Notify me, Make a ping role), `mentionRoles`, `twitch`, `feeds` (YouTube, from `FEATURED`; the rest with `ctx.feeds.watch`) | `PING_EVERYONE`: `mentionEveryone`; `NOTIFY_ME = false`: no `roles` |

**Section 9, who owns what, new rows:**

| Stream alerts and the stream ping roles | streams | Others hear `streams:live`, `streams:video` and `streams:ended`. |
| Stream schedules | events (a repeating post or a planned event) | Streams posts no schedule. |

**Section 11, core**: nothing new for compose, which already joins `twitch` and `feeds` (by URL), ORs `mentionRoles`
and `mentionEveryone`, and routes `twitch`, `feed` and `webhook` events (commits af0ce75f and 7ccc00d8). Asked:

- `lib/core/events.ts` gets `streams:live`, `streams:video`, `streams:ended` and the streams `Apis`.
- Optional: a failure in a guild-less event or timer (`isolated()` with no server counts it under `""`) shows on the
  module's /settings page in every server, rather than in the logs only.

**The character spec**, proposed: `STREAM_LINES` (`false`; `"live"` or `"all"`). On `streams:live` (and
`streams:video` with `"all"`), `say()` in the alert's channel: "⟦bot⟧ {name} just went live on {platform}: "{title}"
({game}). Cheer them on in one short line, in your voice." `kind: "stream"`, counted as a reply, never for members'
streams.

## Review

Second author's pass, 2026-10-29.

**What changed, and why**

- **Cut to tier 3.** The Live now role, weekly clips, the 10-minute updates, the members' ping role and the staff
  topic check went to later; a creator's server needs none on day one. The updates became one refresh 5 minutes in
  (the first preview, a late title) and an hourly safety net for a lost offline event. Commands went from four to
  two: members link from the panel only, so a creator's server shows them nothing they can't use.
- **Twitch is on.** The "while Twitch is off" flows are gone. `TWITCH` stays a one-line switch, default on, and one
  plain line answers when `ctx.twitch` is unavailable.
- **Bugs fixed.** The manifest now asks for `offline` (Twitch sends only `online` by default, so no alert would ever
  have ended). Each server's part of a fan-out runs in its own savepoint, since a `try` alone can't undo one server's
  writes. `FEATURED` "in every server" was impossible (a bot can't list its servers): it now reaches the bot's only
  server and servers that ran setup once. The bio proof read the channel at form submit, which made camel cache the
  bio for 10 minutes before the member added the code (`src/app/twitch.ts`): the submit now reads nothing.
- **YouTube polling** (since replaced by `ctx.feeds`, below). The feeds say to cache for 15 minutes (`max-age=900`,
  checked), so there is one read per channel for the whole bot, not per server, every 15 minutes: about 7 fetches a
  minute for 100 channels, with a hard cap of 20. A slow or failing read pauses YouTube for 5 minutes, so a 10-second
  `ctx.fetch` can't stall every event of a bot whose events run one at a time. The copy says "usually within 15
  minutes".
- **Ten streamers.** Add channels takes 10 links and an optional ping role each, so one streamer's fans aren't pinged
  for all ten. Notify me gives only the role Make a ping role made: a per-channel ping role staff pick is pinged
  without it, since it may carry permissions the bot must not hand out.
- **Abuse.** The AI check covers the channel name and holds the whole alert back, and the member's card says why. A
  channel staff remove stays blocked. Members' channels are capped at 25 a server. The spec says plainly that a
  mentionable role can be pinged by anyone, with AutoMod or `PING_EVERYONE`'s bot-only role as the fix. A check at
  each pinging alert replaced the daily role check.
- The compose gap is gone (af0ce75f). The `ctx.decide` cost was corrected to about $0.00001 a call.
- **Size.** The spec is still about 70 KB, because the copy, the YouTube budget, two day-one walkthroughs and the new
  abuse paths are spelled out. What shrank is the module: five features went to later, and there are two commands, two
  forms and three timers. The implementer measures it against its tier and cuts in the order of section 14.

**On camel's feeds** (2026-10-29). YouTube moved from core timers and `ctx.fetch` to main's `ctx.feeds` (fde19642):
camel polls each feed once for every bot and sends new videos as `feed` events, its first poll is silent, and it keeps
what it sent. So the `yt` timers, the fetch cap and pause, the seen list, `YT_EVERY` and `YT_PER_MINUTE` went, with
their fetch sums. The uploads-only (UULF) URL stays, since `ctx.feeds` takes any public https feed. New limits: 20
feeds a bot (100 an owner), so 20 YouTube channels at most, and camel's failures are seen only through a daily read.
The tier is 3 at 45 KB since 2026-10-29.

**For the founder**

1. **Notify me needs Manage Roles** by default. I judged a self-serve ping role part of the core job, with
   `NOTIFY_ME = false` as the opt-out. Is it?
2. **A mentionable role can be pinged by every member.** The default keeps it mentionable, with AutoMod as the
   defence. The alternative asks every server for Mention Everyone, so the role can be bot-only.
3. **Which platform ask first?** Persona role pings (alerts in multi-bot servers ping nobody), a fresh Twitch read
   for proofs, listing a bot's servers, more than 20 feeds a bot, or WebSub in `ctx.feeds` (YouTube within a minute).
