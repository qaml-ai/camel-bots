# Guides only read_guide gives

Sections here are guide text no prompt includes; src/api/guides.ts says which topic each belongs to.

## Messages

- A bot hears ordinary messages only with a `message` handler; slash commands, buttons and forms come without one.
- In its channels (and their threads) it gets **every** message, not just those for it. A bot that should answer only
  when addressed sets `messageEvents: "addressed"`: only those come (`mentionsBot`: its mention, name or prefix, a
  reply to it, a DM), and the rest cost nothing. Answering everything (a filter, a counter, XP, a chat bot for the
  whole channel) is the exception: say why in `NOTES.md`; one that answers skips `event.message.forOtherBot`.
- Other bots' messages (and webhooks') arrive only with `hearBots: true` in the manifest (`"camel"`: camel bots'
  only), with `event.message.fromBot` set (`camelBot`, the camel bot's id; `depth`); never the bot's own. Use it for
  bots that work together (a game master and a dice bot) or react to another app's posts; skip what it shouldn't
  answer (`if (event.message.fromBot && !event.message.mentionsBot) return;`). Camel stops loops itself: no bot's
  message of depth 3 or more is delivered (a person, A, B, A: B doesn't hear A's last), and past 20 bots' messages a
  minute in a channel or 6 from one bot to another, bots' messages there pause 5 minutes (a line in the bot's logs).
  Each is an event on the bot's budget. Preview: `kind: "message", content: "hello", as: "pip"` (another camel bot;
  `depth`); outcome `not_delivered` if live wouldn't deliver it.
- A voice message's `content` is "" with one `voice` attachment.
- **DMs with the camel app** (one chat: camel-builder and every camel bot): people's DMs reach a bot only with
  `dmChat: true` (needs a message handler). They talk to one at a time, camel-builder until they press **Talk to
  mochi** on its newest DM message or **Chat in DMs** on its server message; a reply to its message reaches it
  once. A DM camel holds to ask who it's for arrives later than written. Set it for one-to-one chat, not reminders.
  Each DM message starts with `-# mochi` (no dmChat: `· can't read replies`): content cut to fit with "…", a layout has
  one component less; camel's button takes a row (use 4). Bots that answered DMs in the 30 days before dmChat came
  have it on until set. Own app: none of this.
