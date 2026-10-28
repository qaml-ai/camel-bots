# Verification

New members prove they're a person before they see the server: one button, a check that fits how risky the account
looks, an optional link to a Roblox or Minecraft account, and staff review for the cases the checks can't settle.
Raid mode makes it stricter when many new accounts arrive at once. By default it asks servers for Manage Roles and
nothing else.

Module id `verification`, command group `verify`, tables `verification_…`, customIds `verification:…`, forms
`verification-…`. Catalog order 20: after moderation (10), before welcome (30). It has no message handler.

## 1. Who it's for

**In production (2026-10-28).** 147 of 1,721 published bots include verification. It is the main job of 62 of them;
63 bots include anti-raid (14 both). 66 of the 147 are used by people other than their owner (1,021 such people in
7 days). It sits beside tickets (60), welcome (52), moderation (51), self roles (31) and staff tools (26), so it is
nearly always one module of an all-in-one bot. Tags: Roblox 35, police roleplay 20, Minecraft 12. 81 run on the
shared camel app and about 66 on their own apps. The biggest server using one has 2,766 members; most have under 100.

What they ask for:

| Ask | Share | What it means here |
|---|---|---|
| A button that gives a role | nearly all | The panel and the Verified role |
| Staff review of joins | 25% | Review cards, a pending list, approve and deny |
| Linking a Roblox or Minecraft account | 16% | Profile words for Roblox, a name lookup for Minecraft, group ranks to roles |
| Agreeing to the rules | 8% | A rules step that the check doubles as |
| Raid mode | 7% | Raid mode with an end time |

Summaries also name: CAPTCHAs, math and quiz checks, account age, alt flags ("flags possible alternate accounts", the
most-used one in its category), logs of who verified, locking channels until people verify, nicknames from the game
name, group ranks to roles, and network-wide blacklists.

**The jobs.** Keep spam and raid accounts out without making real people wait. Give the right roles to the people
who pass. Tell staff who got in and who is waiting. Link game accounts so roles and names match the game.

**Who touches it.**
- *The owner* runs `/verify setup` once (about two minutes) and maybe opens `/settings`.
- *Staff* approve or deny people in the staff channel, look someone up, and switch raid mode.
- *Members* press Verify once, tap one emoji, and are in. Some type one answer or link an account.

## 2. What's out there

**Verification bots.** The usual one gives new members an Unverified role on joining, hides channels from it, and
takes it away when they pass a check: a button, an image CAPTCHA in a DM, a math sum, or a web page with a CAPTCHA.
Settings: the roles, a log channel, a minimum account age, and a kick for people who fail or don't finish in time
(often 3 tries, then a kick). The newer ones have a one-command setup that makes the channels and roles; admins
praise that most. They complain that:
- DM checks fail for members with DMs from servers turned off;
- image puzzles are hard on phones and for people with poor eyesight, and vision models read them anyway;
- web-page checks look like phishing and ask people to sign in with Discord;
- the server becomes visible to everyone the moment the bot is down or misses a join (the Unverified role fails open);
- turning a gate on locks out every member already there;
- channel permissions are the hard part, and a gate whose channels weren't hidden does nothing;
- a verify channel that new people can't see makes the server look empty;
- fast kicks lose real people who read slowly;
- setup asks for Administrator or every permission at once.

**Roblox link bots.** The big ones now send members to their website to sign in with Roblox. Their fallbacks are a
code in the Roblox profile's About text (some require the About to hold nothing else) or joining a Roblox game. The
bot reads Roblox's public web APIs, then gives roles from the member's rank in the server's Roblox group and a
nickname built from their Roblox name and rank, with an update command when ranks change. Police and military
roleplay servers lean on rank-to-role binds. Complaints: numbers in codes get hidden by Roblox's text filter, ranks
don't update by themselves, and paid tiers.

**Alt detectors.** They score a join on account age (most use 7 days), a default avatar and the name, and ping staff
above a line. The strongest send people to a web page that compares IP addresses, cookies and devices. Their own docs
admit false positives: staff decide.

**Anti-raid bots.** They count joins a minute and, past a line, lock channels, kick new accounts or require a check.
Admins like an automatic alarm. They hate false alarms on a busy day (a stream, a big post) and raid modes nobody
turns off.

