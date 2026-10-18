# Guides only read_guide gives

Sections here are guide text no prompt includes; src/api/guides.ts says which topic each belongs to.

## Messages

- A bot hears ordinary messages only with a `message` handler; slash commands, buttons and forms come without one.
- In a channel it is added to (and its threads) it gets **every** message, not just those for it. A bot that should
  answer only when addressed starts with `if (!event.message.mentionsBot) return;` (`mentionsBot` is true for its
  mention, its name or prefix, a reply to it, and a DM). Answering everything (a filter, a counter, XP, a chat bot for
  the whole channel) is the exception: say why in `NOTES.md`; one that answers skips `event.message.forOtherBot`.
- Other bots' messages (and webhooks') arrive only with `hearBots: true` in the manifest (`"camel"`: camel bots'
  only), with `event.message.fromBot` set (`camelBot`, the camel bot's id; `depth`); never the bot's own. Use it for
  bots that work together (a game master and a dice bot) or react to another app's posts; skip what it shouldn't
  answer (`if (event.message.fromBot && !event.message.mentionsBot) return;`). Camel stops loops itself: no bot's
  message of depth 3 or more is delivered (a person, A, B, A: B doesn't hear A's last), and past 20 bots' messages a
  minute in a channel or 6 from one bot to another, bots' messages there pause 5 minutes (a line in the bot's logs).
  Each is an event on the bot's budget. Preview one with `as: "pip"` (another camel bot; `depth`): outcome
  `not_delivered` when live wouldn't deliver it.