- On an own app without Message Content, a preview message not mentioning the bot arrives blank.
- **All channels**: every channel and thread its app can view in a server, voice channels' text chat and channels
  made later too; ones its role can't view stay unheard. It reads every message there (AI on them costs its budget),
  so it answers only what it must (`messageEvents`, `forOtherBot`). **An own-app bot starts in
  All channels in each server that adds its app** (its invite link) unless it has channels there, so it works there
  with no setup; channels picked there replace that. Else only when the person asks (a moderation bot, a logger;
  Manage Server): own app, `add_all_channels` (they approve a card); camel app, `request_install` with `allChannels`;
  or the bot's page, or `/camel add bot:<name> all_channels:True`. It replaces the bot's channels there; channels
  added later change nothing. Back to some channels: `uninstall` with `channel` "all" (it leaves the server, an own
  app's until its app is added again), then add the channels.
- In `preview`, a message is one in its channel, addressing the bot when it starts with its name ("mochi, roll") or
  `replyTo` one of its messages. Preview one not for it too, and see it stay quiet.

## Previews

Send only fields for the event you are testing. A preview runs the handler and records its actions; it does not
open a Discord screen. Read the bot's manifest and previous preview actions for names and ids.

- Message: `{kind: "message", content: "hello"}`. A message not for the bot still needs ordinary text, not an empty
  string. A file-only message needs `attachments`. Another bot: `as: "pip"`, only with `kind: "message"` and hearBots.
- Command: `{kind: "command", command: "settings", options: {role: "Moderator"}}`. Use the manifest name without `/`.
  Omit `as` to run as the owner; Alex and Sam have no permissions, so use them only for member paths or permission checks.
- Button/select: `{kind: "interaction", customId: "ticket:open", messageId: "<id from actions>"}`; selects also need
  `values`. Copy the customId and message id from the previous actions. Omit `fields`, `selected`, `checked`, `modal`.
- Command form: `{kind: "interaction", customId: "apply", fields: {reason: "test"}}`. Submit required text values in
  `fields`, select arrays in `selected`, booleans in `checked`, using the manifest's field ids. Never send empty maps
  to see a form open. A button's form also needs `modal` (manifest name), and its button's customId and messageId.
- Test-server names: people `you`, `alex`, `sam`; roles `Moderator`, `Member`, or roles the bot made; channels `try`,
  `general`. Use these names or Discord ids in options/selects, never invented roles like Staff.
- Schedule: use a name listed by `preview_transcript`; first run the code that sets a dynamic alarm. An alarm fires
  once, so set it again before testing it again. Say when you fired one by hand.
- A refusal says which input is missing: correct it before trying again; never repeat the same invalid call.

## Deciding with ctx.decide: moderation, classifying, routing

Any decision with a typed answer (moderate, classify, route, triage, score) is `ctx.decide`, not `ctx.ai`: about 0.3 s,
a fraction of a cent, calibrated probabilities instead of free text a model can make up. Ask all of a message's
questions in one call and act on thresholds; use `ctx.ai` only when someone needs an explanation written.

The shapes exactly (types `Questions`, `DecisionAnswer`, `DecisionResult` in `read_sdk_reference`):

```ts
// One state: up to 32 questions by id. A state is text or JSON, 64,000 characters at most.
ctx.decide({ state: "text or JSON", questions: {
  spam: { type: "noul", instructions: "It is spam.", criteria: { true: "ads, scams", false: "normal chat" } }, // criteria optional
  topic: { type: "choice", instructions: "Its topic.", criteria: { billing: "payments", bug: "", other: "" } }, // 2-255 options
  urgency: { type: "score", instructions: "How urgent.", criteria: ["low", "medium", "high"] }, // 2-10 levels, lowest first
} });
// → { answers: {
//   spam: { type: "noul", noul: 0.97 },  // the probability it is true
//   topic: { type: "choice", choice: "bug", confidence: 0.8, probabilities: { billing: 0.1, bug: 0.8, other: 0.1 } },
//   urgency: { type: "score", score: 1.4, confidence: 0.6, probabilities: [0.1, 0.4, 0.5] } } } // score: expected level, 0 = first
// Up to 100 states, answered in parallel, in order; one failing doesn't fail the others (and isn't billed):
ctx.decide({ items: [{ state: "first", questions: RULES }, { state: "second", questions: RULES }] });
// → { results: [{ answers: { … as above } }, { error: { message: "…" } }] }
```

- A moderation bot starts from the `moderation` template (`use_template`), and changes its rules to fit.
- Thresholds (delete above 0.9, flag 0.5 to 0.9) are a start: a preview's logs show each answer's probabilities
  (`camel: ctx.decide …`), so try clean and bad messages and tune them; make them a setting when the person asks.
- `{ items }` is for a backlog (`fetchMessages`): check each result's `error` before its `answers`.
- `choice` routes (a ticket's team, a question's topic); `score` rates (urgency, quality). Same budget as `ctx.ai`.

## Limits

Before telling someone a bot can't do something, check `read_sdk_reference`: what bots can do grows every week. Discord
lets bots do nearly anything a moderator can, so most gaps are camel-bots', not Discord's: say "camel-bots can't do that
yet", offer the nearest thing it can, and send `report_issue` (feedback) when they want it. Never say Discord forbids it.

camel-bots' own limits (Discord allows these):
- No music or sound files in voice: a bot can't play audio there, nor say set words. It can join a call to listen
  (`listen`: transcripts, a note taker), talk with people through a realtime voice model as its persona (`speak`: a
  voice character, a companion, a game host), and transcribe voice messages (`ctx.transcribe`).
- No emojis or stickers to make; no presence from code (the camel app's status is shared; an own app's is
  `update_app_profile`'s: no rotating status). User installs only on own apps (`userInstall`, answering only), no web
  dashboards. A file's link lasts about a day: keep what matters as text.
- `listMembers` and member joins need `members: true`, which the camel app has only while Discord allows: count with
  `getServer` instead.

Asked for one of these, answer once, in two lines: camel-bots can't do it yet, and the nearest thing it can, built if
they want it. Asked again, don't explain again: offer `report_issue` (feedback) so the team counts it.
- Music or voice: a `/play` that posts the song's link (YouTube, Spotify) with buttons, a queue and now-playing kept in
  `ctx.sql`; voice time from the `voice` handler; or a voice character that talks in the call (`read_guide` voice).

Discord's own (say so): 25 options a command and 25 choices an option; 2,000 characters a message; 5 rows of components;
bulk deletes only of messages under 14 days old; no action on the server's owner or anyone whose role is above the bot's;
a DM fails when the member turned DMs off.

Often wrongly refused, but possible: deleting anyone's messages and purges (`messages: true`), DMs to members (`dm`), a
button opening a form (`modal`), reaction roles, nicknames and timeouts, member counts, boosts and the server's info
(`getServer`), member lists and joins (`members: true`), avatars (`user.avatar`), invite tracking (`invites`), the audit
log and anti-nuke (`audit`), voice joins and leaves (`voice`), categories and voice channels, up to 100 commands in
groups, private channels and threads (tickets), reading history, a bot's own name, picture and banner in its servers
(`set_bot_profile`) and an own app's (`set_app_pictures`).

## Server, voice, boosts, invites and the audit log

- `ctx.discord.getServer(g?)`: name, icon, owner, `members`, `online`, `boosts`, `level`; needs nothing.
  `listMembers(g?, { limit: 1000, after })` pages members: `members: true` (Server Members; it throws without it).
- `members: true` needs no `member` handler (it unlocks `listMembers` too).
- `voice: true` and a `voice` handler: `event.action` join, leave or move, `event.channel` (null on a leave),
  `event.from`. For voice time, a join for someone already in voice is nothing new (it can repeat after a restart).
- `boosts: true` and a `boost` handler, from Discord's boost message (the server's system channel must post them):
  `event.boost.count`, `event.boost.level`; `ctx.reply` answers that message. Discord sends no boost removals.
- `invites: true` (Manage Server): `listInvites(g?)` gives code, inviter, uses. Who invited a joiner (`members`): list
  the invites on the join and compare uses with what you stored; the one that went up.
- `audit: true` (View Audit Log): an `audit` handler (`event.entry.action`: channelDelete, roleDelete, ban, kick,
  webhookCreate, …; `entry.user` who did it, `entry.target` what) and `fetchAuditLog(g?, { action, user, limit })`.
  Anti-nuke: count deletes and bans per `entry.user` in a minute, then act (`moderation`, `roles`). camel bots' own
  actions show the camel app as the user.
- `createChannel({ type: "category" | "voice" | "stage" | "announcement" | "forum" })` (text by default; `category: id`
  puts it under one).
- Previews: kinds `voice` (`action` join, leave or move), `boost` and `audit` (`auditAction`; `as`: who).

## Adding people to servers

- A bot under its own app can add people to its servers once they allow it (`joinServers: true`): a "join our
  server" button, a verification gate that adds the verified to a second server, a hub that adds members to a
  partner server. Never on the camel app: offer an own app (`request_bot_token`).
- It needs the app's client secret and camel's redirect, as one-screen Add to Discord does (`request_client_secret`;
  the redirect the card names). Without them `authorizeLink` throws saying which is missing.
- `const { url } = await ctx.discord.authorizeLink({ data: guild })` gives a link to Discord's screen (30 minutes):
  send it in a link button (`url`); a `userInstall` command may send it anywhere. When they allow it, the bot's `authorized` handler runs with `event.user` and
  `event.data`; no `ctx.reply` there: DM them or post in one of its channels.
- `await ctx.discord.addToServer(guild, userId, { roles })` adds them (`added` false: they were in already), only to a
  server the bot is in, and only someone who authorized this bot. 10 a minute; past 50 in 10 minutes camel stops it
  for 30 minutes (its limit against pulling people in en masse). Their authorization lasts while they use it (30 days
  unused, it goes): when it throws that they removed it or never gave it, send a new link.
- Only people who chose to, into servers they were told about: the button says which server. Never mass-add a member
  list, never re-add people who left. Preview: kind `authorized` (`content`: the data, `as`: who); addToServer is
  recorded there, never done.

## Tickets

- A channel or thread the bot made is its own, like one it is added to: every message there (and in its threads)
  reaches its `message` handler. That is how a ticket reads plain messages.
- Make a ticket one way, once: a private channel (`createChannel`) or a private thread (`createThread`); both hear
  everything. Don't switch between them.

## Forms from selects

- A select (`select`, `userSelect`, `roleSelect`, `channelSelect`) takes `modal: "<name>"` as a button does: choosing
  opens the form, and its submit is an interaction with the select's `customId`, the form's fields, and `values` (what
  was chosen). The customId, the form's name and the longest choice fit in about 90 characters.
- Preview it as an interaction with `customId`, `modal`, `values` and `fields`.

## Chat in DMs

- A bot with `dmChat: true` gets a **Chat in DMs** button on its server messages that start a chat (its greeting, a
  scene, a help panel) unless the person says not to: `{ type: "button", dm: true }` in a row (`label` "Chat in DMs"
  and `customId` "dm" when left out; keep that label unless asked; never a url or modal). A click opens the person's
  DM with the camel app talking to the bot and tells them "Check your DMs". Then it is an interaction with
  `dmOpened: true`: greet them in the DM, picking up what they were doing, with `ctx.discord.dm(event.user.id, …)`
  (no `messages: true` needed for them; `ctx.reply` answers in the server). No handler needed for the button to work.
  DMs closed: camel tells them how to open them; the bot gets nothing. On an own app it is a plain button (a warning
  in the logs). Preview a click with its `customId` and the `messageId` the preview showed it on: it has `dmOpened`.

## User installs

- On its own app, a command with `userInstall: true` can be added to people's own accounts ("Add to my apps" on the
  app's profile or its install link): they use it in any server, even one the app isn't in, and in DMs and group DMs.
  camel turns the app's user install on when a release has one (a Custom URL install link stays the owner's).