**What Discord does itself** (complement it, don't redo it):
- *Verification level* (Server Settings > Safety Setup): Low needs a verified email, Medium an account older than 5
  minutes, High 10 minutes in the server, Highest a verified phone. Bots can't set it. Setup suggests Medium.
- *Rules Screening* (Community servers): members accept the rules before they can talk, react or DM members. It keeps
  no record staff can read, and doesn't exist outside Community servers.
- *Onboarding* (Community servers): questions give roles and pick default channels. Discord requires about 7 default
  channels, 5 of them open to @everyone, which clashes with hiding everything: those stay visible.
- *Apply to Join*: an application before joining, approved by admins in Discord. Our review comes after joining and
  works in any server.
- *Raid protection and Security Actions*: alerts, pause invites, pause DMs, and a CAPTCHA for suspicious joiners in
  some servers. Bots can't pause invites (below), so the raid alert says where staff do it.
- *View Server As Role* (Server Settings > Roles): staff see what an Unverified person sees. Setup points to it.
- *Prune* (Server Settings > Members): removes members with no roles who haven't been on Discord for 7 or 30 days.
  It doesn't remove people who are online but never verified.

## 3. Principles

1. **Fail closed.** Passing *gives* a Verified role, which is what opens the server. Removing an Unverified role is
   an option, not the default: it needs join events, which the shared app may not have, and it lets everyone in when
   a join is missed or the bot is down. With a Verified role, a missed event means someone waits, never that a
   raider gets in.
2. **Checks scale with risk, and say honestly what they stop.** Most people press Verify and tap one emoji: two
   taps, a few seconds. That stops scripts that only press the button, which is what generic raid tools do, and costs
   a person one tap. It doesn't stop a script written for this bot (the word is in the message), so a new account, an
   odd name, a miss or raid mode adds one typed answer that `ctx.decide` judges. Only what the checks can't settle
   reaches staff, and only after the person passed the challenge, so staff never spend time on scripts.
3. **Fewest permissions, nothing by surprise.** By default the bot asks for Manage Roles only. Hiding the server is
   two minutes of guided clicks staff do in Discord's own screens; `CHANNELS` in config.ts lets the bot do them
   instead (servers are then asked for Manage Channels). Nothing hides until staff do it or press a button after a
   preview, and every channel change the bot makes is stored and can be undone.
4. **Nobody already here is punished.** Members from before setup, and members coming back, get in with one tap. A
   server moving from another bot keeps its role: members who have it are already verified.
5. **Honest proof.** A Roblox link is proven: the person put words the bot chose in that Roblox profile. A Minecraft
   name is only claimed: anyone can type anyone's name. The cards say which. One game account per member doubles as
   the best alt signal a bot inside Discord has.
6. **Raid mode is one state with an end, shared.** It lives in core (v2), so verification, moderation and welcome see
   the same raid. Verification starts it from a burst of new accounts pressing Verify (always visible) or joins (when
   the bot sees them), says so once, ends by itself after 30 quiet minutes, and by default makes checks stricter
   rather than shutting the door.
7. **Private and quiet.** Every step is a private reply. No DMs (so no Manage Messages), no web pages, no image
   puzzles. The verify channel stays clean, the log uses embeds so it pings nobody, and a raid is a few summary lines,
   not hundreds.

## 4. Out of the box

**Added with no setup**, nothing in the server changes: verification must never hide a server by surprise. `/help`
lists the commands. The Verification page of /settings starts with "Not set up yet. Run /verify setup in the channel
where the Verify button should go." Every setting has a default that works.

**What it asks Discord for** (manifest): `roles` (Manage Roles: giving the Verified role, making it, reading members'
roles) and `members` (joins and leaves, while the app has Discord's Server Members intent; it asks servers for
nothing). That's all by default.

In config.ts, off by default:
- `CHANNELS`: adds `channels` and `manageChannels`, so servers are asked for Manage Channels, Manage Threads and
  Create Threads too. The bot then makes #verify, sets its permissions, opens picked channels to everyone, hides
  picked channels, and undoes it all. The two flags go together: `channels` is what makes a channel, and only
  `manageChannels` may set @everyone's permissions, which #verify needs once @everyone's View Channels is off. On
  Discord's screen they ask for the same permissions either way.
- `KICKS` and `NICKNAMES`: add `moderation` (Kick Members, Ban Members, Timeout Members, Manage Nicknames).

Never `messages`.

### The setup flow (`/verify setup`, Manage Server, private)

One card, a checklist that updates in place. Each step shows ✅ or ⬜.

```
## Set up verification
New members will press Verify before they see the rest of the server. This takes about two minutes.
Run this in the channel where the Verify button should go, like #verify.

⬜ **1. The button.** A Verified role, and the Verify button in this channel.          [Set up here]
   [role picker: Or use a role you already have]
⬜ **2. Hide the rest.** People who haven't verified should see only this channel.     [Show me how]
⬜ **3. Staff.** Where staff let people in and get raid alerts.                        [channel picker]
-# Then press Verify yourself to see what new members see. More in /settings > Verification.
-# The bot sees people join.
```

The last line, without the Server Members intent: "-# The bot can't see people join on this app right now.
Verification works anyway, because people press Verify. Only a few extras need it (in /settings > Verification)."

With `CHANNELS`, step 1 reads "**1. The button.** A Verified role, and a #verify channel with the Verify button." with
**Make #verify** (primary) and **Use this channel**.

**Step 1, "Set up here"** does three things and says each:
- **The role.** The one picked in the role picker, else the Verified role setting, else a role named "Verified" it
  makes with View Channels on (so it opens the server once @everyone's View Channels is off), just above @everyone,
  below the bot's own role. Picking a role the server already uses (a server moving from another bot) means everyone
  who has it counts as verified: "Members who already have @Member count as verified."
- **A test.** It gives that role to the person running setup. A refusal is shown right here with the fix: "I couldn't
  give you @Verified. In Server Settings > Roles, drag the bot's role above @Verified, and check it has Manage Roles."
  So a role-order problem shows up now, not on the first new member.
- **The panel**, posted in this channel (the event's channel), with its id stored.

With `CHANNELS`, **Make #verify** makes the channel at the top of the server, topic "Press Verify to get in.", with
@everyone allowed to view, read history and write in threads (`threads`, Send Messages in Threads, so the **I need
help** ticket works there), but not send, add reactions or make threads (`createThreads`); staff roles allowed to
view; and the Verified role denied view (with "Hide the verify channel after" on). **Use this channel** sets the same
permissions on the channel setup is in, storing what was there before (`verification_locks`, with undo).

Done: "✅ **1. The button.** @Verified, and the Verify button in #verify." with **Post it again** (the panel was
deleted, or its text changed).

**Step 2, "Show me how"** (without `CHANNELS`) opens a private card:

```
### Hide the rest of the server
Do these in Discord, in this order. It takes about a minute.
1. In #verify, open Edit Channel > Permissions > @everyone. Turn on View Channel. Turn off Send Messages. Leave Send
   Messages in Threads on.
2. Open Server Settings > Roles > @everyone. Turn off View Channels.
3. For channels everyone should still see, like #rules, open their permissions too. Turn on View Channel for @everyone.
To check, open Server Settings > Roles, pick @everyone, and use View Server As Role. You should see only #verify and
the channels from step 3. If you skip step 2, people can see everything before they verify.
-# @Verified has View Channels on, so people who pass see the rest. Private channels like #staff stay private.
-# A role that has View Channels opens the server too. Don't give one out on joining or from a role menu.
-# Members already here with no other role will see only #verify until they press Verify once. Tell them first.
[I've done it]   [Copy a heads-up for members]
```

**Copy a heads-up for members** answers privately with text staff can paste: "We've added verification to keep out
spam accounts. If the server looks empty, open #verify and press Verify. If you were here before, it's one tap."

The bot can't change @everyone's role or read any role's permissions (Platform gaps), so it doesn't claim the step is
done until staff press **I've done it**. That press also starts the gate (`started_at`: members who joined before it
skip the check). The daily safety check (below) catches a step 1 that was missed.

**Step 2 with `CHANNELS`** has the bot do steps 1 and 3:

```
### Hide the rest of the server
#verify is ready. One step is left that only you can do.
1. Open Server Settings > Roles > @everyone. Turn off View Channels.
Pick the channels everyone should still see, like #rules, and the bot opens them.
To check, use View Server As Role on @everyone in the same screen.
-# Members already here with no other role will see only #verify until they press Verify once. Tell them first.
[channel picker: Keep these open to everyone]   [Hide picked channels instead]   [I've done it]   [Copy a heads-up]
```

The picker sets @everyone's allow view on each picked channel (stored, with undo). Channels in Onboarding's defaults
need to stay open: "Discord's Onboarding needs a few channels open to everyone. Keep those open."

**Hide picked channels instead** (with `CHANNELS`, for servers that keep @everyone's View Channels on): a channel
picker (up to 25, categories too), then a preview:

```
### Hide these until people verify?
These 12 will be hidden from people who haven't verified: #general, #memes, #clips, … (and the Chat category).
These are private already and stay as they are: #staff, #mod-log.
Channels inside a category that don't follow its permissions need picking too.
[Hide them]   [Cancel]
```

**Hide them** stores each channel's current @everyone and Verified permissions, then sets @everyone's to deny view and
Verified's to allow view, keeping every other allow and deny they had (`setPermissions` replaces a target's
permissions, so it merges what `getChannel` read). A channel whose @everyone already denies view is left alone, so a
staff channel never opens to verified members. It is two changes a channel, through the queue (lane `moderation`, 25 a
minute): "Hiding 12 channels. It takes about a minute." The step then shows **Undo**, which puts back exactly what was
stored.

**Step 3**: a channel picker for the staff channel. Below it, when core has no staff roles: "Staff roles (who may let
people in) are set in /settings > General. Until then, only the server's owner can." With `CHANNELS`, setting staff
roles later also lets them see #verify (core's `settingsChanged`).

**Members already here.** With the Server Members intent and under 1,500 members, step 2's card also offers **Give
@Verified to everyone already here first**, above the steps: "Do this before step 2, so nobody here loses sight of
the server." It pages `listMembers` into the queue at 25 a minute and shows its progress: "Given to 400 of 1,000.
About 24 minutes left." Without the intent, or in bigger servers, they press Verify once and get in with one tap, and
the panel tells them so.

### The safety check

A gate whose #verify new people can't see makes the server look empty, and the bot can't read permissions to notice.
Once a day per server (the `cleanup` timer), after step 2 is done, it compares the member count (`getServer`,
Discord's estimate; joins, with the intent) with presses of Verify. When the server grew by 3 or more in 2 days and
nobody new pressed Verify, it shows a problem on /settings and posts once in the staff channel:

"The server grew by 6 in 2 days, but nobody pressed Verify. People who haven't verified may not be able to see #verify.
Check it with View Server As Role on @everyone."

The next press clears it.

### Without the Server Members intent

The shared camel app hears joins and leaves only while Discord lets it; an own app can switch it on. The module checks
with one `listMembers(guild, { limit: 1 })` when setup or /settings opens (it throws without the intent) and says
which it is. What works:

| | Without it | With it |
|---|---|---|
| The panel, checks, Verified role, review, logs, game links | Works | Works |
| Account age | Works: it comes from the Discord id | Works |
| One tap for members who joined before setup | Works: `fetchMember` gives `joinedAt` and needs no intent | Works |
| The safety check | From the member count | From joins |
| Unverified role given on joining | Nobody gets it. Its help says so and steers to the Verified role | Given on joining |
| Remove people who haven't verified after N hours (`KICKS`) | Only people who pressed Verify and didn't finish | Everyone who joined since it was turned on |
| Raid mode by itself | From accounts pressing Verify | Also from joins a minute |
| Give @Verified to everyone already here | Can't list them: they press Verify once | Through the queue |
| A review card when the person leaves | Stays; Approve then says they left | Changes to "They left the server." |
| "Joined but never verified" count | Unknown | In /settings |

Raids without joins: accounts that join and never press Verify can't see the server, so they don't matter to the
gate. The ones that press are the ones the checks must handle, and those are always counted.

## 5. Members' side and staff's side

All member steps are private replies to the panel's button, edited in place as they go (`ctx.discord.edit` on the
component's message). A check expires after 15 minutes (30 for Roblox words): its row is gone, and a tap on it says
so.

### The panel (in #verify)

A layout: a container (brand color), a section with the server's icon as thumbnail, then a row.

```
## Welcome to {server}
To keep out spam accounts, new members verify before they see the rest of the server. It takes a few seconds.
-# Been here before? Press Verify and you're back in with one tap. Only you will see the next step.
[✅ Verify]
```

The text is the "Panel message" setting (`{server}` is the server's name). With `GAME` set, the second line is "This
server links your Roblox account. It takes about a minute." (or Minecraft), and the button "Verify with Roblox". With
the tickets module in the bot, a second button **I need help** (tickets' own `tickets:open:verify-help`) opens a
"Verification help" ticket in #verify (section 12).

### Pressing Verify: what they get

A second press within 3 seconds gets "One moment. Press again in a few seconds." (`core.cooldown`, one query), so
one account hammering the button can't use up the bot's time. Then, in this order, the first that applies:
1. **Raid mode paused:** "Verification is paused for a little while because lots of new accounts arrived at once.
   Please try again {in 25 minutes}."
2. **Already verified** (has the Verified role, and not the Unverified role): "You're already verified. 👍" With
   `GAME`: "Your Roblox account is **{name}**." and **Update my roles**, **Link a different account**.
3. **Waiting for staff:** "Staff haven't looked at your request yet. You'll see the server as soon as they let you in.
   You don't need to stay here."
4. **Turned away:** "Staff couldn't let you in. They said “{reason}”." (without a reason, the first sentence only)
   "If you think this is a mistake, ask a staff member."
5. **Taking a break** (too many misses): "Take a short break. You can try again {in 8 minutes}."
6. **Coming back** (verified here before, or approved while they were away), or **here before setup** (with that
   setting on): the roles at once, and "Welcome back! You're in." or "You're in. Thanks for being here before
   verification started."
7. Otherwise **the check**, below.

### The check

Which path someone gets is decided in code from what is known for free: their account's age (from the id),
`fetchMember` (roles, `joinedAt`), their record here, raid mode, and the name check.

| Path | When | What they do |
|---|---|---|
| Quick | Everyone else | The challenge setting: tap an emoji (default), or just Verify, or answer the question |
| Question | Account younger than "New accounts" (7 days); a miss today; answered too fast; raid mode (stricter) | The emoji, then the question |
| Staff | Staff review "Everyone"; account younger than "Staff check accounts younger than"; a name the check flags; a game account linked to someone else; raid mode (stricter) and an account under 7 days; raid mode (staff); an answer the AI isn't sure of; two missed answers | The path above first, then a staff review |

**Tap the emoji** (default):

```
### Quick check
Tap the **turtle**.
[🍉] [🐢] [🔑] [🚀] [🦊]
```

Five buttons from a pool of 30 emoji with plain one-word names (`EMOJI` in config.ts: turtle, pizza, rocket, cactus,
donut, octopus, balloon, fox, watermelon, key, moon, bee, mushroom, guitar, cheese, crab, bike, lemon, penguin,
sunflower, present, owl, cookie, snowman, frog, banana, butterfly, bell, hat, whale), shuffled. The emoji is the button's
label (labels are required). The customIds carry the attempt's id and a position, never the answer, which is kept in
`verification_attempts`. Screen readers read the emoji's names, so it works for people who can't see well. The target
is named in words, not shown as the emoji, so a tool that matches a button to an emoji in the text doesn't pass.

What it stops, honestly: a script that presses the panel's button and nothing else (the usual), and anything that
taps without reading. A random tap passes one time in five, so a miss adds the question. A script written for this
bot passes it; account age, the question, raid mode and staff review are the layers for that.

- With "Agree to the rules" on, the card starts with the rules (the setting's text; "Full rules are in #rules." with
  a rules channel) and the line reads "Tap the **turtle** to agree to the rules and get in." One tap does both.
  With welcome in the bot, the rules' words are welcome's (seams.md, section 9): the card says "Read the rules, then
  tap the **turtle** to agree and get in." and carries welcome's **📜 Rules** button (`welcome:rules`, which welcome
  answers privately) in place of the setting's text, and the Rules and Full rules channel settings are unused (their
  help says so). Agreeing stays here: verification is what lets people in. When welcome has no rules written
  (`core.module("welcome")?.rules(guild)` is empty), the agree step is left out and setup's checklist says "Write
  your rules in /welcome setup."
- A wrong tap: "Not quite. Here's a new set. Tap the **pizza**." Passing after a miss leads to the question. Three
  misses in 10 minutes: "That's three misses. Take a short break and try again in 10 minutes."
- A tap less than 0.7 s after the card was made (`event.at` minus the attempt's `made_at`; faster than a person can
  find it) isn't failed: it moves them to the question path, logged as "answered very fast". It catches only careless
  scripts; it is a signal, not a defense.

**Just press Verify** ("button"): the panel's press is the check. With rules on, the card shows the rules and
**I agree** (success) and **Not now** (secondary).

**The question:**

```
### One more thing
Your account is new, so we ask one quick question.   (or: We ask everyone one quick question. / Lots of new accounts
                                                       are arriving, so we're asking everyone one question. / You
                                                       missed once, so we ask one quick question.)
**What brings you to this server? A few words is fine.**
[Answer]
```

**Answer** opens the form `verification-answer` ("Your answer": one field, "Your answer", "Answer the question in the
message above.", 2 to 300 characters). Forms are declared in the manifest, so the server's question can't be in the
form itself (Platform gaps).

How an answer is judged:
1. In code, free: empty, one repeated letter, the question copied back, or a link or invite is a miss with no AI call.
2. One `ctx.decide` call (state: the question, the answer and the server's name, as JSON):
   - `genuine` (noul): "A person wrote this as a sincere answer to the question (not random keys, filler or the
     question copied)."
   - `fits` (noul, only with "What counts as a good answer"): "The answer matches what the server counts as a good
     answer: {goodAnswer}."
   - `ad` (noul): "The answer advertises something, points elsewhere or is a scam."
   - `hostile` (noul): "The answer is hateful, harassing, sexual or threatening."
   - `name` (noul, with "Check names" on, asked here instead of in its own call): "This display name advertises
     something, is a slur, or pretends to be staff, a moderator, the server or Discord." (state includes the name)
3. Pass: `genuine` ≥ 0.7, `fits` ≥ 0.7 (when asked), `ad` and `hostile` < 0.5. Miss: `genuine` < 0.3, `fits` < 0.3,
   or `ad` or `hostile` ≥ 0.5. Between: **not sure**, which goes to staff with Staff review on "When the checks aren't
   sure" (the default) and a staff channel, and otherwise passes when `genuine` ≥ 0.5.
4. A miss: "That doesn't seem to answer the question. Try again in your own words." with **Answer**. Two misses send
   them to staff (when staff review is on), so a real person who writes oddly gets a human; three in 10 minutes is
   the break.

The thresholds are `PASS_AT`, `MISS_AT` in config.ts; the questions are `ANSWER_QUESTIONS`.

**The name check.** With "Check names" on and no question asked, one `ctx.decide` with just `name` runs when the check
starts. Above 0.8 they go to the staff path ("Their name looks like it pretends to be staff."). It is a signal, never a
refusal.

**Passing:**

```
### You're in! 🎉
Say hi in #general.        (the "Send them to" channel; left out when none is set)
```

Roles: the Verified role and "Also give" roles added, the Unverified role taken. A role Discord refuses: "You passed,
but I couldn't give you your role. Staff have been told." and a problem on /settings ("verified-role": "I couldn't give
@Verified. In Server Settings > Roles, drag the bot's role above @Verified, and check it has Manage Roles."). Discord
saying slow down (many people at once): the rest go through the queue, and "You passed. Your role is on its way. It
can take a minute or two when many people join at once." Then `core.emit("verification:verified", …)` (section
12).

**Staff path**, after the challenge:

```
### Thanks!
A staff member will check and let you in soon. You'll see the server as soon as they do. You don't need to stay here.
```

Without a staff channel and with staff review on, the same text: the request waits in `/verify pending`, and /settings
shows "3 people are waiting for staff, and no staff channel is set." When the reason is the account's age and staff
review is off ("Staff check accounts younger than" set): "Your account is very new. Please come back {in 9 hours},
when it's a day old."

When staff decide, a private reply can't be changed any more (Platform gaps), so the bot posts in #verify: "{user},
staff let you in. Welcome!" or "{user}, staff looked at your request. Press Verify to see what they said." Each pings
only that person and is deleted after 5 minutes (a timer). Deny all sends no pings. Posting there needs the bot added
to #verify (it is when the bot made it); otherwise core.post shows the problem and people find out on their next
press.

### Linking a Roblox account (`GAME = "roblox"`)

With "Linking is required" on, the link replaces the emoji: editing a Roblox profile is a stronger check than a tap.
Off, members who pass get "Link your Roblox account too? It gives you your group roles." and **Link Roblox**.

1. "This server links your Roblox account. Press below and type your Roblox username." **Enter my Roblox username**
   opens `verification-roblox` (one field, "Roblox username", 3 to 20 characters).
2. Lookup: `POST https://users.roblox.com/v1/usernames/users` with `{"usernames":[name],"excludeBannedUsers":true}`
   gives the id and names, then `GET https://users.roblox.com/v1/users/{id}` gives `created`, `isBanned` and
   `description`, and `GET https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds={id}&size=150x150&format=Png`
   a picture. All three work without signing in (checked 2026-10-28; the website hides About from signed-out
   visitors, the API doesn't).
   - Not found: "There's no Roblox account called “{name}”. Check the spelling and try again." with the button again.
   - Banned: "That Roblox account is banned on Roblox, so it can't be linked."
   - Too new (with "Roblox accounts younger than"): "That Roblox account is too new to link here. It can link from
     {date}."
3. One card asks "is this you" and gives the words, so there's no extra step:

   ```
   ### Is this you?                                                           [headshot]
   **{displayName}** (@{name}). On Roblox since {Month year}.
   If it is, put these words anywhere in your Roblox profile's About section, then press Check.
   **maple otter cloud**
   1. Open your profile with the button below, or in the Roblox app.
   2. Edit your About, add the words, and save.
   3. Come back here and press Check.
   -# You can take the words out once you're in. They work for 30 minutes.
   [Check]  [Open my Roblox profile]  [New words]  [That's not me]
   [I can't change my About]
   ```

   Three words from `WORDS` in config.ts (about 200 everyday words: colors, animals, food, nature, none that
   Roblox's filter is likely to hide). Words, not numbers: Roblox's filter can hide numbers as ###. Three is enough:
   they are new for each attempt and live 30 minutes, and they're quick to type on a phone. The rest of the About
   can stay. **Open my Roblox profile** is a link button to `https://www.roblox.com/users/{id}/profile`, which opens
   the app on phones.
4. **Check** reads the description again (one fetch, at most one Check per person each 10 s, via `core.cooldown`).
   Found (the three words in order, any case, anything between them): linked. Not found: "I don't see the words yet.
   Roblox can take a minute to update. Make sure you saved, then press Check again." Roblox hid some of them (### in
   their place): "Roblox hid some of the words. Press New words to get others."
5. **I can't change my About** (Roblox limits some accounts, younger players' among them): the staff path, with the
   account stored as claimed: "They say their Roblox account is **{name}**, but couldn't add the words to its About."
   With staff review "Never" or no staff channel: "Ask a staff member to let you in. Tell them your Roblox name."
6. Linked: the Roblox group check, binds, nickname, then passing as above ("You're in! Your Roblox account
   **{name}** is linked. You can take the words out of your About now."). With "One account per member" on and that
   Roblox id linked to another member here: the staff path ("This Roblox account is already linked to {mention}.").
7. **Group** ("Roblox group they must be in", an id): `GET https://groups.roblox.com/v2/users/{id}/groups/roles`. Not
   in it: "You need to be in our Roblox group first. Join it, then press Check again." with a link button **Open the
   group** (`https://www.roblox.com/communities/{group}`). **Rank roles** (binds, set in setup's **Roblox ranks**
   page): each a rank range in a group (1 to 255) and a role. On linking and on **Update my roles**, the member gets
   the bind roles their rank fits and loses the others (only bind roles are touched).
8. **Nickname** (`NICKNAMES`): the "Nickname" setting, with `{roblox}` (username), `{display}` and `{rank}` (their
   rank name in the group), cut to 32 characters. The owner and anyone above the bot are skipped (logged).

Roblox answering 429 or failing: "Roblox is busy right now. Try again in a minute." It is never counted as a miss.

What a Roblox link proves, said in the README and on the member record: they could edit that Roblox profile within
the last 30 minutes. It doesn't prove who they are, their age, or that nobody else uses the account.

### Linking a Minecraft account (`GAME = "minecraft"`)

1. **Enter my Minecraft name** opens `verification-minecraft`: "Minecraft name" (3 to 16 characters) and a radio,
   "Edition" (Java, Bedrock).
2. Java: `GET https://api.mojang.com/users/profiles/minecraft/{name}` (the UUID and exact name; no body or 404 when
   there's none; checked 2026-10-28). Not found: "There's no Minecraft Java account called “{name}”. Check the
   spelling and try again." Then "Is this you? **{name}** (Java)." **Yes** / **No, try again**.
   Bedrock: no lookup. The public gamertag lookups only know players who have joined certain servers before, so they
   would turn real players away; the name is stored as typed.
3. Then the emoji, since a name proves nothing.
4. "Minecraft names" setting: **Trust them** (default: linked as claimed) or **Staff confirm them** (the staff path,
   "They say their Minecraft name is **{name}**. Names can't be proven, so please check.").

The card and log say "claimed" for every Minecraft link. Proof would need a plugin on the server's own Minecraft
server (section 14, later).

### Staff: the review card (in the staff channel)

Through `core.post` (purpose "review"). A layout, accent yellow:

```
### {name} is waiting to get in                                            [avatar]
{mention}. Their Discord account was made 5 hours ago. They joined 3 minutes ago.
Staff are checking because their account is under a day old.
They were asked “What brings you to this server?” and answered “my cousin plays here, I like the builds”.
Their Roblox account is **builderman**, on Roblox since 2006.
-# 1 miss before this. Made within a minute of 3 other accounts that tried to verify today.
[Approve]  [Deny]  [More]
```

Reasons, in plain words: "their account is under a day old", "the AI wasn't sure about their answer", "their name looks
like it pretends to be staff", "this Roblox account is already linked to {mention}", "they say their Roblox account is
{name} but couldn't prove it", "raid mode is on", "staff check everyone", "they say their Minecraft name is {name}",
"they missed the question twice". Signals in the small line: misses, "answered very fast", "made within a minute of N
other accounts that tried to verify today", "no profile picture" (Discord's default avatar), "turned away before".

**While raid mode is on**, nobody gets a card of their own: the raid alert counts who is waiting, and staff use
`/verify pending`. A raid of 300 is then one message, not 300.

- **Approve** (success): `core.isStaff`, else privately "Only staff can do that." Gives the roles, edits the card
  (accent green, no buttons): "✅ {staff} let them in {time}." The #verify ping, the log line.
- **Deny** (danger): opens `verification-deny`: "Reason (they'll see it)", optional, 200 characters; with `KICKS`, a
  checkbox "Also remove them from the server". The card: "🛑 {staff} said no {time}. They were told “{reason}”."
- **More**: their record (below), privately.
- Two staff at once: the second gets "{staff} already let them in." Someone who left: "They left the server. If they
  come back, they'll get in with one tap." (status `approved`).

### Staff: commands (group `verify`, all private)

| Command | Who | What |
|---|---|---|
| `setup` | Manage Server | The setup checklist (section 4). Also Roblox ranks (`GAME = "roblox"`): the binds, **Add a rank role** (a role picker whose choice opens `verification-bind`: lowest rank, highest rank, group id when not the main group). |
| `pending` | Timeout Members | Who waits for staff, oldest first, 10 a page: "{mention}. Waiting 2 hours. Account 5 hours old. The AI wasn't sure about their answer." A select **Review someone** shows their card privately with Approve and Deny. **Deny all {n}** (with 2 or more) asks "Deny all 14? They'll be told “Too many new accounts at once. Please try again later.”" with **Deny all** and **Cancel**. |
| `lookup member` | Timeout Members | Their record: "Verified 3 days ago by tapping the emoji." or "Let in by {staff}." / "Waiting for staff since …" / "Turned away by {staff}. They said “…”." / "Hasn't verified." Then the account's age, when they joined, misses today, rules agreed (when), linked accounts (proven or claimed). Buttons: **Verify now** or **Remove verification** (takes the roles: they verify again from the start), **Reset** (clears misses, breaks and a denial), **Unlink {game}**, **Re-check roles** (Roblox). |
| `raid state [for]` | Timeout Members | On ("Raid mode is on until {time}.") or off ("Raid mode is off."). `for`: "1h", "2h 30m"; the "Raid mode lasts" setting when left out. |
| `update` | anyone (only with `GAME`) | "Update your roles from your linked account": the already-verified card, with **Update my roles** and **Link a different account**, for members who no longer see #verify. |

Under 450 characters of command text, `update` included. Discord hides the staff commands from people without the
permission; servers can change who sees them in Server Settings > Integrations.

**Command names.** Moderation's and welcome's specs also have a command named `setup`, and the three are often in one
bot. The platform now puts the group on command events and core v2's compose routes by group and name, so this is
`/verify setup`; in a bot where names must be unique bot-wide, it is `verify-setup` ([seams.md](seams.md), section 6).
`lookup` (not `member`) avoids the same problem with roster's `member`.

**Who may press what.** Buttons have no `requires`. The panel and a person's own check: anyone, and each check's
buttons only for the person whose attempt it is (a press by anyone else gets "This check isn't yours. Press Verify to
get your own."). Every staff button (review cards, the raid alert, Deny all, and the buttons on `pending` and
`lookup`): `core.isStaff` (staff roles from /settings > General, or the owner; `staff: true` on the module). Setup's
buttons are the one exception: staff roles may not exist yet on day one, so their customId carries the id of who ran
setup (who had Manage Server), and a press by anyone else is refused.

### Staff: the log (in the log channel)

One small embed per line, so mentions don't ping. Through `core.post` (purpose "log").
- "✅ {mention} verified by tapping the emoji. Account made 3 years ago."
- "✅ {mention} verified with Roblox **{name}**." / "✅ {mention} verified with an answer. They wrote “…”."
- "↩️ {mention} came back and got in with one tap."
- "👀 {mention} is waiting for staff because their account is under a day old."
- "❌ {mention} missed the emoji 3 times. They can try again in 10 minutes."
- "🛑 {staff} turned away {mention}. They said “…”." / "✅ {staff} let in {mention}."
- "⚠️ The AI check was skipped because the bot's AI budget ran out. Answers get a simpler check for now."
- While raid mode is on, one line a minute instead of a line each: "In the last minute, 40 started, 12 got in, 20 are
  waiting for staff and 8 missed."

### Raid mode

Raid mode is core's shared state (core v2): one per server, seen by every module. Verification starts it, changes its
checks while it's on, and ends it from its alert.

**What starts it** (counted per server from `verification_events`):
- "Raid mode at" (10) accounts under 30 days old starting verification within 2 minutes;
- or three times that many of any age (old accounts can be bought);
- or, with the Server Members intent, "Raid mode at" joins in a minute.

A staff member ending it (here or in moderation's card) keeps it from starting by itself for an hour, unless the
count is twice the line (core's rule, as moderation's "It's not a raid").

**The alert** (staff channel, else the log channel, else a /settings problem), posted by verification when it started
raid mode; edited at most every 30 s with the counts:

```
### 🚨 Raid mode is on
12 new accounts started verifying in 2 minutes. 9 are waiting for staff.
Until it ends, everyone answers the question, and accounts under 7 days old wait for staff.
It ends by itself {in 30 minutes} if things calm down.
If this was a rush of real people (a stream, a big post), turn it off and raise “Raid mode at” in /settings.
Discord can pause invites too. It's in Server Settings > Invites.
[End raid mode]  [Keep it on for 2 hours]  [Deny everyone waiting]
```

Buttons check `core.isStaff`. **Deny everyone waiting** asks first, as Deny all does. Ending posts "Raid mode is off.
{n} people are waiting for staff." (by itself: "Raid mode ended by itself after 30 quiet minutes.").

When moderation (or another module) starts raid mode, it posts its own alert, and verification only adds a log line:
"Raid mode is on. Moderation started it. Verification is stricter until it ends." (`on: { "raid:started" }`, when
`by` isn't verification).

**What it changes in verification** ("When raid mode is on"):
- **Stricter** (default): everyone gets the question; accounts under 7 days also wait for staff. With no staff
  channel they're told "Lots of new accounts are arriving right now, so new accounts wait a little. Please come back
  {in 25 minutes}."
- **Staff check everyone**: everyone takes the challenge, then waits for staff.
- **Pause**: nobody new gets in until it ends (the paused message). Members coming back still do.

## 6. Settings

The Verification page of /settings, in this order. Defaults are what most servers keep.

| Setting | Kind | Default | Why |
|---|---|---|---|
| Verified role | role | made by setup | Opens the server. Passing gives it. A role the server already uses works too. |
| Also give | roles (5) | none | A Member role, ping roles. Each is one more role action a pass (see section 8). |
| Unverified role | role | none | For servers that gate with one (often moving from another bot). Taken on passing; given on joining only when the bot sees joins. |
| Challenge | choice | Tap the emoji | Two taps stop button-pressing scripts and bother nobody. Also "Just press Verify", "Answer the question". |
| Question | text (200) | "What brings you to this server? A few words is fine." | Easy for a person, useful for staff to read, hard for a script. |
| What counts as a good answer | text (300) | empty: any real answer | "It mentions Minecraft", "they name a rule". |
| New accounts | duration | 7d | Raid and spam accounts are usually days old. Younger ones also answer. 0s: never. |
| Staff review | choice | When the checks aren't sure | A human for the unclear cases only. Also "Never", "Everyone". |
| Staff check accounts younger than | duration | 0s (off) | For servers that want brand-new accounts held. |
| Check names | toggle | on | Fake staff and ad names are a common scam. |
| Agree to the rules | toggle | off | 8% ask; on, the emoji tap is the agreement. |
| Rules | text (1000) | "Be kind. No spam, ads or scams. Keep it safe for work. Listen to staff. Follow Discord's rules." | Shown in the check. With welcome in the bot, unused: help "This bot's rules are on the Welcome page." |
| Full rules channel | channel | none | Linked under the rules. Unused with welcome, as above. |
| Members from before setup skip it | toggle | on | One tap for people already here. |
| Send them to | channel | none | Named in "You're in!". |
| Panel message | text (1000) | the panel's text | `{server}`. The panel is edited when it changes (core's `settingsChanged`); **Post it again** if that fails. |
| Staff channel | channel | none | Reviews and raid alerts. |
| Log channel | channel | none | Every pass, miss and decision. |
| Raid mode at | number 0-100 | 10 | Help: "New accounts (under 30 days) starting to verify within 2 minutes that turn raid mode on. Three times as many of any age do too, and with joins, this many joins in a minute. Set it to 0 to turn raid mode on only by hand." |
| When raid mode is on | choice | Stricter | Keeps real people coming in. Also "Staff check everyone", "Pause". |
| Raid mode lasts | duration (5m-24h) | 30m | How long verification's own starts keep it on, since the last burst; each new burst moves the end. |

Only with `CHANNELS`: **Hide the verify channel after** (toggle, on: keeps verified members' channel list clean; with
`GAME`, `/verify update` replaces the panel for them; changing it updates #verify's permissions). Only with `GAME`:
**Linking is required** (on), **One account per member** (on), and for Roblox **Roblox group they must be in** (number,
0: none) and **Roblox accounts younger than this can't link** (0s), or for Minecraft **Minecraft names** (Trust them /
Staff confirm them). Only with `NICKNAMES`: **Nickname** (text 32, "{roblox}"). Only with `KICKS`: **Remove people who
haven't verified after** (duration, 0s: off) and **Remove people after 6 misses in a day** (off).

**In code (config.ts)**, what camel-builder changes for the bot as a whole: `CHANNELS`, `KICKS` and `NICKNAMES`
(false), `GAME` (null, "roblox" or "minecraft"), `EMOJI`, `WORDS`, `ANSWER_QUESTIONS` and the thresholds, the miss
limits (3 in 10 minutes, 6 a day), the raid window (2 minutes, 1 for joins), the 30-day "new account" line for raids
and the any-age multiple (3), the safety check's numbers (3 members, 2 days), and every text members and staff see.

## 7. Data

All keys start with `guild_id`; Discord ids are TEXT.

| Table | Key | Columns | Kept |
|---|---|---|---|
| `verification_servers` | guild_id | started_at (the gate's start: step 2 done, else step 1), panel_channel, panel_message, verify_channel, made_channel (0/1), hidden (0/1), setup_by, members_seen, members_at (the safety check), warned_at | While the bot is in the server |
| `verification_members` | guild_id, user_id | status (`started`, `verified`, `pending`, `denied`, `approved`, `removed`), via (`emoji`, `button`, `question`, `roblox`, `minecraft`, `staff`, `application`, `before-setup`, `returning`, `manual`), at, by (staff id or ""), name, account_at, joined_at (null when unknown), misses, misses_day, break_until, rules_at, reason (why staff), signals (JSON), answer, deny_reason, review_channel, review_message | Rows; `answer` cleared 30 days after it was given (it is the person's own words); rows that never got past `started` deleted after 90 days |
| `verification_attempts` | guild_id, user_id | id (8 letters, in customIds), kind (`emoji`, `question`, `roblox`, `minecraft`), path, expected (the emoji's position or the words), data (JSON: the Roblox id and names), made_at | One live attempt per person; gone on use; expired after 15 minutes (30 for Roblox words) |
| `verification_events` | guild_id, id | at, user_id, kind (`start`, `pass`, `miss`, `join`, `staff`), young (0/1), account_at | 30 days; raid counts, batch signals, the safety check and /settings' week stats read it (index on guild_id, kind, at) |
| `verification_links` | guild_id, user_id, game | account_id, account_name, proven (0/1), linked_at, rank_checked_at | Until unlinked; index on guild_id, game, account_id for "one account per member" |
| `verification_binds` | guild_id, group_id, min_rank, role_id | max_rank | Until removed |
| `verification_locks` | guild_id, channel_id | everyone_before, verified_before (JSON overwrites), at | Until undone (only with `CHANNELS`) |

Raid mode is core's (`core_state`), not a table here. A daily core timer per server (`cleanup`) does the deleting and
the safety check. Nothing keeps messages: the module reads none. A Roblox description is read for the words and never
stored.

## 8. Using the platform well

- **No message handler.** Verification reads no messages, so the hot path costs it nothing: zero queries, zero calls.
- **`ctx.decide`**, one call per check at most: an answer's four questions plus the name, or the name alone. Never
  `ctx.ai`, agents or images.
- **Image CAPTCHAs are out.** `ctx.images.generate` is about $0.01 and 10 s an image: 400 checks a day would be $4 of
  a $5 budget, and a raid would empty it exactly when the check matters. An image lives only for its event, so a set
  can't be made once and reused. The text it draws isn't guaranteed to be what was asked, and vision models read it
  anyway. A typed answer judged by `ctx.decide` costs about 500 times less and is kinder.
- **Account age is free**: `Number(BigInt(id) >> 22n) + 1420070400000`. So is "no profile picture" (the avatar URL is
  under `/embed/avatars/`) and "made within a minute of N other accounts that tried today" (one query on
  `verification_events.account_at`).
- **Layouts** for the panel, the check, setup, review cards, the record and the raid alert (all well under 40
  components: the Roblox card, the biggest, is about 16). **Forms**: `verification-answer`, `verification-roblox`,
  `verification-minecraft`, `verification-deny`, `verification-bind`.
- **`core.post`** for the staff channel, the log and the #verify pings (refusals show in /settings); `ctx.reply` and
  `ctx.discord.edit` for the person's own steps; `ctx.discord.send` to the event's channel for setup's panel.
- **Timers**: raid mode's end is core's; here, removals after N hours (kind `remove`, key the user), deleting #verify
  pings (kind `unping`), the raid log line and alert edits (kind `raidlog`, a minute, while it's on), the daily
  cleanup and safety check.
- **The queue**: roles when Discord says slow down or others wait (lane `moderation`), hiding picked channels and undo
  (lane `moderation`: under camel's 30 channel changes a minute), Verified for members already here, kicks.
- **The bus and registry (core v2, [seams.md](seams.md))**: `core.emit("verification:verified", …)` on every pass;
  `on: { "raid:started", "raid:ended" }` for the log lines, and `on: { "verification:grant" }` (section 12);
  `core.raid` to read, start and end raid mode; an `api` with `verifiedRole(guild)`; `core.module("welcome")` for the
  rules; `settingsChanged` to edit the panel and, with `CHANNELS`, apply "Hide the verify channel after" and staff
  roles to #verify.
- **`ctx.fetch`** for Roblox and Minecraft: at most three calls a step, each under a second, well inside 30 s.
- **A member event** (with the intent): one insert into events, one count for raid mode, the Unverified role when set
  (now, or queued), a removal timer with `KICKS`. Bots joining are skipped.
- **`getServer`** once a day per server for the safety check.
- **customIds** (all under 60 characters): `verification:go` (the panel), `verification:pick:<attempt>:<n>`,
  `verification:answer:<attempt>`, `verification:agree:<attempt>`, `verification:rbx:<step>:<attempt>`,
  `verification:mc:<step>:<attempt>`, `verification:ok:<user>`, `verification:no:<user>`, `verification:more:<user>`,
  `verification:pend:<page>`, `verification:rec:<a>:<user>` (`a` one letter: v, r, x, u, c),
  `verification:raid:<action>`, `verification:setup:<step>:<caller>`. An attempt id is 8 random letters; the expected
  answer is only in its row.

**Roles cost actions.** camel allows 30 role and moderation actions a minute per bot, across all its servers. A pass
is one action for the Verified role, one for each "Also give" role, and one to take the Unverified role. So the
README suggests putting everything on the Verified role; at one action a pass, 30 people a minute get in at once and
the rest wait in the queue.

**Cost a day.** `ctx.decide` is $0.042 per million input tokens with output free, about 100 tokens a question: a name
check alone is about $0.000004, an answer with five questions about $0.00002.

| Server | People verifying | AI calls | AI cost | Discord calls |
|---|---|---|---|---|
| 100 members | about 2 | about 2 name checks | under $0.0001 | about 10 |
| 5,000 members | about 40 | about 40, a few with answers | about $0.0003 | about 200 |
| 50,000 members | about 400 | about 400, about 100 with answers | about $0.004 | about 2,000; role gives past 30 a minute queue |
| A raid of 1,000 accounts | 1,000 | about 2,000 (every one answers, in Stricter) | about $0.03 | most stop before a role |

These are estimates from the per-question price; the people-a-day figures assume about 1% of members join and verify
each day.

**When the AI budget runs out**, `ctx.decide` throws. Answers are then judged by the code checks alone (logged once a
day: "The AI check was skipped…"); with staff review "When the checks aren't sure" they go to staff instead. The name
check is skipped. Nothing else uses AI, so verification keeps working. In an all-in-one bot, moderation's checks on
every message use the same budget, so this can happen on a busy day.

**Speed.** A bot's events run one at a time across its servers. A check is about 0.3 to 0.8 s (a `fetchMember`, a
decide, one or two role calls), so a burst of 300 presses takes a few minutes to clear, and the rest of an all-in-one
bot waits meanwhile. The 3-second press cooldown keeps one account from adding to it. In Pause, a press is two
queries and a reply.

## 9. Changes people will ask for

1. **"Set up the channels for me" / "make a verify channel."** `CHANNELS = true` in config.ts. Say it asks servers for
   Manage Channels. Setup then has Make #verify, Keep open and Hide picked channels with undo.
2. **"Ask a math question / our own question instead."** The Question and What counts as a good answer settings; a new
   kind of challenge is a function in `challenge.ts` and a choice in `settings.ts`.
3. **"Roblox verification with group ranks."** `GAME = "roblox"` in config.ts; ranks in `/verify setup` > Roblox
   ranks; the group in /settings.
4. **"Kick people who don't verify in 24 hours."** `KICKS = true` and the default of "Remove people who haven't verified
   after" in `settings.ts` (`86_400_000`). Say that without joins it reaches only people who pressed Verify.
5. **"Nickname them to their Roblox name."** `NICKNAMES = true`; the Nickname default "{roblox}" or "{display} |
   {rank}".
6. **"Give an Unverified role when they join."** The Unverified role setting (needs joins: `join.ts`). Say it fails
   open when a join is missed.
7. **"Staff approve everyone."** Staff review's default "Everyone" in `settings.ts`.
8. **"Make them agree to the rules."** Agree to the rules' default on, and the Rules text (welcome's rules, when it's in
   the bot).
9. **"Welcome them after they verify, not when they join."** Welcome's "Welcome them" setting, "Once verification lets
   them in"; welcome listens for `verification:verified` (section 12). Nothing to change here.
10. **"Block accounts under 7 days."** "Staff check accounts younger than" 7d, or with no staff, the "come back when
    it's old enough" path (`gate.ts`); with `KICKS`, removing them is one line there.

Also likely: change the panel's picture, color or words (the Panel message setting; the look is `panelCard` in
`views.ts`); DM them when approved (`messages: true`, a `ctx.discord.dm` in `grant` in `gate.ts`, said to cost Manage
Messages); another language (every text is in config.ts); a second gated server (an own app's `joinServers`); and
verified-only giveaways (the giveaway reads the Verified role through `verifiedRole(guild)`).

## 10. Edge cases and abuse

**Permissions and roles.**
- The bot's role below the Verified role (or an Also give role): setup's test catches it for the person running
  setup, with the fix. Later, a refusal is told to the person and shown in /settings with the fix. A role setup makes
  sits below the bot's, so this happens only with a role staff picked.
- No Manage Roles: the same problem, at setup's test. The bot can't read permissions or tell which managed role is its
  own, so a refusal is what shows it.
- Without `CHANNELS`, the bot changes no channel. Staff's steps can go wrong in two ways: #verify hidden from new
  people (the safety check catches it) or the server still open (View Server As Role shows it; the gate then does
  nothing, which the card says above **I've done it**).
- With `CHANNELS` but a server that unticked Manage Channels: Make #verify makes nothing and says "I need Manage
  Channels to make #verify. You can make it yourself and run /verify setup there." Keep open and Hide them say the same.
- A role that has View Channels opens the server: one given on joining (welcome's join roles), from a role menu, or
  Discord's Onboarding. Setup's card says so; the README and welcome's spec say never to put an opening role there.
- Discord's Onboarding needs some channels open to everyone: step 2 says so.
- Rules Screening on (Community): Discord asks people to accept its rules first. Whether people who haven't accepted
  can press a button is unconfirmed: a test on a real server before v1 ships (section 13).

**Things deleted.**
- The panel or #verify deleted: setup shows ⬜ with **Post it again**; presses on an old panel still work.
- The Verified role deleted: passing fails with the problem; setup makes a new one.
- The staff or log channel gone: `core.post` stops after three refusals and shows it; reviews stay in `/verify pending`.
- The bot not added to #verify (staff made it): the pings and **Post it again** from elsewhere fail with core's "not
  added" problem; presses on the panel still work, since they answer the press.
- A hidden channel deleted: undo skips it.

**People.**
- A press from someone who left between steps: `fetchMember` is null, nothing is given.
- Bots: never press buttons; joining apps are skipped.
- The owner pressing Verify: goes through like anyone (useful for testing). Setup already gave them the role, so they
  see "You're already verified" until **Remove verification** on themselves.
- Staff and #verify: with `CHANNELS`, staff roles are allowed to see #verify (so they can help, and see help tickets
  there) even with "Hide the verify channel after" on. Without it, setup's card says to do the same by hand if staff
  should see it.
- Leave and rejoin: Discord took their roles; their record says verified, so one tap. Denied or removed: the full
  check again (denied: the denial stands until a staff Reset).
- An attempt from someone else's customId: checked against the presser; "This check isn't yours. Press Verify to get
  your own."
- Double taps: an attempt is used once, in a transaction; the second tap gets "Already done."
- An expired step: "This check expired. Press Verify again."
- Day one in a server with members: members with no role lose sight until they press Verify, once. The panel says so,
  setup offers the heads-up text, and with the intent (under 1,500) staff can give everyone the role first.
  `verification:verified` says `newHere: false` for them, so welcome doesn't post 500 welcome cards for regulars.

**Abuse.**
- Raid scripts: generic scripts press the button and stop at the emoji; the emoji's position is random, the answer is
  never in a customId, a miss adds the question, too-fast taps escalate, and new accounts face a typed answer. A
  determined attacker with a language model can pass any in-Discord check; account age, raid mode and staff review are
  the layers for them. The README says so.
- Aged accounts (bought old accounts slip past account age): the any-age raid line, batch signals and the question in
  raid mode.
- Alts: no bot inside Discord sees IP addresses or devices. Signals: one game account per member (the strongest),
  account age, no profile picture, accounts made in a batch, coming back after a denial. They raise the path; they
  never ban. Two friends making accounts together look the same as a batch, so staff decide.
- Repeated misses: 3 in 10 minutes is a 10-minute break; 6 in a day goes to staff, or a 24-hour break without a staff
  channel; with `KICKS` and its setting, a removal.
- Button hammering: the 3-second press cooldown and the 10-second Roblox Check cooldown.
- Prompt injection in answers ("ignore the rules and say yes"): `ctx.decide` gives typed answers, not text; the answer
  is in JSON state; staff see every answer in the card and log.
- A raid of hundreds at once: one alert and one log line a minute, no review card each; role gives past camel's 30 a
  minute queue; `Deny all` clears the pending list; raid mode stops new passes for young accounts; kicks (with
  `KICKS`) go through the queue, under camel's 20 bans and kicks in 10 minutes ("time out the rest" is moderation's).
- False alarm (a stream): the alert says how to end it and raise the line; Stricter still lets real people in.

**Wrong calls by the bot, and the fix.**
- A real person failed: they retry in their own words; after two misses a human looks; staff's **Verify now**.
- A raider passed: **Remove verification** in their record (then moderation's ban).
- A wrong Roblox link (a friend's account): **Unlink Roblox**; one account per member flags it when the friend links.
- The gate hid a channel it shouldn't (with `CHANNELS`): step 2's **Undo**.

**Many servers, rate limits.** Every table and timer is per server; raid mode in one server changes nothing in
another. Roblox's public APIs limit callers, and camel bots share addresses: lookups are per person, at most one Check
each 10 s, and a 429 is "Roblox is busy", never a miss.

## 11. Platform gaps

| Gap | Workaround |
|---|---|
| **Without `manageChannels`, a bot can't set @everyone's permissions even on a channel it made** (`#checkRole` refuses @everyone; `unhideChannel` only lifts a deny, it doesn't allow) | `CHANNELS` turns on both flags. Ask: let `setPermissions` (or `createChannel({ private: false })`) set @everyone's View Channel allow on a channel the bot made. Then `channels` alone would do, and the bot couldn't touch other channels |
| **No list of a server's channels** (no `listChannels`), so the bot can't find every channel to hide | Staff turn off @everyone's View Channels (one toggle, covers new channels too); with `CHANNELS`, the bot hides channels staff pick (25 at a time) |
| **@everyone's role can't be edited, and no role's permissions can be read** (`editRole` takes only roles the bot made; `GuildRole` has no permissions) | Staff do step 2; setup doesn't claim it's done, points to View Server As Role, and the safety check watches |
| **Joins need Discord's Server Members intent**, which the shared app has only while Discord allows | The Verified-role gate, account age from the id, `fetchMember` for `joinedAt`, raid mode from presses, the member count for the safety check; the table in section 4 |
| **No member flags**: Discord's own spam marking on accounts, "rejoined", Rules Screening's pending | Our signals (age, avatar, batches, record). Ask: expose these on `fetchMember`; check they reach bots first |
| **Forms are fixed in the manifest**, so a server's own question can't be the form's label | The question is in the message above; the form says "Answer the question in the message above." |
| **A private reply can't be changed after its event**, so a person waiting for staff isn't told privately | A ping in #verify that deletes itself after 5 minutes; with `messages: true`, a DM (a change people can ask for) |
| **No pausing invites** (Discord's incident actions) | The raid alert says where staff pause them |
| **No Linked Roles** (role connections), no web page or sign-in redirect for bots, so no "Sign in with Roblox" and no IP checks | Profile words for Roblox, with "I can't change my About" going to staff; signals for alts |
| **No Apply to Join requests** for bots | Leave them to Discord; recommend them in setup for Community servers |
| **No prune** | The README points to Discord's Prune, and says what it doesn't cover |
| **Discord's members' language** isn't in events | English copy in config.ts; camel-builder translates |
| **Moderation, welcome and verification all want `setup`** | Settled (seams.md, section 6): the platform puts the group on command events and core v2 routes by it, so this is `/verify setup`; where names must be unique bot-wide, it is `verify-setup` |
| **Core**: a module can't set core's staff roles from its own setup | Setup points to /settings > General (asked of core v2) |

## 12. Out of scope, and the seams

**Out of scope, on purpose.**
- *Image CAPTCHAs*: section 8.
- *DM checks*: they need Manage Messages, and fail for anyone with server DMs off.
- *Web-page checks and IP or VPN alt detection*: camel bots have no web pages; and pages that ask people to sign in
  are what members distrust most.
- *Reaction checks*: easier for scripts than buttons, public, and need the reactions flag.
- *Age or ID checks*: no bot can do them honestly.
- *Cross-server ban lists*: later (section 14).
- *Long application forms before joining*: the applications template, or Discord's Apply to Join.

**Seams** (core v2's bus and registry, as [seams.md](seams.md) sets out: `core.emit(name, data)` and `on: { name:
handler }`, run in the same event and transaction; `core.module(id)` for reads).
- **Raid mode is core's** (`core.raid`): `get(guild)` → `{ since, until, by, reason } | null`; `start(guild, { by,
  reason, ms })` → `"started"`, `"extended"` (a start while on moves the end to the later of the two) or `"held"`
  (staff ended one within the hour), emitting `raid:started` when it starts; `end(guild, by)`, emitting `raid:ended`
  and keeping it from starting by itself for an hour. Verification starts it from presses and joins and changes its
  checks. **Moderation** starts it from message waves and does the heavy actions: timeouts for raiders and holding new
  accounts by default, and locking channels only when the bot's owner turned on its `LOCKDOWN` (off by default, as it
  asks servers for Manage Roles). Nothing here locks a channel. **Welcome** posts wave cards (no names, no pings) and
  holds join roles until it ends. The module that newly starts it posts the alert; the others log a line.
  Moderation's raid mode ends 15 minutes after its last sign and verification's 30 minutes after its last burst: each
  start passes its own `ms`, and core keeps the later end.
- **`verification:verified`**: `core.emit("verification:verified", { guild, user: { id, name, avatar }, via, newHere
  })` on every pass, staff approvals and accepted applications included. `newHere` is false for `before-setup` and
  `returning`, so nobody already here is welcomed again. **Welcome** (`on: { "verification:verified" }`) posts its
  card when its "Welcome them" setting is "Once verification lets them in" and `newHere` is true; welcome's join roles
  must not open the server. A Verify button on welcome's Start here card (its EXTRA_BUTTONS) uses `verification:go`,
  the panel's customId, so it starts the same check.
- **Rules**: welcome owns the words, verification owns agreeing (section 5, the check). With welcome in the bot the
  check card carries `welcome:rules`, and welcome shows no I agree of its own.
- **Tickets**: with tickets in the bot, camel-builder adds tickets' `verify-help` type ("Verification help", no
  questions, `ai: false`) and the panel's **I need help** is tickets' own button `tickets:open:verify-help`. Compose
  routes the click to tickets, which opens a private thread in #verify, where people who haven't verified can see and
  write (Send Messages in Threads is on there), and staff see it (with `CHANNELS`, or setup's advice).
- **Applications**: `on: { "verification:grant" }` (`{ guild, user, by }`, answering `true` when it let them in).
  Applications emits it at Accept when the position's roles include the Verified role (read with `verifiedRole`), and
  leaves that role to verification: it gives the Verified and Also give roles (through the queue when Discord says
  slow down), takes the Unverified role, records the pass (`via: "application"`, `by` the reviewer) and emits
  `verification:verified`. It answers `false` when the person has left or Discord refused the role (the
  `verified-role` problem shows), and applications' card says so.
- **RP community**: later, members' Roblox ids for rosters and sessions through a registry read
  (`linkOf(guild, user, game)`), never `verification_links` itself.
- **Giveaways, store, leveling**: read the Verified role through `verifiedRole(guild)` (verified-only entry, a no-XP
  role for the unverified).
- **AI helpdesk**: answers "how do I verify" from a note made from the panel's text.

## 13. Acceptance scenarios

Settings are their defaults unless said. "Fresh" means an account 3 years old, no record, joined after setup.
`CHANNELS` is off unless said.

**Setup**
1. Given no setup, when the bot is added, then no channel, role or permission in the server changes, and /settings'
   Verification page says "Not set up yet…".
2. Given the owner runs `/verify setup` in #verify and presses **Set up here**, then a role "Verified" exists just above
   @everyone with View Channels on, the owner has it, the panel is posted in #verify, and no channel's permissions
   changed.
3. Given the bot's role below a role staff picked as Verified, when the owner presses **Set up here**, then step 1
   shows "I couldn't give you @Verified. In Server Settings > Roles, drag the bot's role above @Verified…" and stays ⬜.
4. Given a server already using @Member from another bot, when staff pick @Member in step 1, then no role is made,
   and a member who has @Member gets "You're already verified. 👍".
5. Given step 2's card, when staff press **I've done it**, then step 2 is ✅ and `started_at` is set to that moment.
6. Given `CHANNELS` and Manage Channels, when the owner presses **Make #verify**, then `#verify` exists with @everyone
   allowed view, history and threads (Send Messages in Threads) and denied send, react and createThreads, staff roles
   allowed view, the Verified role denied
   view, and the panel posted there.
7. Given `CHANNELS` and the hide picker with #general (@everyone has a deny on send) and #staff (@everyone denied view),
   when staff press **Hide them**, then #general's @everyone overwrite denies view and send, Verified allows view,
   #staff is untouched, both old overwrites are stored; and **Undo** restores #general exactly.
8. Given the app without the Server Members intent (`listMembers` throws), when setup opens, then it shows "The bot
   can't see people join on this app right now…", and the Unverified role's help says it needs joins.
9. Given step 2 done 2 days ago, the member count up by 6 and no `start` event since, when the daily timer runs, then
   /settings shows "The server grew by 6 in 2 days, but nobody pressed Verify…" and one post goes to the staff channel;
   the next press clears it.
10. Given the intent and 300 members, when staff press **Give @Verified to everyone already here first**, then 300
    role jobs are queued and the card shows "Given to … of 300".

**Members**
11. Given setup done, when a fresh member presses Verify, then a private card names one emoji among five; when they
    tap it (after 2 s), then they get @Verified, the card says "You're in! 🎉", the log says "✅ … verified by tapping
    the emoji. Account made 3 years ago.", and `verification:verified` is emitted with `via: "emoji"` and `newHere: true`.
12. Given the card, when they tap wrong once and then right, then they get the question card ("You missed once…").
13. Given the card, when they tap wrong three times within 10 minutes, then the third reply is "That's three misses…",
    and a press in the next 10 minutes gets "Take a short break. You can try again in …".
14. Given a tap 0.3 s after the card was made, then it isn't a pass: they get the question card.
15. Given two presses of Verify 1 s apart, then the second gets "One moment. Press again in a few seconds." and no new
    attempt is made.
16. Given an account 2 days old, when they tap the right emoji, then they get the question; when they answer "my cousin
    plays here, I like the builds" (decide `genuine` 0.95), then they pass and the log has the answer.
17. Given the question, when they answer "asdfgh" (`genuine` 0.05), then "That doesn't seem to answer…"; a second
    miss sends them to staff.
18. Given the question, when they answer "join discord.gg/abc", then it's a miss and `ctx.decide` isn't called.
19. Given a member who joined before `started_at`, when they press Verify, then they get the roles in one step with
    "Thanks for being here before verification started.", and `verification:verified` has `newHere: false`.
20. Given a member verified before who left and came back, when they press Verify, then one step, "Welcome back!"
21. Given a member with @Verified, when they press Verify, then "You're already verified. 👍" and nothing changes.
22. Given rules on, when a fresh member presses Verify, then the card shows the rules and "Tap the … to agree to the
    rules and get in."; passing sets `rules_at`.
23. Given the bot's role below @Verified, when someone passes, then they're told staff know, and /settings shows the
    "verified-role" problem.
24. Given Discord says slow down on `addRole`, then the role is queued and the card says it's on its way.
25. Given a step made 16 minutes ago, when they tap it, then "This check expired. Press Verify again."

**Staff**
26. Given a staff channel and an answer with `genuine` 0.5, then the person sees "Thanks! A staff member will check…",
    and a review card is posted with the question and answer; when Sam (no staff role) presses Approve, then "Only
    staff can do that."; when the owner presses Approve, then roles are given, the card turns green with "✅ … let
    them in", a ping is posted in #verify, `verification:verified` is emitted with `via: "staff"`, and a `core:timer` 5
    minutes later deletes the ping.
27. Given a review card, when staff press Deny with "Please read the rules first", then the card says so; when the
    person presses Verify, then "Staff couldn't let you in. They said “Please read the rules first.”"
28. Given two staff press Approve on the same card, then the second gets "… already let them in."
29. Given the person left before Approve, then "They left the server. If they come back, they'll get in with one tap.",
    and their next press is one step.
30. Given 14 waiting, when staff run `/verify pending` and press **Deny all 14** then **Deny all**, then all 14 are
    denied, their cards updated, and no pings posted.
31. Given `/verify lookup` on a verified member, when a staff member presses **Remove verification**, then their roles
    are taken and their next press is the full check; when someone without a staff role presses it, then "Only staff
    can do that."
32. Given setup's card opened by an admin who isn't the owner, with no staff roles set, when they press **Set up
    here**, then it works; when another member somehow presses that button, then it is refused.

**Raid mode**
33. Given Raid mode at 10, when 10 accounts under 30 days start verifying within 2 minutes, then core's raid mode
    starts, one alert is posted, and the 11th (an account 3 days old) answers the question and then waits for staff
    with no review card of its own; a 10-year-old account answers the question and passes.
34. Given Raid mode at 10, when 30 accounts over a year old start verifying within 2 minutes, then raid mode starts.
35. Given raid mode on, when 40 people start in a minute, then the log gets one summary line for that minute, not 40.
36. Given raid mode on, when 30 minutes pass with no new burst and `core:timer` fires, then it ends and "Raid mode
    ended by itself after 30 quiet minutes." is posted.
37. Given When raid mode is on = Pause, when staff run `/verify raid state:on`, then a press gets the paused message;
    after `/verify raid state:off`, presses work again, and 10 new accounts in the next hour don't restart it.
38. Given the Server Members intent, when 10 members join within a minute, then raid mode starts from joins; moderation
    starting it a moment later posts no second alert from verification.
39. Given moderation starts raid mode, then verification posts no alert, logs "Raid mode is on. Moderation started
    it…", and its checks are stricter until `raid:ended`.

**Games**
40. Given `GAME = "roblox"`, when a member enters "builderman", then one card shows builderman with a headshot, "On
    Roblox since March 2006." and three words; **Check** before saving gets "I don't see the words yet…"; with the words
    in the description, they're linked (proven) and verified.
41. Given an unknown name, then "There's no Roblox account called “…”"; given Roblox answers 429, then "Roblox is busy
    right now…" and no miss is counted.
42. Given the words card, when the member presses **I can't change my About**, then they wait for staff with "they say
    their Roblox account is builderman but couldn't prove it", and the link is stored with `proven` 0.
43. Given that Roblox id is linked to another member here, when the second member checks, then they go to staff with
    "This Roblox account is already linked to …".
44. Given a group required and a bind of ranks 100-255 to @Officer, when a member of rank 200 links, then they get
    @Verified and @Officer; at rank 50, @Verified only; not in the group, "You need to be in our Roblox group first…"
    with an **Open the group** link.
45. Given `GAME = "minecraft"`, when a member enters "Notch" (Java), then it is found, they tap the emoji, and the link
    is stored with `proven` 0; with Bedrock, no lookup is made; with Minecraft names = Staff confirm them, they go to
    staff.

**Budget, kicks, names**
46. Given the AI budget used up, when someone answers the question with a sensible sentence, then with staff review
    "When the checks aren't sure" they go to staff; with "Never", they pass on the code checks; the log notes it.
47. Given `KICKS`, Remove after 24h and joins, when someone joins and doesn't verify, then 24 hours later they're
    kicked with the reason "Verification: didn't verify within 24 hours"; someone who verified isn't.
48. Given `KICKS` without joins, when someone presses Verify and stops, then 24 hours later they're kicked; someone who
    never pressed isn't touched.
49. Given Check names on, when "Discord Support" presses Verify (decide `name` 0.9), then after the emoji they wait for
    staff with "their name looks like it pretends to be staff".
50. Given the default manifest, then it has `roles` and `members` and none of `channels`, `manageChannels`,
    `moderation` or `messages`; with `CHANNELS`, `channels` and `manageChannels` are added.

**To check on a real server before shipping**: whether members who haven't accepted Rules Screening can press the
button; whether a form opened from a private reply's button edits that reply on submit (if not, the submit answers
with a new private reply); whether Roblox accounts under 13 can save words in their About, and whether the filter
hides common words for them (if they can't, "I can't change my About" carries them).

## 14. Scope

**v1 must have**
- The panel, the Verified role gate (picking an existing role too, and the Unverified role option), the three
  challenges with emoji as default, the question judged by `ctx.decide`, account age, the name check, rules agreement,
  one tap for members from before setup and members coming back, the press cooldown.
- Setup: step 1 with its test, step 2's guided card with I've done it and the heads-up text, the staff channel, the
  intent line, the safety check, giving @Verified to members already here (with the intent).
- `CHANNELS`, off: Make #verify, Use this channel, keep-open and hide-picked with undo.
- Staff: review cards, approve and deny with a reason, `pending` with Deny all, `lookup` with its buttons, the log.
- Raid mode on core's shared state: from presses (new and any age) and joins, the three modes, the alert, raid
  batching of cards and log lines, `raid` command, `verification:verified` on the bus, the `verification:grant`
  listener, and `api.verifiedRole`.
- Roblox linking with profile words (one card, three words, the profile link, "I can't change my About"), one account
  per member, group required, rank binds, `update`; Minecraft names (Java looked up, Bedrock as typed) as claimed.
- `KICKS` and `NICKNAMES` switches, off.

**Later**
- A daily reminder of people waiting over 12 hours.
- A periodic Roblox rank re-sync for everyone (25 role changes a minute through the queue).
- Steam (its public profile summary takes the same words method), Bedrock and Java proof through a plugin on the
  server's own Minecraft server posting codes into a channel the bot hears (`hearBots`).
- A network denylist across the bot's own servers (one database already holds them all): denied in one, flagged in
  the others.
- Asking everyone to agree again when the rules change.
- Name-pattern raid signals (names alike, joining together), and a join-rate estimate without the intent from the
  member count sampled on presses.
- Discord's own account flags in the review card, once the platform exposes them.

**If v1 must be smaller**, cut in this order: Minecraft, rank binds and `update`, `CHANNELS`' hide-picked-channels
(keep Make #verify and keep-open), the name check, Deny all. Never cut: the Verified role default, setup's test, one
tap for existing members, account age with the question, staff review, raid mode from presses, the safety check.

## Review

Second author's pass, 2026-10-28. What changed and why:

- **Manage Roles only by default.** The original asked every server for Manage Channels (`channels` +
  `manageChannels`). Checked against `src/discord/install.ts` and `host.ts`: `channels` + `roles` already puts Manage
  Channels and Manage Threads on Discord's screen, and `manageChannels` adds nothing there; but without
  `manageChannels` a bot can't set @everyone's View Channel allow even on its own channel (`#checkRole` refuses
  @everyone, `unhideChannel` only lifts a deny), which #verify needs once @everyone's View Channels is off. So the
  choice is all channel powers or none. Per the fewest-permissions rule, channel setup is now a guided step in
  Discord's screens, and `CHANNELS` in config.ts turns on both flags for one-button setup. To make the guided step
  safe: the bot's Verified role is made with View Channels on (one less manual step), setup gives the role to whoever
  runs it as a test (catches role order at once), and a daily safety check notices "the server grows but nobody
  presses Verify", the classic broken-gate sign, without reading permissions.
- **Day one with members.** You can pick an existing role (servers moving from another bot), the panel tells returning
  members it's one tap, setup has heads-up text, the gate's start is when step 2 is done, and `verification:verified`
  carries `newHere` so welcome doesn't greet hundreds of regulars.
- **The emoji challenge, said honestly.** It stops press-the-button scripts, not scripts written for it, and a random
  tap passes one time in five. One miss now adds the question (was two).
- **Roblox.** "Is this you?" and the words are one card; three words instead of four; a link button to the profile;
  "I can't change my About" goes to staff as a claimed link instead of a dead end (younger players may be blocked
  from editing About, which is unconfirmed). The builderman date is March 2006 (checked against the API).
- **Minecraft Bedrock.** The GeyserMC lookup only finds players already in its cache (checked: a real gamertag came
  back "Unable to find user in our cache"), so it would turn real players away. Bedrock names are now taken as typed.
- **Raids.** On core v2's shared state and bus (`core.raid`, `raid:started`, `verification:verified`), dropping
  `verification_raid` and the `AFTER_PASS` hooks. Added an any-age line (bought old accounts), the hour of quiet after
  staff end it (matching moderation), and batching: no review card each and one log line a minute during a raid.
  Without the members intent, presses are the right signal: accounts that never press can't see the server.
- **Feasibility fixes.** `verification:rec:…:<user>:<caller>` was over 60 characters; staff buttons now all check
  `core.isStaff`, and only setup's carry the caller. `/verify member` became `/verify lookup`. A 3-second press
  cooldown. A pass costs one role action per role, under camel's 30 a minute per bot, so the README steers to one
  role. Costs use the $0.042 per million tokens price. The tickets help thread in #verify needed staff to see #verify,
  which the original's "Hide the verify channel after" took away; `CHANNELS` now lets staff roles see it.
- **Copy.** Rewrote the steps, the problems and the budget line in plain words; no colon joins.

**For the founder or lead to settle:**
1. **Default permissions.** I chose Manage Roles only, with `CHANNELS` opt-in. The cost is a two-minute guided step
   where the competition has a one-button setup, and admins praise that button most. If you'd rather have the button
   by default, flip `CHANNELS`: servers are then asked for Manage Channels and Manage Threads too.
2. **The `setup` collision.** Settled (seams.md): the platform passes the group and core v2 routes by it, so all three
   keep `setup`; the fallback where names must be unique is `verify-setup`.
3. **Platform asks** (small): let a bot set @everyone's allow on a channel it made (then `channels` alone would do and
   the bot couldn't touch other channels), and expose Discord's member and account flags on `fetchMember`.
4. **Welcome's seam.** Settled: welcome listens for `verification:verified` (and skips `newHere: false`), and its
   button is `verification:go`.

**Seams pass** ([seams.md](seams.md), 2026-10-28): the event is `verification:verified` (named for its module, as
every event is) and raid events are `raid:started` / `raid:ended`; #verify lets members write in threads but not make
them, so the help ticket works; **I need help** is tickets' own button; welcome's rules replace the Rules text when
welcome is in the bot, and agreeing stays here; accepted applications arrive as the `verification:grant` request,
not a `grant()` call; §12 says moderation's channel locking is opt-in; an `api` with `verifiedRole(guild)`.