- A voice message's `content` is "" with one `voice` attachment.
- **All channels**: a server's staff (Manage Server) can add a bot to every channel of their server instead of some
  (a moderation bot, a logger): every channel and thread its app can view there, voice channels' text chat too, and
  channels made later. Private channels its app can't view stay unheard, as always. It reads every message there, and
  any AI it uses on them counts toward its daily AI budget, so a bot in all channels answers only what it must
  (`mentionsBot`, `forOtherBot`). Only when the person asks: on its own app, `add_all_channels` (they approve a card);
  on the camel app, `request_install` with `allChannels` (Discord's screen, where they pick the server and any channel);
  or on the bot's page (Add to Discord, All channels), or `/camel add bot:<name> all_channels:True` in the server. It
  replaces the bot's channels there; channels added later change nothing. Back to some channels: `uninstall` with
  `channel` "all" (it leaves the server), then add the channels.
- In `preview`, a message is one in its channel, addressing the bot when it starts with its name ("mochi, roll") or
  `replyTo` one of its messages. Preview one that isn't for the bot too, and see it stay quiet.

## Limits

Before telling someone a bot can't do something, check `read_sdk_reference`: what bots can do grows every week. Discord
lets bots do nearly anything a moderator can, so most gaps are camel-bots', not Discord's: say "camel-bots can't do that
yet", offer the nearest thing it can, and send `report_issue` (feedback) when they want it. Never say Discord forbids it.

camel-bots' own limits (Discord allows these):
- No music or sound files in voice: a bot can't play audio there. It can listen (`listen`) and talk in a synthetic
  voice (`speak`: a voice character, a game host, an announcer), and transcribe voice messages (`ctx.transcribe`).
- No emojis or stickers to make; no presence from code (the camel app's status is shared; an own app's is
  `update_app_profile`'s: no rotating status). No user installs (a bot in people's own DMs and other servers), no web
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

## Listening in voice

A bot can join a voice channel and hear what people say, as text: `listen: true` with a `speech` handler (both or
neither; its servers are asked for Connect). With `speak: true` too it talks there in a synthetic voice (Speak): a
voice character, a game host, an announcer. It plays no music or sound files.

- `ctx.voice.join(channelId, options?)` joins a voice channel in its servers; camel posts in the channel's chat that
  it is transcribing (always; code can't change it). `ctx.voice.leave(guild?)` leaves; `ctx.voice.list()` says which
  calls it is in (one per server, any number of servers). Building one: `read_guide` voice-bots first (what to ask,
  /join and /leave, testing). Joining another channel in the same server moves it. It throws, saying why, when the
  id isn't a voice channel in its servers, its app lacks Connect there, or another camel bot is in voice (camel app:
  one per server): catch it and reply with the message.
- Join options: `voice` (leave it out: the bot's Voice setting, the person's pick in Settings, or update_bot's), `style` (how it
  speaks: "Warm, slow, a pirate's accent"), `bargeIn: false` (it talks on when someone speaks: announcers; by default
  someone talking stops it), `pauseMs` (the pause that ends what someone said: 800 by default; 1200 for people who
  think aloud, 500 for quick games), `language`, `vocabulary` (names and words to hear right: players, places),
  `only` (members or role ids it hears: a host's players), `ignore` (members never transcribed).
- `speech` events: `event.text`, `event.user` (`name` "" when Discord didn't say), `event.addressed`,
  `event.seconds`, `event.language`, `event.channel` (the voice channel). Other bots' speech never arrives.
- **Addressed**: the bot's name (or the first word of a longer one) or a manifest `wakeWords` entry, said as a whole
  word, or a follow-up: the same person within `followUpSeconds` (15 by default) of the bot answering them aloud, so a
  conversation goes on without the name each time. A bot that answers should answer only `event.addressed`, or it
  talks over everyone. Give it `wakeWords` when its name is hard to say ("Mochi" for "MochiBot 3000"). With
  `speechEvents: "addressed"` only addressed speech comes as events (fewer runs); a transcriber or note taker keeps
  the default, every line.
- With `speak: true`, reply as usual: `ctx.reply` to a speech event is said aloud and written in the voice chat
  (`voiceReplies`: `"both"` by default, `"speak"` or `"text"`). Only the words are said (no markdown, links or code;
  mentions as names), and only the first sentences, about 400 characters: write one or two short spoken sentences.
- `ctx.voice.converse(event, { agent? })` is a voice character in one line: what is addressed goes to the bot's
  agent (one conversation per call), whose answer is spoken as it is written: it starts talking sooner than ctx.ai
  then ctx.reply. Its agent's instructions are its persona: who it is, and "one or two short spoken sentences, no
  lists or markdown".
- `ctx.voice.say(text, { style?, interrupt? })` speaks without writing: something unasked (a round starting, a
  timer), or cutting itself off (`interrupt: true`); `ctx.voice.stop()` stops it.
- Previews: kind `speech` with `content` (what was said; `as`: who); `addressed` is worked out as live (no
  follow-ups). Nothing joins voice from the test channel, and `say` shows the words it would speak. `preview_call`
  plays a whole call (lines by you, alex, sam; follow-ups as live) and returns its timeline: use it before saving.
- camel leaves by itself: no one else in the channel for a minute, 30 minutes of silence, 4 hours, the AI budget used
  up, or someone disconnecting it; the bot's logs and the voice chat say which. Hearing costs about $0.0045 a minute of speech (silence is
  free); talking about $0.015 a minute spoken, from the same budget.

## Voice bots: characters, hosts, announcers

- Ask once, in one `ask_user` when the request doesn't say: which voice channel (or the caller's), the name it answers
  to (its name, `wakeWords`), and whether it answers aloud (`speak`), in the voice chat only, or just listens.
- Always give it `/join` and `/leave`: nobody can drag a bot into a call. `/join`'s `channel` option is optional,
  `channelTypes: ["voice"]`; `ctx.voice.join()` without one joins the caller's channel. Tell them camel posts in the
  voice chat that it is transcribing (always), and leaves by itself, saying why there.
- Test: preview `/join` (`channel: lounge`, or none), then `speech` lines with and without its name. After
  publishing: `/join` from a voice channel. A server that added it before it listened grants Connect (its page: Grant).

A voice character (the shape for "a bot I can talk to in voice"):

```ts
export const manifest = {
  listen: true, speak: true, wakeWords: ["mochi"], speechEvents: "addressed",
  agents: { mochi: { instructions: "You are Mochi, a cheerful cat who loves fish. You are talking in a Discord voice call: answer in one or two short spoken sentences, no lists or markdown." } },
  commands: [
    { name: "join", description: "Join your voice channel, or the one you pick", options: [{ name: "channel", type: "channel", channelTypes: ["voice"], description: "A voice channel" }] },
    { name: "leave", description: "Leave voice" },
  ],
} satisfies Manifest;
export default {
  async command(event, ctx) {
    if (event.name === "leave") return ctx.reply((await ctx.voice.leave()).left ? "Bye!" : "I'm not in voice.");
    try {
      await ctx.voice.join(event.options.channel ? String(event.options.channel) : undefined, { voice: "coral", style: "Playful and warm, a little purr in it." });
      await ctx.reply("Joined! Say “Mochi” to talk to me.");
    } catch (error) { await ctx.reply(`I can't join: ${(error as Error).message}`); }
  },
  speech: (event, ctx) => ctx.voice.converse(event),
} satisfies Bot;
```

Other voice bots, the same way:

- **Transcriber or moderator**: `listen` only (no `speak`), every line (`speechEvents` left out): write each to
  `ctx.sql` (who, text, `event.at`); a `/notes` command summarizes the call with `ctx.ai`; a moderator matches its
  word list and acts in text (`ctx.reply` in the voice chat, a timeout with `moderation`). Speech is text after a
  pause, not live: it can't cut anyone off mid-word.
- **Game host** (trivia, word games): `speak: true`, `only` set to the players who joined (by `/play`), `vocabulary`
  with the answers' hard words, `pauseMs: 600`. Keep the round in `ctx.sql`; in `speech`, check `event.text` against
  the answer (any player, addressed or not) and announce with `ctx.voice.say`; `ctx.schedule.at` ends a round on time.
- A text-to-speech bot in the call can read `ctx.reply`'s messages aloud; many skip other bots' messages until their
  settings allow it: tell the person.
- **Announcer** (welcomes, timers, raid calls, no listening needed beyond the join): `speak: true`, `bargeIn: false`,
  `ctx.voice.say` from a `schedule` or `command` handler; its `speech` handler can stay empty (it still needs one).