- Run that way, `event.context` is "user" (and on a click of a button on its answer): the bot can only answer it,
  with `ctx.reply`, or edit or delete the message its button is on. Every other `ctx.discord` call is refused: its app
  isn't there. Make such commands self-contained (a lookup, a game, a card, an AI answer); `event.guild` may be a
  server the bot isn't in. Where the app is installed, the same command runs as any other, with no `context`.
- Not with `requires` (no member permissions to check there). The camel app's commands are never user-installed:
  someone who wants it needs the bot on its own app (`request_bot_token`). Previews run it as an ordinary command.

## DMs with camelBot

- One DM chat holds you and every camel bot; people talk to one at a time. Chatting in DMs needs a bot's `dmChat`, not
  a server. In their DM with camelBot people reach a bot by **Try it here** (camelBot's card after you publish it
  there), **Talk to mochi** on one of its DM messages, or a reply to one of its messages; they find it by a Chat in DMs
  button on a server message, or when it DMs them. Never say it needs a server for that.
- You get only what is sent to you in that DM: never what bots send or get, so you can't see their chats. A DM's
  `<dm>` block says how it came, who they talk to or just left, which bot wrote last, and whose each bot is (names are
  unique only per person). When a message plainly continues a bot's chat, say so in a sentence and point them to
  **Talk to mochi** on its message; you can't switch them or add buttons.

## Talking in voice

A bot can join a voice channel: `listen: true` (its servers are asked for Connect). Alone it is muted and transcribes:
what people say comes to its `speech` handler as text (a note taker, a moderator). With `speak: true` too (Speak) it
talks with the people there: the call is realtime, a voice model that hears the call and answers aloud itself, as the
bot's persona. The code brings it in and out of calls and shapes who it is; it never writes what the bot says. It
plays no music or sound files.

- Talking (`speak`), its persona: its name and description, its **first agent's instructions**, and the join's `style`. Write the agent's
  instructions as who it is and how it talks ("You are Mochi, a cheerful cat who loves fish. Short, playful answers.").
  For anything beyond talk (facts, the web, its data, its tools) the model asks that agent (one conversation per
  server's call, key `voice-<server>`) and says the answer in its own words. Without an agent it only talks.
- **It joins by itself** with `autoJoin: true` (give it to every bot that talks) or voice channel ids: it joins the
  voice channel a person enters, and leaves once nobody else is there. Left out, only its code joins. It never moves
  from a channel it is in, and waits 10 minutes after `/leave` or being disconnected.
- `ctx.voice.join(channelId, options?)` joins a voice channel in its servers; camel posts in the channel's chat that it
  is listening and may speak (always; code can't change it). `ctx.voice.leave(guild?)` leaves; `ctx.voice.list()` says
  which calls it is in (one per server, any number of servers); `ctx.voice.channelOf(user, guild?)` which voice
  channel someone is in (null: none); `ctx.voice.join()` without a channel joins the event's person's. Joining another channel in the same server moves it.
  It throws, saying why, when the id isn't a voice channel in its servers, its app lacks Connect (or Speak) there, or
  another camel bot is in voice (camel app: one per server): catch it and reply with the message.
- Join options: `voice` (leave it out: the bot's Voice setting, the person's pick in Settings, or update_bot's), `style`
  (how it speaks: "Warm, slow, a pirate's accent"), `bargeIn: false` (it talks on when someone speaks), `pauseMs` (the
  pause that ends what someone said), `language`, `vocabulary` (names and words to hear right), `only` (whose speech
  comes as `speech` events), `ignore` (members never heard).
- Who it answers (talking): in a group call it answers what is said to it and stays quiet while people talk to each other. With
  `wakeWords` it answers only turns that name it (its name or a wake word) or come from someone already talking with
  it: give them when its name is hard to say.
- A `speech` handler gets transcripts (needed without `speak`, optional with it): `event.text`, `event.user` (`name`
  "" when Discord didn't say), `event.addressed` (its name or a wake word, or someone talking with it), `event.seconds`,
  `event.language`, `event.channel` (the voice channel). Use them for notes, a game's score, moderation, in text
  (`ctx.reply` writes in the voice chat, never spoken). Talking, the model answered already. Other bots' speech never
  arrives.
- Gone with realtime voice (check refuses them, saying so): `ctx.voice.say`, `ctx.voice.converse`, a spoken
  `ctx.reply`, and the manifest's `voiceReplies`, `speechEvents` and `followUpSeconds`.
  `ctx.voice.stop()` cuts off what it is saying.
- Previews: kind `speech` (`content`, `as`) runs the speech handler on a transcript. To hear the bot, the person
  starts a live voice test in the test channel.
- camel leaves by itself: no one else in the channel for a minute, 30 minutes of silence, 4 hours, the AI budget used
  up, or someone disconnecting it; the bot's logs and the voice chat say which. Talking is paid from its AI budget.

- For a character voice or another realtime provider, `read_guide` voice-character.

## Voice characters

- Character voices: set `manifest.voiceCharacter: { provider: "elevenlabs", id: "<voice_id>", name: "<library name>", previewUrl: "<public HTTPS preview>" }`.
  Providers: `openai` (default), `gemini`, `grok`, `elevenlabs`. The ID is the provider's native voice: an ElevenLabs
  library `voice_id`, a Grok/xAI name (for example `ara`), a Gemini name (`Kore`), or an OpenAI name (`marin`).
  For “a cute cartoon cat voice”, use ElevenLabs with a real library ID; persona/style alone does not select that voice.
  `ctx.voice.join(channel, { voice: { provider, id, name, previewUrl, publicOwnerId } })` overrides the manifest for that call.
  Otherwise the manifest wins over Settings → Voice. With neither, the existing voice names and OpenAI default apply.
  Live browser tests use the saved manifest; Discord uses the released manifest. Changes apply on the next call.
- Never write a voice ID from memory. Always call `search_voices` (query, provider defaulting to elevenlabs,
  optional category) and use an ID it returned. Show 2–3 options with preview links, or pick the best match if asked
  to choose. Save its `name`, `previewUrl` and `publicOwnerId` when present, alongside provider and id.
  camelRun holds the provider key; never request it. Fixed catalogs reject unknown IDs. ElevenLabs search cannot prove
  account access: check/save warn. Try a live voice test before publishing.

## Voice bots: characters, hosts, companions

- Ask once, in one `ask_user` when the request doesn't say: who it is (its persona: the agent's instructions), the name
  it answers to (its name, `wakeWords`), whether it talks (`speak`) or just listens, and whether it should join any
  voice channel by itself (`autoJoin: true`, the default you write for one that talks) or only some (`autoJoin: [ids]`) or only on `/join`.
- With `autoJoin` it joins by itself: tell them to just join a voice channel. `/join` and `/leave` are optional extras
  (give them by default; a bot that only listens needs `/join`, or `autoJoin: true`): `/join`'s `channel` option is
  optional, `channelTypes: ["voice"]`; `ctx.voice.join()` without one joins the caller's channel. Tell them camel posts
  in the voice chat that it is listening (always), and leaves by itself, saying why there.
- Test: preview `/join` (`channel: lounge`, or none); tell the person to start a live voice test in the test channel
  to talk with it. After publishing: join a voice channel in the server (or `/join`). A server that added it before it
  listened (or talked) grants Connect (or Speak) (its page: Grant).

A voice character (the shape for "a bot I can talk to in voice"):

```ts
export const manifest = {
  listen: true, speak: true, autoJoin: true, wakeWords: ["mochi"],
  agents: { mochi: { instructions: "You are Mochi, a cheerful cat who loves fish. You talk in Discord voice calls: short, playful spoken answers." } },
  commands: [
    { name: "join", description: "Join your voice channel, or the one you pick", options: [{ name: "channel", type: "channel", channelTypes: ["voice"], description: "A voice channel" }] },
    { name: "leave", description: "Leave voice" },
  ],
} satisfies Manifest;
export default {
  async command(event, ctx) {
    if (event.name === "leave") return ctx.reply((await ctx.voice.leave()).left ? "Bye!" : "I'm not in voice.");
    try {
      await ctx.voice.join(event.options.channel ? String(event.options.channel) : undefined, { style: "Playful and warm, a little purr in it." });
      await ctx.reply("Joined! Say “Mochi” to talk to me. (I also join by myself when you come into a voice channel.)");
    } catch (error) { await ctx.reply(`I can't join: ${(error as Error).message}`); }
  },
} satisfies Bot;
```

Other voice bots, the same way:

- **Note taker or moderator**: `listen` only (no `speak`): muted, it never talks. Its `speech` handler writes each
  transcript to `ctx.sql` (who, text, `event.at`); a `/notes` command summarizes the call with `ctx.ai`. A moderator
  matches its word list in `speech` and acts in text (`ctx.reply` in the voice chat, a timeout with `moderation`).
- **Game host** (trivia, word games): `speak: true`; its agent's instructions run the game aloud; its tools (or `ctx.sql` through
  them) keep the score, so the model asks the agent to record answers. `vocabulary` with the answers' hard words.
- Can't: say set words at set times (an announcer, a timer read aloud): post in the voice chat instead.

## Templates: bots made of modules

- A bot made from templates is `bot.ts` composing modules (`compose([moderation, leveling, custom])`, from
  `lib/core/index.ts`), each `lib/<id>/` with an `index.ts` that default-exports `defineModule({ id, title, manifest,
  settings, migrations, message, command, interaction, ... })`. `NOTES.md` lists them; a module's `README.md` says what
  to change where (read it first); `lib/core/README.md` is the API they are written against.
- A `message` goes through the modules in compose's order until one returns `STOP` (it deleted the message: later
  modules must not see it). A command goes to the module that declares it, by group and name (`event.group`): a
  preview names a grouped command alone (`command: "rank"`, not "level rank") unless two groups have one of that name
  ("verify setup"). Buttons go by customId prefix (`<id>:`).
- What the person asked for that a module does otherwise (a message's words, a number, a role that earns more) is
  changed in that module: its `settings.ts` defaults, then its code. Keep its files and names; staff change settings
  per server in `/settings`, so a default is what every server starts with.
- What no template does is a module of its own, last in `compose([...])`: `defineModule({ id: "custom", ... })` in
  bot.ts, or `lib/<custom>/index.ts`. Its customIds start `<id>:`, its tables `<id>_`, its commands sit in their own
  `group`; it answers only what is for it (`forOtherBot`, `mentionsBot`).
- Handlers get `(event, ctx, core)`. `await core.settings(guild)` is the module's settings in a server, with defaults
  (one query an event); `core.post({ guild, channel, purpose }, message)` sends to a channel a server chose (never
  throws; refusals show in `/settings`); `core.timers.set({ guild, kind, key, when })` acts later (never
  `ctx.schedule`); `core.queue.add(guild, kind, items, lane)` acts on many members within the rate caps (a `job`
  handler); `core.isStaff(guild, user)` checks a staff button (with `staff: true` on the module);
  `core.cooldown(guild, user, name, ms)` is 0 when they may go. Modules never import each other: they tell each other
  with `core.emit(name, data)` and `on: { name: handler }`, and read each other with `core.module(id)`.
- Tables come from `migrations`, run once each in order: never edit one that ran, add an `alter table`. Each table's
  key starts with `guild_id`: one database serves every server.
- `lib/core/` is rarely changed: every module relies on it, and its functions keep their shapes.
