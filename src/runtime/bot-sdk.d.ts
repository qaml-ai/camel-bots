// The types a bot is written against: `import type { Bot, Manifest } from "camel-bots"`. `check` typechecks a bot's
// draft with them (src/runtime/typecheck.ts), and the builder agent reads them with its read_sdk_reference tool. Their
// shapes are src/types.ts's as a bot sees them (tests/bot-sdk.test.ts keeps the two in step); ctx is what
// src/runtime/prelude.js builds.

declare module "camel-bots" {
  export type Snowflake = string;

  interface EventBase {
    /** The bot's id. */
    bot: string;
    /** The server, or null in a DM. */
    guild: Snowflake | null;
    channel: Snowflake;
    /**
     * Who did it: their id, display name and avatar (a PNG URL on Discord's CDN, their server avatar first; absent only on
     * a reaction's removal): an embed's `thumbnail: { url: event.user.avatar }`, a layout's thumbnail, or ctx.ai's images.
     * `serverTag`: the server tag their profile shows (Discord's "primary guild"), when they show one.
     */
    user: { id: Snowflake; name: string; avatar?: string; serverTag?: ServerTag };
    /** When, in epoch ms. */
    at: number;
  }

  /**
   * A message the bot sees: in its channels, one that mentions or names it, a reply to it, or a DM (`guild` null). On
   * the camel app a DM reaches a bot only with the manifest's `dmChat`: everything the person types while they talk to
   * it (after **Talk to**), and a reply to one of its DM messages. When camel asks the person who a DM is for (another
   * bot just wrote, or they were away 3 days), it reaches the bot once they pick it, so later than it was written
   * (`at` says when). Under its own app, every DM to the app. Messages by bots (other camel bots too) and webhooks
   * arrive only with the manifest's `hearBots` (then `message.fromBot` is set), and a bot never gets its own.
   */
  export interface MessageEvent extends EventBase {
    kind: "message";
    /** The thread's parent channel, only for messages in threads. */
    parent?: Snowflake;
    message: {
      id: Snowflake;
      content: string;
      /** It addresses this bot: its name or prefix first, a reply to its message, a DM, or an @mention that is its. */
      mentionsBot: boolean;
      /** An @everyone or @here that actually pinged. */
      mentionsEveryone?: true;
      /**
       * On the shared camel app, true when it addresses another of the server's camel bots and not this one (its name,
       * a reply to it, or an @camelBot that is its): a bot answering every message in its channel skips these.
       */
      forOtherBot?: true;
      replyTo?: Snowflake;
      attachments?: Attachment[];
      /** Its embeds (a bot's, or a link's preview), as `send` takes them: copy one, or read its fields. */
      embeds?: ReceivedEmbed[];
      /** Its stickers: copy one into a server with `ctx.discord.createSticker({ image: sticker, … })`. */
      stickers?: MessageSticker[];
      /**
       * Set when a bot or a webhook wrote it (only with `hearBots`): `camelBot`, the id of the camel bot that did (camel
       * bots post as webhooks, so `webhook` alone doesn't mean another app); `depth`, how far down a chain of bots
       * answering bots it is (1: a bot's answer to a person, a command or a schedule). What this bot posts while
       * handling it has depth + 1, and camel delivers no bot's message of depth 3 or more, so loops stop on their own.
       * `event.user` is who wrote it (the bot's name and picture).
       */
      fromBot?: { camelBot?: string; webhook?: true; depth: number };
    };
  }

  /** A file on a message (or a command's attachment option); `url` is signed for about a day. A voice message has one, with `voice` (its content is ""). */
  export interface Attachment {
    id: Snowflake;
    name: string;
    url: string;
    contentType: string | null;
    size: number;
    voice?: { seconds: number };
  }

  /** What was said in an audio attachment. */
  export interface Transcript {
    text: string;
    /** ISO 639-1, as detected (or as given). */
    language: string | null;
    seconds: number;
  }

  /** One of the bot's slash commands: `/<bot> <name> option:value`. */
  export interface CommandEvent extends EventBase {
    kind: "command";
    name: string;
    /** Its group, when in one: `/giveaway create` and `/ember create` are both `name` "create". */
    group?: string;
    /** By name; an `attachment` option's is the file picked (metadata and its `url`; ctx.fetch, ctx.transcribe, ctx.ai and ctx.images take it as any attachment). */
    options: Record<string, string | number | boolean | Attachment>;
    /** Who and what its user, role, mentionable and channel options name (their values are ids); a mentionable's id is in `users` or `roles`. */
    resolved?: Resolved;
    interaction: { id: Snowflake };
    /** "user": run through someone's own install of the app (a `userInstall` command) where the app isn't: only ctx.reply works. */
    context?: "user";
  }

  /** Users (display names and avatars; `bot` for an app), roles and channels by id, as Discord resolved them: a `/profile user:@x`'s picture. */
  export interface Resolved {
    users?: Record<Snowflake, { id: Snowflake; name: string; avatar: string; bot?: boolean }>;
    roles?: Record<Snowflake, { id: Snowflake; name: string }>;
    channels?: Record<Snowflake, { id: Snowflake; name: string }>;
  }

  /** A button, select or modal of the bot's own. */
  export interface InteractionEvent extends EventBase {
    kind: "interaction";
    /** The presser's permissions in the channel, as Discord computed them for this click, select or form submit in a server; absent in a DM. By name, as memberPermissions returns: every one for the owner or an Administrator. */
    permissions?: CommandPermission[];
    /** The component's customId as the bot set it (can't start with /): a form's submit has its button's,
     * a manifest command's form the command's name, or a page command's form "/" + the command's name (no message). */
    customId: string;
    /** A grouped command's form, submitted: its group. */
    group?: string;
    /** A select's chosen values: a member, role, mentionable or channel select's are ids, which `resolved` names; a form a select opened: what was chosen. */
    values?: string[];
    /** A form's name on submits opened by a button or select, a page command, or any command using a stored form; absent for manifest commands using manifest forms. */
    modal?: string;
    /** A form's text fields and radio groups' choices (absent when none was chosen), by field id. */
    fields?: Record<string, string>;
    /** A form's selects and checkbox groups: the values chosen (a member, role or channel select's, ids). */
    selected?: Record<string, string[]>;
    /** A form's checkboxes. */
    checked?: Record<string, boolean>;
    /** A form's file fields: the files given (as an attachment option's). */
    files?: Record<string, Attachment[]>;
    /** Who and what the ids in `values` and `selected` name. */
    resolved?: Resolved;
    interaction: { id: Snowflake };
    /** The message the component is on. */
    message?: { id: Snowflake };
    /**
     * A click on its Chat in DMs button (`dm: true`, on the camel app): the person's DM with the camel app is open and
     * they talk to this bot there now ("You're talking to mochi now."). Greet them there, picking up where they came
     * from (`guild`, `channel`, `message`): `ctx.discord.dm(event.user.id, …)`, which needs no `messages: true` for
     * them. `ctx.reply` answers where they clicked, as for any button (a click on its DM message: in the DM). Their DMs
     * closed: the click never reaches the bot (they're told how to open them).
     */
    dmOpened?: true;
  }

  /** Inbound POST; no Discord channel or user. Verify signatures before acting. read_guide("webhooks"). */
  export interface WebhookEvent {
    kind: "webhook"; bot: string; name: string; method: string;
    headers: Record<string, string>; query: Record<string, string[]>; contentType: string | null;
    body: string; rawBody: Uint8Array; receivedAt: number; at: number;
    guild: null; channel: null; user: null;
  }
  /** Capability URLs are secrets: show them only to the owner, never log them or post them to Discord. */
  export interface WebhookApi {
    /** Idempotent by name; 10 per bot, 100 per owner. Available live only. */
    create(name: string): Promise<{ name: string; url: string }>;
    list(): Promise<Array<{ name: string; url: string }>>;
    /** Invalidates the previous URL immediately. */
    rotate(name: string): Promise<{ name: string; url: string }>;
    /** Manifest hooks must instead be removed from the manifest and published. */
    remove(name: string): Promise<void>;
  }
  /** Signature helpers, in previews too. Text is UTF-8. A signing secret is `ctx.secrets.NAME` as the key: its value stays on the host. */
  export interface WebhookCrypto {
    /** Lowercase hex digest of up to 1 MB. `key`: a ctx.secrets stand-in on its own (nothing added to it), or text or bytes. */
    hmac(algorithm: "sha1" | "sha256" | "sha512", key: string | Uint8Array, data: string | Uint8Array): Promise<string>;
    /** Constant-time for equal-length inputs; different lengths return false. */
    timingSafeEqual(a: string | Uint8Array, b: string | Uint8Array): Promise<boolean>;
  }

  /** One of the bot's schedules firing, or one of its alarms (`ctx.schedule.at`, then `once` is true). */
  export interface ScheduleEvent {
    kind: "schedule";
    bot: string;
    name: string;
    at: number;
    guild: Snowflake | null;
    channel: null;
    user: null;
    /** A one-time alarm: it is gone once this runs (set it again to repeat it). */
    once?: true;
    /** Epoch ms: when it was due, and when it fired (later than due when it was missed, as during an outage). */
    scheduledAt: number;
    firedAt: number;
    /** The JSON passed to `at` or `every`. */
    data?: Json;
  }

  /**
   * Someone added or removed a reaction (needs `reactions: true`): on a message in the bot's channels, or on one it
   * sent. Reactions by bots never arrive. `user.name` is "" on a removal (Discord doesn't say it).
   */
  export interface ReactionEvent extends EventBase {
    kind: "reaction";
    action: "add" | "remove";
    /** "👍", or a custom emoji as `<:name:id>` (`<a:name:id>` animated): what ctx.discord.react takes. */
    emoji: string;
    /** The message reacted to; `author` (its author's id) on an add. */
    message: { id: Snowflake; author?: Snowflake };
  }

  /**
   * Someone allowed the bot's own app on Discord's screen from its authorize link (ctx.discord.authorizeLink; needs
   * `joinServers: true`): ctx.discord.addToServer may now add them to its servers. `data`: what the link was made with.
   * No server or channel: DM them (ctx.discord.dm) or post in one of its channels; ctx.reply has nothing to answer.
   */
  export interface AuthorizedEvent {
    kind: "authorized";
    bot: string;
    at: number;
    guild: null;
    channel: null;
    user: { id: Snowflake; name: string; avatar?: string };
    /** "identify" and "guilds.join". */
    scopes: string[];
    data?: string;
  }

  /** Someone joined or left one of the bot's servers (needs `members: true`). It has no channel. */
  export interface MemberEvent {
    kind: "member";
    bot: string;
    at: number;
    action: "join" | "leave";
    guild: Snowflake;
    channel: null;
    /** `avatar` and `serverTag`: as EventBase's (a welcome card's picture). */
    user: { id: Snowflake; name: string; avatar?: string; serverTag?: ServerTag };
    /** `bot`: an app joining or leaving; `joinedAt` (epoch ms) on a join. */
    member: { bot: boolean; joinedAt?: number };
  }

  /** A member's status and activities as Discord shows them (ctx.discord.getPresence; `presence: true`). */
  export interface MemberPresence {
    /** "offline" also for someone invisible, or not in the server. */
    status: "online" | "idle" | "dnd" | "offline";
    /** Their custom status's text, or null. A vanity check: `/discord\.gg\/myserver/i.test(p.customStatus ?? "")`. */
    customStatus: string | null;
    /** Up to 5; texts at most 128 characters. `name` is the game or app ("Custom Status" for the custom one). */
    activities: Array<{
      type: "playing" | "streaming" | "listening" | "watching" | "custom" | "competing" | "other";
      name: string; state?: string; details?: string; url?: string;
      /** A custom status's emoji: Unicode, or `<:name:id>`. */
      emoji?: string;
    }>;
  }

  /**
   * A member's custom status changed, or they came online or went offline (needs `presence: true`). Switches between
   * online, idle and dnd alone, and activity changes alone (a new song), don't arrive: read them with getPresence. A
   * member's changes within 10 s are one event; a bot gets at most 60 a minute (more are dropped), so don't rely on
   * seeing every one: re-check with getPresence when it matters (a command, a schedule). No channel; `user.name` is "".
   */
  export interface PresenceEvent {
    kind: "presence";
    bot: string;
    at: number;
    guild: Snowflake;
    channel: null;
    user: { id: Snowflake; name: string };
    /** As it is now, and as it was. */
    presence: MemberPresence;
    before: MemberPresence;
  }

  /**
   * Someone edited a message in the bot's channels (needs `edits: true`): its new text. What it said before isn't kept
   * anywhere: to log the change, keep messages yourself from the message handler (and tell the server you do). Edits by
   * bots never arrive. Without Message Content (an own app's), `content` is "" unless it mentions the bot.
   */
  export interface MessageEditedEvent extends EventBase {
    kind: "messageEdited";
    /** `editedAt`: epoch ms. */
    message: { id: Snowflake; content: string; editedAt: number; attachments?: Attachment[]; embeds?: ReceivedEmbed[] };
  }

  /**
   * Messages deleted in the bot's channels (needs `edits: true`): their ids (several for a bulk delete). Discord says
   * neither who deleted them nor what they said: look them up in what the bot kept itself.
   */
  export interface MessageDeletedEvent {
    kind: "messageDeleted";
    bot: string;
    at: number;
    guild: Snowflake;
    channel: Snowflake;
    user: null;
    messages: Snowflake[];
  }

  /**
   * Someone joined, left or moved between voice channels in one of the bot's servers (needs `voice: true`): voice time,
   * "X joined Gaming". Mute, deafen and streaming don't arrive, nor the bot's app itself. `channel` is where they are now
   * (null on a leave), `from` where they were (on a leave or move). After camel restarts, someone already in voice can come
   * as a join again (on their next change) and a leave without `from`: a join for someone you have in voice is nothing new.
   */
  export interface VoiceEvent {
    kind: "voice";
    bot: string;
    at: number;
    action: "join" | "leave" | "move";
    guild: Snowflake;
    channel: Snowflake | null;
    from?: Snowflake;
    user: { id: Snowflake; name: string; avatar?: string; serverTag?: ServerTag };
    member: { bot: boolean };
  }

  /**
   * Someone boosted one of the bot's servers (needs `boosts: true`): from Discord's boost message in the server's
   * system channel, which its settings must post (Server Settings > Engagement; on by default). `count`: the boosts
   * (1 or more); `level`: the boost level it just reached. `ctx.reply` answers the boost message. Discord says nothing
   * when a boost ends: ctx.discord.getServer counts the boosts now.
   */
  export interface BoostEvent extends EventBase {
    kind: "boost";
    guild: Snowflake;
    boost: { count: number; level?: 1 | 2 | 3 };
    message: { id: Snowflake };
  }

  /**
   * Someone spoke in the voice channel the bot is in (needs `listen: true` and a `speech` handler, and ctx.voice.join):
   * what they said until they paused, transcribed. The call's voice model heard it and answered aloud (or chose not to)
   * already: this is the transcript, for the code to keep or act on in text (notes, a game's score, moderation).
   * `channel` is the voice channel: `ctx.reply` posts in its own text chat, and is never spoken. Other bots' speech never
   * arrives, nor silence. `seconds`: how long they spoke; `language` what was heard (null: not said). Audio is not
   * stored unless the bot records the call (ctx.voice.record); the text is the bot's to keep or not.
   */
  export interface SpeechEvent extends EventBase {
    kind: "speech";
    guild: Snowflake;
    text: string;
    seconds: number;
    language: string | null;
    /** Meant for the bot, as the call judged it: it named the bot (or a wake word), or the person is talking with it. */
    addressed: boolean;
    /** When they started speaking (ms); `at` is when they stopped. */
    startedAt?: number;
  }

  /**
   * A recording of a voice call (ctx.voice.record): Ogg Opus files, this event's files to attach (`files: rec.files`),
   * transcribe (ctx.transcribe(rec.files[0]), 30 minutes at most) or give ctx.ai or an agent as `audio`. camel keeps
   * them until `expiresAt` (30 days; ctx.voice.record.get(id) fetches them again, delete(id) deletes them sooner).
   */
  export interface VoiceRecording {
    id: string;
    guild: Snowflake;
    /** The voice channel recorded. */
    channel: Snowflake;
    tracks: "mixed" | "speakers";
    seconds: number;
    /** stopped: record.stop; maxMinutes: its limit; maxSize: 24 MiB of audio; callEnded: the bot left the call. */
    endedBy: "stopped" | "maxMinutes" | "maxSize" | "callEnded";
    startedAt: number;
    expiresAt: number;
    /** One `recording.ogg` (mixed), or `<user id>.ogg` each speaker (`speaker`; the bot's own id for its speech). */
    files: RecordingFile[];
  }
  /** One of a recording's files. A file too large for the event's 48 MiB of files has no `handle`, and `error` says so. */
  export interface RecordingFile { handle?: string; name: string; contentType: "audio/ogg"; size: number; seconds: number; speaker?: Snowflake; error?: string }

  /**
   * A recording ended without the code stopping it: its `maxMinutes`, its size, or the call ended (the bot left, or
   * camel left an empty call). Needs `recordVoice: true` and a `recording` handler. `ctx.reply` posts in the voice
   * channel's chat.
   */
  export interface RecordingEvent {
    kind: "recording";
    bot: string;
    at: number;
    guild: Snowflake;
    channel: Snowflake;
    user: null;
    recording: VoiceRecording;
  }

  /**
   * New entries in the bot's ER:LC private server's logs (the manifest's `erlc` and an `erlc` handler): camel reads the
   * server every 10 s for every bot that hears it and delivers what is new, oldest first, 50 at most an event. No
   * `ctx.reply`: post with ctx.discord.send. Never poll the logs yourself.
   */
  export interface ErlcEvent {
    kind: "erlc";
    bot: string;
    at: number;
    guild: null;
    channel: null;
    user: null;
    server: { id: string; name: string };
    entries: ErlcEntry[];
  }
  /** One ER:LC log entry (`at` epoch ms); players as `{ name, id }` (their Roblox id). */
  type ErlcEntry =
    | { type: "join" | "leave"; at: number; player: ErlcPlayerRef }
    | { type: "kill"; at: number; killer: ErlcPlayerRef; killed: ErlcPlayerRef }
    | { type: "command"; at: number; player: ErlcPlayerRef; command: string }
    | { type: "modcall"; at: number; caller: ErlcPlayerRef; moderator: ErlcPlayerRef | null }
    | { type: "emergency"; at: number; team: string; caller: number; number: number; description: string; place: string; players: number[] };
  interface ErlcPlayerRef { name: string; id: number }

  /** A native realtime provider voice, with optional library display metadata. */
  export interface VoiceCharacter {
    /** OpenAI when absent. ElevenLabs takes a library voice_id; Grok takes an xAI voice name. */
    provider?: "openai" | "gemini" | "grok" | "elevenlabs";
    id: string;
    name?: string;
    /** Public HTTPS preview from the voice library. */
    previewUrl?: string;
    publicOwnerId?: string;
  }

  /** How the bot is in a call: ctx.voice.join's options. */
  export interface VoiceJoinOptions {
    /**
     * The voice it speaks in: rachel, aria, laura, alice, lily, roger, will, brian, george or charlie (OpenAI's names,
     * alloy, coral, marin…, still work; the voice model speaks in its nearest). By default the bot's Voice setting after
     * the manifest's voiceCharacter. A VoiceCharacter object selects a native provider voice. For an accent, use `style`.
     */
    voice?: string | VoiceCharacter;
    /** How it speaks in this call: tone, pace, accent, character (1,000 characters), added to its persona. */
    style?: string;
    /** Someone starting to talk stops what it is saying (true, the default); false talks on (an announcer). */
    bargeIn?: boolean;
    /** The pause that ends what someone said, in ms (200-5,000; 800 by default): longer for people who think aloud, shorter for quick answers. */
    pauseMs?: number;
    /** The language spoken (en, es, pt-BR…); detected for each thing said by default. */
    language?: string;
    /** Names and words to expect (50 at most), so they are heard right; its name and wake words always are. */
    vocabulary?: string[];
    /** Only these members' (or roles') speech comes as `speech` events (the voice model still hears everyone not ignored). */
    only?: Snowflake[];
    /** These members are never transcribed (50 at most): nothing they say is heard, or billed. */
    ignore?: Snowflake[];
  }

  /**
   * ctx.voice's speaking and playing. `stop()` also drops what waits to be said.
   *
   * Speaking from code (needs `speak`), from any event (a command, a schedule, a message), with nobody having spoken:
   * `say(text, { interrupt?, guild? })` says `text` (4,000 characters at most) word for word in its call's voice;
   * `prompt(instructions, { interrupt?, guild? })` has the voice model speak up on its own about `instructions`, in
   * character and its own words. Both wait their turn (behind what it is saying, answers people wait for, and anyone
   * mid-sentence; `interrupt: true` cuts in now), someone talking over them stops them (as `bargeIn`), and they are
   * billed to the AI budget as its speech is. `queued` says how many are ahead. 10 may wait.
   *
   *     await ctx.voice.say("The raid starts in five minutes!");       // a schedule's announcement
   *     await ctx.voice.prompt(`Welcome ${event.user.name}, who just joined, in one sentence.`);
   *
   * Playing audio (needs `playAudio: true` with `speak`): `play(source, { title?, volume?, next?, guild? })` queues
   * an https URL of an MP3, Ogg Opus or WAV file or stream (read as it plays; 30 minutes and 50 MB at most), an
   * attachment (a voice message, an uploaded mp3), or a file the bot has ({ name, data }, ctx.fetch's `file`: 10 MB at
   * most). Not pages: YouTube, Spotify or SoundCloud links aren't audio files, and nothing gets around DRM; play only
   * audio the owner has the rights to. It plays after what plays (`next`: first in line; 20 wait at most), holds while
   * the bot speaks, and people talking don't stop it. `audio.state()`, `pause()`, `resume()`, `skip()`, `stop()`
   * (the queue too) and `volume(0..1)` (0.5 by default) control it, each taking the server's id last and answering
   * the state. Playing costs no AI budget. A track that can't be played (a URL that fails, another format) is in the
   * bot's logs.
   */
  export interface VoiceOutput {
    say(text: string, options?: { interrupt?: boolean; guild?: Snowflake }): Promise<{ queued: number }>;
    prompt(instructions: string, options?: { interrupt?: boolean; guild?: Snowflake }): Promise<{ queued: number }>;
    play(source: string | Attachment | BotFile, options?: { title?: string; volume?: number; next?: boolean; guild?: Snowflake }): Promise<{ track: string; position: number }>;
    audio: {
      state(guild?: Snowflake): Promise<VoiceAudio>;
      pause(guild?: Snowflake): Promise<VoiceAudio>;
      resume(guild?: Snowflake): Promise<VoiceAudio>;
      skip(guild?: Snowflake): Promise<VoiceAudio>;
      stop(guild?: Snowflake): Promise<VoiceAudio>;
      volume(volume: number, guild?: Snowflake): Promise<VoiceAudio>;
    };
  }
  /** What a call plays (ctx.voice.audio): the track playing and where it is, those waiting, the volume, whether paused. */
  export interface VoiceAudio {
    playing: { id: string; title: string | null; positionMs: number } | null;
    queue: Array<{ id: string; title: string | null }>;
    volume: number; paused: boolean;
  }
  /** A call the bot is in (ctx.voice.list). */
  export interface VoiceCall { guild: Snowflake; channel: Snowflake; speaks: boolean; since: number }

  /** What an audit log entry did; "other" for the rest (`type` is Discord's number). */
  export type AuditAction =
    | "serverUpdate" | "channelCreate" | "channelUpdate" | "channelDelete" | "permissionCreate" | "permissionUpdate" | "permissionDelete"
    | "kick" | "prune" | "ban" | "unban" | "memberUpdate" | "memberRoleUpdate" | "memberMove" | "memberDisconnect" | "botAdd"
    | "roleCreate" | "roleUpdate" | "roleDelete" | "inviteCreate" | "inviteUpdate" | "inviteDelete" | "webhookCreate" | "webhookUpdate" | "webhookDelete"
    | "emojiCreate" | "emojiUpdate" | "emojiDelete" | "messageDelete" | "messageBulkDelete" | "messagePin" | "messageUnpin"
    | "integrationCreate" | "integrationUpdate" | "integrationDelete" | "threadCreate" | "threadUpdate" | "threadDelete" | "other";

  /** One entry of a server's audit log: who (`user`) did what (`action`) to what (`target`: a channel's, member's or role's id), and why. */
  export interface AuditEntry {
    id: Snowflake;
    action: AuditAction;
    type: number;
    /** Who did it; a camel bot's actions are the camel app's (their reason starts "camel bot <name>"). */
    user: Snowflake | null;
    target: Snowflake | null;
    reason: string | null;
    /** Epoch ms. */
    at: number;
    /** What changed: `{ key: "name", old: "general", new: "x" }`; a role's `permissions` are Discord's bits as a string. */
    changes?: Array<{ key: string; old?: Json; new?: Json }>;
    /** A message delete's or member move's channel; a bulk delete's or prune's count. */
    channel?: Snowflake;
    count?: number;
  }

  /**
   * A new entry in one of the bot's servers' audit logs (needs `audit: true`, and View Audit Log there): channels, roles
   * and webhooks made or deleted, bans, kicks, permission changes, as they happen. An anti-nuke: count `channelDelete`,
   * `roleDelete` and `ban` by `entry.user` in the last minute, and act past a line. `user.name` is "" (Discord doesn't say).
   */
  export interface AuditEvent {
    kind: "audit";
    bot: string;
    at: number;
    guild: Snowflake;
    channel: null;
    user: { id: Snowflake; name: string } | null;
    entry: AuditEntry;
  }

  /**
   * A Twitch channel it hears went live or offline (needs `twitch` in the manifest; ctx.twitch.follow adds channels),
   * a few seconds after Twitch saw it. No server or channel: post with ctx.discord.send in the channel its server chose
   * (keep that in ctx.sql or ctx.kv). `stream` (online): `title` and `game` absent when Twitch was slow to say;
   * `thumbnail` 1280x720; `type` "live" for a live broadcast (else a rerun, a premiere…).
   */
  export interface TwitchEvent {
    kind: "twitch";
    bot: string;
    at: number;
    guild: null;
    channel: null;
    user: null;
    action: "online" | "offline";
    streamer: { id: string; login: string; name: string; url: string; avatar?: string };
    stream?: { id: string; type: string; startedAt: number; thumbnail: string; title?: string; game?: string };
  }

  /** A server, as getServer gives it: `members` and `online` are Discord's estimates; `level` the boost level (0-3). */
  export interface ServerInfo {
    id: Snowflake;
    name: string;
    /** Its icon's URL, or null. */
    icon: string | null;
    owner: Snowflake;
    members: number;
    online: number;
    boosts: number;
    level: number;
    /** Where Discord posts joins and boosts, or null. */
    systemChannel: Snowflake | null;
    createdAt: number;
  }

  /** A server's invite, as listInvites gives it. */
  export interface Invite {
    code: string;
    /** Who made it (null for the server's own, as a vanity URL). */
    inviter: Snowflake | null;
    channel: Snowflake | null;
    uses: number;
    /** 0: unlimited. */
    maxUses: number;
    expiresAt: number | null;
    createdAt: number;
  }

  /** How an agent turn ended (docs: Agents), once, to the `agent` handler. */
  export interface AgentEvent {
    kind: "agent";
    bot: string;
    at: number;
    guild: Snowflake | null;
    channel: Snowflake | null;
    user: { id: Snowflake; name: string } | null;
    agent: { name: string; key: string };
    turn: string;
    phase: "done" | "error";
    text: string;
    /** Cut short by the turn's time limit or budget. */
    stopped?: "time" | "budget";
    /** Only with stopped: "budget": the owner's AI credit or this turn's maxUsd limit. */
    stoppedBy?: "day" | "turn";
    /** `message` is fit to show people. Only code "budget" has limit: "day" for the owner's AI, "turn" for maxUsd. */
    error?: {
      code: "budget" | "service" | "failed" | "stopped";
      message: string;
      limit?: "day" | "turn";
      /** When the AI comes back by itself (epoch ms), when known. */
      backAt?: number;
    };
    messages: Snowflake[];
    data: Record<string, string>;
  }

  /** A tool call: `run`'s third argument. `id` is the same on a retry; the rest is the calling turn's. */
  export interface ToolCall {
    id: string;
    agent: { name: string; key: string };
    turn: string | null;
    guild: Snowflake | null;
    channel: Snowflake | null;
    user: { id: Snowflake; name: string } | null;
  }

/** A setting's value: channel and role settings hold Discord ids ("" when none is set), `channels` and `roles` arrays of them. */
export type ConfigValue = string | number | boolean | string[];
export type ConfigValues = Record<string, ConfigValue>;
/** The kinds of channel a channel setting offers (no threads). */
export type ConfigChannelKind = "text" | "announcement" | "voice" | "stage" | "forum" | "media" | "category";
interface ConfigOptionBase {
  label: string;
  /** Omitted means "guild": a server setting, whose server value falls back to the owner's bot-wide one. */
  scope?: "bot" | "guild";
  description?: string;
  group?: string;
  /** Shown while another option equals this one value (never a channels or roles option). */
  showIf?: { key: string; equals: string | number | boolean };
}
export type ConfigOption = ConfigOptionBase & (
  | { type: "boolean"; default: boolean }
  | { type: "text"; default: string; multiline?: boolean; /** Characters, at most 8,000. */ max?: number }
  | { type: "number"; default: number; min?: number; max?: number }
  | { type: "select"; default: string; choices: Array<{ label: string; value: string }> }
  /**
   * A channel of the server, chosen there: its id, "" until chosen. Server settings only (never `scope: "bot"`), with no
   * bot-wide value: `default` is always "". `channelTypes` limits the kinds offered (omitted: any kind).
   * A chosen channel deleted later keeps its id, so handle Discord's unknown-channel error.
   */
  | { type: "channel"; default: ""; channelTypes?: ConfigChannelKind[]; /** What none chosen means, shown in the picker. */ empty?: string }
  /** Several channels: their ids, [] until chosen (`default` is always []). As `channel`; `max` caps how many. */
  | { type: "channels"; default: string[]; channelTypes?: ConfigChannelKind[]; max?: number }
  /** A role of the server (not @everyone, not a bot's or integration's own): its id, "" until chosen. As `channel`. */
  | { type: "role"; default: ""; empty?: string }
  | { type: "roles"; default: string[]; max?: number }
  /** A length of time in milliseconds; people type "10m", "2h" or "1d". */
  | { type: "duration"; default: number; min?: number; max?: number }
  /** An IANA time zone name ("Europe/London", "UTC"). */
  | { type: "timezone"; default: string }
);
export type ConfigSchema = Record<string, ConfigOption>;
export type ConfigOverrides = Record<string, { type: ConfigOption["type"]; value: ConfigValue }>;

  export interface ConfigChangedEvent {
    kind: "configChanged"; bot: string; guild: Snowflake | null; channel: null; user: { id: string; name: string }; at: number;
    scope: "bot" | "guild"; baseRevision: number;
    /** Who saved: the bot's owner, or (for a server's settings) one of that server's managers. */
    actor?: { kind: "camel" | "discord"; id: string; rights: "owner" | "manager" };
    revision: number; oldValues: ConfigValues; newValues: ConfigValues; changedKeys: string[];
  }

  export type BotEvent = ConfigChangedEvent | MessageEvent | CommandEvent | InteractionEvent | ScheduleEvent | AgentEvent | VoiceEvent | BoostEvent | AuditEvent | SpeechEvent | AuthorizedEvent | RecordingEvent | TwitchEvent | WebhookEvent | ErlcEvent | FeedEvent;

  /** A picture id from this bot and server goes wherever an embed image URL goes.
   * Uploads are flattened onto #2b2d31 and saved as JPEG. Pictures only attach in their own server, or in a DM to one
   * of its members. An event reads at most 10 pictures; extras are left out with an activity warning. */
  export interface Embed {
    title?: string;
    description?: string;
    url?: string;
    color?: number;
    fields?: Array<{ name: string; value: string; inline?: boolean }>;
    footer?: { text: string };
    image?: { url: string };
    thumbnail?: { url: string };
  }
  /** An embed on a message the bot received or read back, as `send` takes it, with its author and time (ISO 8601). */
  export interface ReceivedEmbed extends Embed {
    author?: { name: string; url?: string };
    timestamp?: string;
  }
  /**
   * `modal`: one of the manifest's `modals` by name, which the click opens; its submit is an interaction with this customId.
   * `emoji`: "🎫" or `<:name:id>`; one Discord wouldn't take (":ticket:", a word) is left out, with a warning in the logs.
   *
   * `activity: true` opens this bot's screen inside Discord for whoever presses it in a server. Set `page` to the
   * name of a page file ("bracket" for `ui/bracket.tsx`), or leave it out to open the bot's first page. The press
   * doesn't reach your code. This button takes no customId, url, modal or dm. It works once Activities are on for
   * the app. Anyone can press it. What they see depends on their rights.
   */
  export interface Button { type: "button"; customId?: string; url?: string; label: string; style?: "primary" | "secondary" | "success" | "danger" | "link"; emoji?: string; disabled?: boolean; modal?: string; dm?: false; activity?: true; page?: string }
  /**
   * **Chat in DMs** (`dm: true`), for a bot that chats in DMs (the manifest's `dmChat`) on the camel app: a click in a
   * server opens the person's DM with the camel app talking to this bot ("You're talking to mochi now.") and tells them
   * privately "Check your DMs" with a link; then it is the bot's interaction event with `dmOpened`, so it can greet them
   * there; a double click (within 10 s) reaches it once. Their DMs closed: they're told how to open them, and the bot
   * gets nothing. A bot that doesn't chat in DMs (now): they're told so. On its DM message it switches them to the bot
   * there. In a preview, a click on it (its customId and messageId) has `dmOpened` too. `label` "Chat in DMs" and
   * `customId` "dm" when left out. On its own app (where people DM the app directly) it is a plain button, with a
   * warning in the logs.
   */
  export interface DmButton { type: "button"; dm: true; label?: string; customId?: string; style?: "primary" | "secondary" | "success" | "danger"; emoji?: string; disabled?: boolean }
  /**
   * A dropdown menu (up to 25 options); on Discord mobile it opens as a bottom-sheet picker titled by `placeholder`
   * with each option's `emoji` on the left. `options[].emoji` accepts Unicode (`"📁"`) or custom server emoji
   * (`"<:name:id>"` / `"<a:name:id>"`, e.g. from `ctx.discord.listEmojis()`); invalid ones are left out with a warning.
   * `options[].default` pre-selects an option; `disabled` greys out the menu.
   * `modal`: one of the manifest's modals by name, which choosing opens (as a button's does); its submit is an interaction
   * with this customId, the form's fields, and what was chosen as `values`. Its customId, the form's name and the
   * longest choices must fit in about 90 characters.
   */
  export interface Select { type: "select"; customId: string; placeholder?: string; options: Array<{ label: string; value: string; description?: string; emoji?: string; default?: boolean }>; min?: number; max?: number; disabled?: boolean; modal?: string }
  export type ChannelKind = "text" | "voice" | "category" | "announcement" | "thread" | "stage" | "forum" | "media";
  /**
   * A select Discord fills with the server's members, roles, both (mentionable), or channels: `values` are their ids,
   * `resolved` names them. min and max 0-25 (1 by default); `defaults` picked to start with (a mentionable's as
   * `{ user }` or `{ role }`); `channelTypes` narrow a channel select.
   */
  export interface PickerSelect {
    type: "userSelect" | "roleSelect" | "mentionableSelect" | "channelSelect";
    customId: string;
    placeholder?: string;
    min?: number;
    max?: number;
    defaults?: Array<Snowflake | { user: Snowflake } | { role: Snowflake }>;
    channelTypes?: ChannelKind[];
    disabled?: boolean;
    /** One of the manifest's modals, which choosing opens; its submit carries the ids chosen as `values` (unnamed). */
    modal?: string;
  }
  export interface Row { type: "row"; components: Array<Button | DmButton | Select | PickerSelect> }

  /** A message the bot sends: text, content with embeds and rows, or a layout. */
  export type OutgoingMessage = ContentMessage | LayoutMessage;

  /**
   * Content (2000 characters; plain content up to about 9,500 goes as several messages, the id returned being the first's), embeds and up to 5 rows. In a DM with the camel app, each of the bot's messages starts
   * with a small grey line with its name (`-# mochi`; without `dmChat`, `-# mochi · can't read replies`), so people can
   * tell it from camel-builder and other bots there. Content that fits 2000 characters but not with the line and a line
   * break is shortened to fit, ending with "…" (a warning in the bot's logs says so); a layout there has one component
   * and the line's characters less. Its newest DM message also gets camel's button (Talk to mochi, or Back to
   * camel-builder) in a row of its own after the bot's, when there is room: 4 rows or fewer (a layout: 37 components of
   * its own, and none showing its own files); an edit that sets its rows keeps it. Under its own app, none of this.
   */
  export interface ContentMessage {
    content?: string;
    /**
     * Roles this message may ping: at most 10 Discord role ids, duplicates dropped. Write <@&id> in the content too.
     * Needs no capability. Discord checks mentionable and the app's permissions; the platform enforces mentionable roles for personas.
     * DMs ignore it. With mentionRoles in the manifest, app messages keep pinging all roles they mention instead.
     * Edits accept it too, but Discord does not ping again.
     */
    pingRoles?: Snowflake[];
    embeds?: Embed[];
    components?: Row[];
    layout?: never;
    /**
     * Only the user sees it: replies to commands and components (and `send` to their channel). A message's, a reaction's
     * or an edit's reply can't be private in its channel: its user gets it as a DM instead (a warning in the bot's logs
     * says so; if the DM fails, nothing is sent: `reply` returns `{ id: null }`, `send` throws). In any other channel,
     * `ephemeral` throws.
     */
    ephemeral?: boolean;
    /**
     * Attached: 10 at most, 20 MiB each and 24 MiB in all; png, jpg, gif, webp, txt, log, md, csv, tsv, json, xml, yaml,
     * yml, toml, pdf, lua, luau, rbxmx, rbxlx, mp3, ogg, wav, m4a, flac, mp4, mov, mkv or webm, by the name's extension (no
     * programs, archives or HTML). An embed shows one as `image: { url: "attachment://<name>" }`. An edit's replace the
     * message's files.
     */
    files?: BotFile[];
  }

  /**
   * A message laid out in components (Discord's Components V2): containers with an accent bar, sections with a
   * thumbnail or button beside their text, text (markdown), galleries, files, separators, and rows of buttons and
   * selects anywhere. 40 components at most, nested ones included (a section's texts and accessory, a row's buttons),
   * and 4000 characters of text in all. It has no `content` or `embeds`, and stays a layout: edit it with a layout.
   * A panel:
   * ```ts
   * await ctx.discord.send(channel, { layout: [{ type: "container", accentColor: 0x5865f2, components: [
   *   { type: "section", text: ["## Support", "Open a ticket and staff will help."], accessory: { type: "thumbnail", url: "attachment://logo.png" } },
   *   { type: "separator" },
   *   { type: "row", components: [{ type: "button", customId: "ticket:open", label: "Open a ticket", emoji: "🎫" }] },
   * ] }], files: [logo] });
   * ```
   */
  export interface LayoutMessage {
    layout: LayoutComponent[];
    /** As on ContentMessage: roles this message may ping. Write <@&id> in the layout's text too. */
    pingRoles?: Snowflake[];
    content?: never;
    embeds?: never;
    components?: never;
    ephemeral?: boolean;
    /** Each must be shown by a file, gallery or thumbnail (`attachment://<name>`). On edit, omit files to keep the message's existing attachments and their references; supplying files replaces them. */
    files?: BotFile[];
  }

  /** An image (in a gallery, also a video): https, or `attachment://<name>` for one of the message's files. Descriptions: 1024 characters. */
  export interface LayoutMedia { url: string; description?: string; spoiler?: boolean }
  /** Markdown: headings (#, ##, ###), lists, links, -# small text, mentions. */
  export interface LayoutText { type: "text"; content: string }
  export interface LayoutThumbnail extends LayoutMedia { type: "thumbnail" }
  /** 1-3 texts with a thumbnail or a button on their right. */
  export interface LayoutSection { type: "section"; text: string | string[]; accessory: LayoutThumbnail | Button | DmButton }
  /** 1-10 images or videos in a grid. */
  export interface LayoutGallery { type: "gallery"; items: LayoutMedia[] }
  /** One of the message's files, as a download: `url: "attachment://<name>"`. */
  export interface LayoutFile { type: "file"; url: string; spoiler?: boolean }
  /** Space between components: a line (`divider`, true by default), small spacing by default. */
  export interface LayoutSeparator { type: "separator"; divider?: boolean; spacing?: "small" | "large" }
  /** A box around its components, with an accent bar of `accentColor` (0xRRGGBB); `spoiler` hides it until clicked. */
  export interface LayoutContainer { type: "container"; components: Array<Exclude<LayoutComponent, LayoutContainer>>; accentColor?: number; spoiler?: boolean }
  export type LayoutComponent = LayoutContainer | LayoutSection | LayoutText | LayoutGallery | LayoutFile | LayoutSeparator | Row;
  /** A picture id from this bot and server may replace an image URL in embeds or layout media. */
  export type Message = string | OutgoingMessage;

  /** A file to attach: its bytes (a Uint8Array, or base64), an image the bot made, or a file it fetched. */
  export type BotFile = { name: string; data: Uint8Array | string; contentType?: string } | Image | FetchedFile | RecordingFile;

  /**
   * A picture or other file ctx.fetch got (`response.file`): attach it, pass it to ctx.ai's `images`, or read it
   * (ctx.files), in the same event.
   */
  export interface FetchedFile {
    handle: string;
    name: string;
    contentType: string;
    size: number;
  }

  /** An image `ctx.images` made (`generate`, `renderSvg`, or `encodePng`): attach it (`files: [image]`, rename with `{ ...image, name }`), read it (`ctx.files`), or edit it again, in the same event. */
  export interface Image {
    handle: string;
    name: string;
    contentType: string;
    size: number;
    width: number;
    height: number;
  }

  export interface ImageRequest {
    /** What to make, or how to change `images`: 32,000 characters at most. */
    prompt: string;
    /** "1024x1024" by default. */
    size?: "1024x1024" | "1536x1024" | "1024x1536";
    /** "medium" by default; "high" can take over a minute. */
    quality?: "low" | "medium" | "high";
    /** Images to edit or combine (4 at most, PNG, JPEG or WebP): a message's attachments, or files. */
    images?: Array<Attachment | BotFile>;
  }

  export interface RenderSvgOptions {
    /** Output width in pixels (integer 1..2048; default: the SVG's own width, capped at 2048). */
    width?: number;
    /** Output height in pixels (integer 1..2048; default: the SVG's own height, capped at 2048). */
    height?: number;
    /** Background fill color (CSS color such as `"#1e1f22"` or `"white"`), flattening transparency. */
    background?: string;
    /** Output file name (e.g. `"rank-card.png"`). Defaults to `"image-N.png"`. */
    name?: string;
  }

  export interface EncodePngInput {
    /** Image width in pixels (integer 1..2048). */
    width: number;
    /** Image height in pixels (integer 1..2048). */
    height: number;
    /** Raw RGBA8 pixel bytes: exactly `width * height * 4` bytes. */
    rgba: Uint8Array | ArrayBuffer;
    /** Output file name (e.g. `"chart.png"`). Defaults to `"image-N.png"`. */
    name?: string;
  }

  export type SqlValue = string | number | bigint | null | Uint8Array;
  export type SqlRow = Record<string, SqlValue>;
  export interface SqlBatchStatement {
    sql: string;
    params?: Array<SqlValue | boolean>;
  }
  export interface SqlBatchResult<T extends object = SqlRow> {
    rows: T[];
    changes: number;
    lastInsertRowid: number | null;
  }
  export interface Sql {
    /** Run one statement: `?` placeholders, parameters after it. */
    exec(sql: string, ...params: Array<SqlValue | boolean>): Promise<{ changes: number; lastInsertRowid: number | null }>;
    /** Rows of one statement; name their shape: `query<{ name: string; points: number }>(...)`. */
    query<T extends object = SqlRow>(sql: string, ...params: Array<SqlValue | boolean>): Promise<T[]>;
    /**
     * Run an array of SQL statements atomically in a single round-trip: if any statement fails, none of the batch's
     * writes are applied. Each entry returns `{ rows, changes, lastInsertRowid }`. Prefer this over sequential
     * `exec`/`query` loops to stay well inside the 30 s event wall-time limit.
     */
    batch(statements: ReadonlyArray<SqlBatchStatement>): Promise<SqlBatchResult[]>;
    /**
     * All or nothing: a throw inside rolls back what `fn` wrote. One inside another is a savepoint: its throw undoes
     * only its own writes (16 deep at most). Run them one after another, each awaited: two side by side (Promise.all)
     * are refused, and one left running past the one around it fails the event.
     */
    transaction<T>(fn: (sql: Sql) => Promise<T>): Promise<T>;
  }

  export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
  export interface Kv {
    /** The value, or undefined when there is none. */
    get<T = Json>(key: string): Promise<T | undefined>;
    set(key: string, value: Json): Promise<void>;
    delete(key: string): Promise<void>;
    /** Entries whose key starts with `prefix`, by key, `limit` (1000) at most. */
    list<T = Json>(prefix?: string, limit?: number): Promise<Array<{ key: string; value: T }>>;
  }

  export interface FetchResponse {
    status: number;
    ok: boolean;
    headers: Record<string, string>;
    /** The body as text; "" when it isn't text (then it is `file`). */
    body: string;
    /** A body that isn't text (a picture, a PDF, by its content type): kept as a file of the event, never as text. */
    file?: FetchedFile;
    text(): Promise<string>;
    json<T = unknown>(): Promise<T>;
  }

  /** What ctx.files.info says of a file: a picture's (PNG, JPEG, GIF or WebP) format and pixels, read from its header. */
  export interface FileInfo {
    name: string | null;
    contentType: string | null;
    size: number;
    image?: { format: "png" | "jpeg" | "gif" | "webp"; width: number; height: number };
  }

  export interface AiRequest {
    prompt?: string;
    messages?: Array<{ role: "user" | "assistant"; content: string }>;
    system?: string;
    /** @deprecated Ignored: every bot's AI runs on the model camelBots picks. */
    model?: string;
    /** Ask for a JSON object: it comes back as `json` (one the model wrote as its text counts). */
    json?: boolean;
    /** Audio attachments or recording files (5 at most), transcribed first: the model reads their transcripts before the prompt. */
    audio?: Array<Attachment | RecordingFile>;
    /**
     * Images the model sees (4 at most; PNG, JPEG, GIF or WebP, 5 MiB each, and files 4 MiB in all): a message's
     * attachments, or files. A prompt, messages or audio says what to do with them.
     */
    images?: Array<Attachment | BotFile>;
  }

  /** ctx.decide: a yes/no question or statement; the answer's `noul` is the probability it is true. `criteria`: what counts as yes, and as no. */
  export interface NoulQuestion { type: "noul"; instructions: string; criteria?: { true?: string; false?: string } }
  /** ctx.decide: one of 2 to 255 options, `{ option: description }` ("" judges it by its name). */
  export interface ChoiceQuestion { type: "choice"; instructions: string; criteria: Record<string, string> }
  /** ctx.decide: a level on a scale of 2 to 10, lowest first; the answer's `score` is the expected level from 0 (may be fractional). */
  export interface ScoreQuestion { type: "score"; instructions: string; criteria: readonly string[] }
  export type DecisionQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;
  /** Questions by id (letters, digits, `_`, `-`; 32 at most): define shared ones with `satisfies Questions`. */
  export type Questions = Record<string, DecisionQuestion>;
  /** What the questions are about: text (a message), or JSON. 64,000 characters at most. */
  export type DecisionState = string | { [key: string]: Json } | Json[];
  /** A question's answer, typed by its question: probabilities are calibrated, so act on thresholds (`noul > 0.9`). */
  export type DecisionAnswer<Q extends DecisionQuestion = DecisionQuestion> =
    Q extends { type: "noul" } ? { type: "noul"; noul: number }
    : Q extends { type: "choice"; criteria: infer C } ? { type: "choice"; choice: keyof C & string; confidence: number; probabilities: Record<keyof C & string, number> }
    : Q extends { type: "score" } ? { type: "score"; score: number; confidence: number; probabilities: number[] }
    : never;
  export type DecisionAnswers<Q extends Questions> = { [K in keyof Q]: DecisionAnswer<Q[K]> };
  /** A batch's item: its answers, or why it alone failed (the others still answer; a failed one isn't billed). */
  export type DecisionResult<Q extends Questions> = { answers: DecisionAnswers<Q>; error?: undefined } | { error: { message: string }; answers?: undefined };

  /** Native public game-server queries. Read read_guide games before using these. */
  export interface Games {
    /**
     * Real read-only queries, also in preview. Defaults: Java 25565 (SRV when port omitted), Bedrock 19132,
     * Source/CS2 query port 27015, FiveM 30120; ports 1024 to 65535. Public hostname/IP only; no URL. Private DNS answers are refused.
     * At most 3 seconds; shared 45-second cache. Unreachable/invalid replies give online:false; bad input,
     * private addresses and limits throw. 60 calls/bot/minute, 300/owner, 1000/node (cache hits count).
     * Source player names are best effort; compressed Source replies are unsupported. No manifest flag needed.
     */
    status(query: { kind: "minecraft" | "bedrock" | "source" | "fivem"; host: string; port?: number }): Promise<GameStatus>;
  }

  export interface GameStatus {
    online: boolean;
    name?: string;
    motd?: string;
    players: { online: number; max: number; sample?: Array<{ name: string; id?: string }> };
    version?: string;
    map?: string;
    /** Query wall time, including DNS; a cached result keeps its original latency. */
    latencyMs: number;
    /** Selected game-specific fields, at most 8 KiB; strings 1024 characters, arrays 20 items. */
    raw?: Record<string, unknown>;
  }

  /** RSS/Atom and YouTube feeds. Public HTTPS URLs only. 20 subscriptions per bot, 100 per owner.
   * Other people's servers and DMs share 10 per bot and 50 across the owner's bots.
   * Shared polling every 5-15 minutes; errors back off to 6 hours. A first poll sends no old items; later, up to 10 new a poll.
   * read is cached for 5 minutes; 30 reads per owner per minute. Feeds may refuse our IP: errors are reported,
   * never bypassed. No AI charge for fetching; a feed handler's AI calls use its normal budget.
   */
  export interface Feeds {
    /** Start watching; an existing URL keeps its baseline. Names are optional, at most 64 characters. */
    watch(url: string, name?: string): Promise<void>;
    /** Stop a dynamic watch. Manifest feeds must be removed from the manifest. */
    unwatch(url: string): Promise<void>;
    list(): Promise<FeedSubscription[]>;
    /** Latest 50 items, newest first. Summaries are plain text, at most 4000 characters. */
    read(url: string): Promise<FeedItem[]>;
  }
  export interface FeedSubscription { url: string; name?: string }
  export interface FeedItem {
    id: string; title: string; link: string; published: string | null; author: string | null;
    summary: string; image?: string;
  }
  /** A newly seen item. No channel or person: send to a channel saved by your bot with ctx.discord.send. */
  export interface FeedEvent {
    kind: "feed"; bot: string; at: number; guild: null; channel: null; user: null;
    feed: FeedSubscription; item: FeedItem;
  }

  export interface Ctx {
    /** Read-only settings snapshot, consistent throughout this event. */
    readonly config: Readonly<ConfigValues>;
    /** The bot's current name on the shared app ("mochi" for /mochi end), or "" on its own app (/end). */
    readonly commandPrefix: string;
    /** True when this server was reached through the bot's public link, or when the bot is on its own app and the server's Discord owner is not on the owner's side (the bot's owner or one of its editors). False with no server. Looked up only for code that names `othersServer`. */
    readonly othersServer: boolean;
    webhooks: WebhookApi; crypto: WebhookCrypto;
    feeds: Feeds;
    /** Answer the event: a reply to a message, or the response to a command or component. */
    reply(message: Message): Promise<{ id: Snowflake | null }>;
    /** Discord: messages, channels, members and servers (the Discord interface, and the four it extends). */
    discord: Discord;
    /** The bot's database. With storage: "server": the event's server's database, or the shared one when the event has no server. */
    sql: Sql;
    /** JSON values by key, in a `kv` table of the same database. */
    kv: Kv;
    /** The bot-wide database with storage: "server" (without it, the same database as ctx.sql). A transaction covers one database only. */
    shared: { sql: Sql; kv: Kv };
    /**
     * https only, to the public internet; 10 s, 60 requests and 200 MiB a minute. Text (`body`) is 1 MiB at most. A
     * picture, video or other file comes as `file` (20 MiB at most, and 48 MiB of an event's files), kept by camel, not in
     * the bot's memory: attach it (`files: [res.file]`: re-post an attachment by fetching its `url`), show it to ctx.ai
     * (`images: [res.file]`) or read it (ctx.files).
     */
    fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<FetchResponse>;
    /** The bot's secrets: placeholders filled only by ctx.fetch to their allowed hosts (Secrets). */
    secrets: Secrets;
    games: Games;
    /**
     * A language model's answer, billed to the owner's shared bots pool, then their credits. It throws when the model hasn't
     * answered 5 s before the event's longest time (120 s; a backlogged bot's background event, 30 s), leaving time to catch it and reply.
     * `error.limit` is "day" when its owner's AI is used up (a preview's builder budget too).
     * `error.backAt` is when the AI comes back by itself (epoch ms), when known.
     */
    ai(request: string | AiRequest): Promise<{ text: string; json?: unknown }>;
    /**
     * Transcribe an audio attachment (a voice message's): 25 MB and 30 minutes at most, billed to the AI budget.
     * `language` (ISO 639-1) is detected when left out; `prompt` hints names and jargon.
     */
    transcribe(attachment: Attachment | RecordingFile, options?: { language?: string; prompt?: string }): Promise<Transcript>;
    /** Files' bytes and pictures' sizes: an attachment (fetched as ctx.fetch fetches), or a file of this event. */
    files: {
      /** Its bytes, 8 MiB at most. */
      read(file: Attachment | BotFile): Promise<Uint8Array>;
      /** Its name, type and size, and a picture's format, width and height (from its header; nothing is decoded). */
      info(file: Attachment | BotFile): Promise<FileInfo>;
    };
    images: {
      /**
       * Make an image, or edit `images`, billed to the AI budget (about $0.01 at medium, $0.05 at high); about 10 s.
       * Throws as ctx.ai does, 5 s before the event's time limit at the latest, so the handler can still answer.
       */
      generate(request: ImageRequest): Promise<Image>;
      /**
       * Render an SVG string to a crisp PNG file: fast, deterministic, and free (no AI cost). Use it for welcome, rank
       * and ID cards, leaderboards, banners, charts and badges, never hand-written pixel loops or PNG encoders.
       *
       * Text from people (names, nicknames): `<textbox x y width height font-size="…">text</textbox>` fits it into the
       * box, shrinking long text, and draws mixed scripts. Give a one-line field a box one line tall, put `font-size` on
       * the textbox (not on tspans), never set `direction` or `unicode-bidi`, and XML-escape every value
       * (`&`, `<`, `>`, `"`, `'`). Devanagari draws as `?` for now.
       *
       * `<image href>` takes `#fragment` refs, inline `data:image/png` or `image/jpeg` base64 URIs, and:
       * - `asset:NAME`: a picture saved for this bot (camel-builder's `save_image_asset`), like a card's template;
       * - a `pic_` id: a picture this server's admins picked in a `type: "picture"` setting, in that server's events
       *   (a test run's own pictures in a test run). A card drawn with one can only be posted in that server, or DMed
       *   to one of its members through it; anywhere else it is left out with a warning in the logs. Its bytes can't
       *   be read directly: `ctx.files.read`, image edits, emoji or sticker images and `ctx.agent().send` refuse it
       *   (`ctx.ai` takes it). Once posted, it is a Discord message like any other: a bot with `history` or `pins` can
       *   read its attachment back;
       * - a Discord avatar or server icon link as the platform gives it (`event.user.avatar`): drawn at 256 px, or as
       *   a default avatar when it can't be fetched. Each new download counts toward `ctx.fetch`'s 60 requests a
       *   minute; past that, or while Discord's CDN asks us to wait, the default avatar is drawn.
       * Put attribute values in quotes, with a space between attributes: SVG is XML.
       *
       * In one SVG: at most 16 different references, and at most 16 different pictures counting your own `data:`
       * images. What the references load: at most 4 MB, each different picture counted once however often it is drawn,
       * and at most 4,194,304 pixels, counted each time a picture is drawn. At most 256 `<use>` elements, and what they
       * copy, counting copies inside copies, is at most 10,000 elements and 256 KiB of SVG in all. Place each `<image>`
       * directly: a `<use>` can't copy one, and none can be inside a `<pattern>`, `<mask>` or `<symbol>`. Patterns,
       * masks and clip paths don't nest: none can use one inside it, and `<style>` can point at one only when the SVG
       * has just one. `<marker>`, the `marker` properties and `<tref>` are refused. In one event: at most 16 different
       * avatar or icon links, each fetched once, and renders run one at a time. Any other link (`http:`, `https:`,
       * `file:`) and XML `<!DOCTYPE`/`<!ENTITY` are refused. At most 256 KiB of SVG (before pictures go in), 64 KiB of
       * CSS in `<style>` (text only, no elements inside), 2048x2048 pixels (4,194,304 total), 8 MiB PNG output, and 16
       * renders per event (shared with `encodePng`).
       * ```ts
       * const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
       *   .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
       * const avatar = event.user.avatar ?? "https://cdn.discordapp.com/embed/avatars/0.png";
       * const card = await ctx.images.renderSvg(
       *   `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="300">
       *      <image href="asset:welcome" width="800" height="300"/>
       *      <defs><clipPath id="av"><circle cx="150" cy="150" r="100"/></clipPath></defs>
       *      <image href="${esc(avatar)}" x="50" y="50" width="200" height="200" clip-path="url(#av)"/>
       *      <textbox x="290" y="120" width="460" height="60" font-size="48" fill="#ffffff">${esc(event.user.name)}</textbox>
       *    </svg>`,
       *   { name: "welcome.png" },
       * );
       * await ctx.reply({ files: [card] });
       * ```
       */
      renderSvg(svg: string, options?: RenderSvgOptions): Promise<Image>;
      /**
       * Encode raw RGBA8 pixel bytes (`width * height * 4` bytes) to a PNG file natively: fast and free (no AI cost).
       * Use `renderSvg` for cards, banners, charts, and text; use `encodePng` for procedural pixel art or heatmaps.
       * At most 2048x2048 pixels (4,194,304 total), 8 MiB PNG output, and 16 renders per event (shared with `renderSvg`).
       */
      encodePng(input: EncodePngInput): Promise<Image>;
    };
    /**
     * Typed answers from a decision model, not text: yes/no (`noul`), one of a set of options (`choice`) or a level on
     * a scale (`score`), each with calibrated probabilities. About 0.3 s and a fraction of a cent. Draws on its own
     * small daily allowance first ($0.25 by default), then the owner's shared bots pool and credits. Use it to moderate, classify, route,
     * triage or score (spam, toxicity, topic, urgency), acting on thresholds (block above 0.95, flag above 0.8). All of a state's questions go in one call.
     * Throws as ctx.ai does (the budget used, no answer 5 s before the event's time limit, a request it refused).
     * `error.limit` is "day" when its owner's AI is used up. Previews use the builder's daily budget.
     *
     *   const { answers } = await ctx.decide({ state: event.message.content, questions: {
     *     spam: { type: "noul", instructions: "This message is spam or a scam." },
     *     topic: { type: "choice", instructions: "The message's topic.", criteria: { billing: "payments", bug: "something broken", other: "" } },
     *   } });
     *   if (answers.spam.noul > 0.9) await ctx.discord.deleteMessage(event.message.id);
     *
     * `{ items }` asks about up to 100 states at once (a channel's backlog), answered in parallel: `results` in the same
     * order, each item's `answers` or its own `error`.
     */
    decide<const Q extends Questions>(request: { state: DecisionState; questions: Q }): Promise<{ answers: DecisionAnswers<Q> }>;
    decide<const Q extends Questions>(request: { items: Array<{ state: DecisionState; questions: Q }> }): Promise<{ results: Array<DecisionResult<Q>> }>;
    /**
     * Schedules and alarms the bot sets itself, each running the `schedule` handler with its name. Schedules and alarms
     * share names: setting a name replaces what had it (but a manifest schedule's), and `cancel` removes either.
     */
    schedule: {
      /** Repeat: a five-field cron string in UTC, or an interval of 60000 ms to 31 days; 25 at most. `data`: JSON, 4 KB at most, as `event.data`. */
      every(name: string, every: string | number, data?: Json): Promise<void>;
      /**
       * Fire once (a reminder, a timeout): at a Date or ISO-8601 time, or after a delay in ms; 1 s to a year ahead, to
       * the second (a past time is refused); 200 pending at most. A number is always a delay: a deadline you worked out
       * (`Date.now() + ms`) goes in as `new Date(deadline)`. `data`: JSON, 4 KB at most. The event has `once: true`
       * and `data`. A handler that fails is not retried.
       */
      at(name: string, when: Date | string | number, data?: Json): Promise<void>;
      /** Stop a schedule or alarm; a name with none is fine. */
      cancel(name: string): Promise<void>;
    };
    /** Voice calls (the manifest's `listen`, `speak` and `recordVoice`): the Voice interface. */
    voice: Voice;
    roblox: Roblox;
    twitch: Twitch;
    /** The agent for `key` (1-64 characters); `name` picks a manifest agent (optional with one). */
    agent(key: string, name?: string): Agent;
    /** Into the bot's logs. */
    log(...values: unknown[]): void;
    /**
     * Approximate milliseconds remaining in this event's wall-time budget (starts at 30,000 ms for normal events,
     * 0 once elapsed; zero host RPC overhead). In long loops (e.g. iterating many members, channels, or shops),
     * check `if (ctx.timeLeftMs() < 5_000)` to save a cursor and continue in a fresh 30 s event via
     * `await ctx.schedule.at("job:continue", 1_000, { cursor })`.
     */
    timeLeftMs(): number;
  }

  /**
   * ctx.discord: what a bot does in Discord, one object. Its methods are declared in four interfaces by what they act
   * on (each fits one part of the SDK reference): DiscordMessages, DiscordChannels, DiscordMembers, DiscordServers.
   */
  export interface Discord extends DiscordMessages, DiscordChannels, DiscordMembers, DiscordServers {}

  /** ctx.discord's messages: send, edit, delete, react, delete anyone's, DMs. */
  export interface DiscordMessages {
    /** Post in one of the bot's channels (or the event's). */
    send(channel: Snowflake, message: Message): Promise<{ id: Snowflake }>;
    /** Edit one of the bot's own messages (anyone else's throws): on a component's event, `edit(event.message.id, …)` updates its message. `ephemeral` is ignored: a message stays as private as it was sent. */
    edit(messageId: Snowflake, message: Message, channel?: Snowflake): Promise<void>;
    /**
     * Delete one of the bot's own messages: `delete(event.message.id)` removes a component's message. Anyone else's,
     * such as a message event's, throws "a bot can only delete its own messages", live and in previews alike.
     */
    delete(messageId: Snowflake, channel?: Snowflake): Promise<void>;
    /** React to a message: the event's, by default. */
    react(emoji: string, messageId?: Snowflake, channel?: Snowflake): Promise<void>;
    // Anyone's messages and ordinary DMs need `messages: true` (its servers are asked for Manage Messages). Deletes are in the
    // bot's channels (and the event's), 60 a minute per bot, in the server's audit log with their reason; never
    // another camel bot's message. A message already gone counts as deleted. Past 500 messages deleted in 10 minutes
    // a bot's deletes, bans and kicks are stopped for 30 minutes (they throw, saying until when).
    /** Delete anyone's message in the bot's channels: the event's channel by default. */
    deleteMessage(messageId: Snowflake, channel?: Snowflake, options?: ModerationOptions): Promise<void>;
    /** Delete up to 100 messages at once (a purge), each under 14 days old (Discord's rule; delete older ones one by one). */
    deleteMessages(messageIds: Snowflake[], channel?: Snowflake, options?: ModerationOptions): Promise<void>;
    /**
     * DM a member of one of the bot's servers (10 a minute per bot: past that it waits for room while the event has time, then throws). Discord refuses when they turned off DMs from
     * server members or blocked the app: that throws, with why. A reply to it
     * reaches the bot's message handler on its own app, and on the camel app with the manifest's `dmChat` (without
     * it, the reply isn't sent and the person is told the bot can't read replies). Needs `messages: true`, except to
     * the person of a Chat in DMs click (`event.dmOpened`), who asked for it.
     * Camel's app: owner or people who used the bot in 7 days; except to its owner, no invites and 20 DMs an hour, 100 a day.
     * A server owner also needs no flag: pass options.guild from a timer, or omit it for the event's server.
     * The bot must be in that server. At most one DM attempt per bot and owner every 10 minutes.
     * The cooldown survives restarts and throws when the owner was already DMed in the last 10 minutes.
     */
    dm(user: Snowflake, message: Message, options?: { guild?: Snowflake }): Promise<{ id: Snowflake }>;
    /**
     * Pin a message in the bot's channels (the event's by default), anyone's: needs `pins: true` (its servers are asked
     * for Pin Messages). Discord keeps 250 pins per channel and says in the channel that the app pinned it.
     */
    pin(messageId: Snowflake, channel?: Snowflake, options?: ModerationOptions): Promise<void>;
    unpin(messageId: Snowflake, channel?: Snowflake, options?: ModerationOptions): Promise<void>;
    /** A channel's pins, newest pinned first: 50 (`limit`) pinned before `before` (a pin's pinnedAt). `pins` or `history`. */
    listPins(channel?: Snowflake, options?: { limit?: number; before?: number | string | Date }): Promise<PinnedMessage[]>;
  }

  /** ctx.discord's threads, channels and their permissions, and channel history. */
  export interface DiscordChannels {
    // Threads and channels need `channels: true` in the manifest; fetchMessages needs `history: true`. "The bot's
    // channels" are those it is added to, the channels and threads it made, and threads in either.
    /**
     * A thread in one of the bot's channels: private by default (only its members, and moderators, see it). Its
     * members get added (10 at most). The same create in a retried event returns the first one's thread. Given one of
     * the bot's threads (a button pressed in a ticket), it is made in that thread's channel, as Discord has no thread
     * in a thread (and not from `message`, which is in the thread); a warning in the logs says so. In a forum or
     * media channel it is a post, with `post` its first message.
     */
    createThread(channel: Snowflake, options: ThreadOptions): Promise<{ id: Snowflake }>;
    /**
     * A channel in one of the bot's servers (the event's, by default): text, or a category or voice channel (`type`).
     * Private by default, so only the bot, `members` and `roles` see it, and `permissions` sets anyone's own. With
     * `roles: true` too, addMember, removeMember and setPermissions change who is in it later. 200 the bot made per
     * server at most (deleted ones don't count; Discord holds 50 in a category); the same create in a retried event
     * returns the first one's channel. It is the bot's own, as a channel it is added to: every message there (and in its
     * threads) reaches its message handler, a ticket's included.
     * Creates (threads, channels, roles) go 100 per 20 s per bot: past that one waits for room while the event has time.
     * All Discord actions: 200 per event and 200 per 10 s per bot. Discord's own rate limits and the event deadline
     * still apply; roles also count toward the moderation rate. For a bigger setup, make the rest from an alarm (`ctx.schedule.at("setup", 1000, { left })`).
     *
     * A ticket system (`channels: true` and `roles: true`):
     * ```ts
     * const t = await ctx.discord.createChannel({ name: `ticket-${n}`, category: TICKETS, members: [event.user.id],
     *   roles: [STAFF], permissions: [{ user: event.user.id, allow: ["attach", "embed"] }] }); // store t.id with the ticket
     * await ctx.discord.addMember(t.id, helper);                                          // later: someone else in
     * await ctx.discord.setPermissions(t.id, { user: event.user.id }, { allow: ["view", "history"], deny: ["send"] }); // closed: read-only
     * await ctx.discord.deleteChannel(t.id);                                             // or gone (store a transcript first: fetchMessages)
     * ```
     * Discord lets the bot's app allow or deny only the permissions it has itself in the server (Manage Messages,
     * say, only once the server gives it that).
     */
    createChannel(options: ChannelOptions): Promise<{ id: Snowflake }>;
    /**
     * Into a thread in the bot's channels (one it made, or one under its channels). With `roles: true` too, also into
     * (or out of) a channel it made: they can see, post and read back there. Otherwise a channel's members are set when it is made.
     */
    addMember(threadOrChannel: Snowflake, user: Snowflake): Promise<void>;
    removeMember(threadOrChannel: Snowflake, user: Snowflake): Promise<void>;
    /**
     * A member's or a role's permissions (replacing what they had there; null removes them): in a channel the bot made
     * (`channels` and `roles`; not @everyone's), or in any channel of its servers with `manageChannels`, @everyone's
     * too (`{ role: event.guild }`). Never a bot role's or its own.
     */
    setPermissions(channel: Snowflake, target: { user: Snowflake } | { role: Snowflake }, permissions?: ChannelPermissions | null, options?: ModerationOptions): Promise<void>;
    /** Rename, archive (or reopen) or lock a thread in the bot's channels. */
    editThread(thread: Snowflake, edit: { name?: string; archived?: boolean; locked?: boolean }): Promise<void>;
    /** Delete a channel or thread the bot made, or (with `manageChannels`) any in its servers. */
    deleteChannel(channel: Snowflake, options?: ModerationOptions): Promise<void>;
    // Any channel in the bot's servers needs `manageChannels: true` (its servers are asked for Manage Channels and
    // Manage Roles); a channel it made, `channels` alone (lock and hide with `roles` too). 30 changes a minute; each in
    // the audit log with its reason and in the bot's logs. Past 5 channels deleted (not its own) in 10 minutes a bot's
    // deletes, bans and kicks are stopped for 30 minutes (they throw, saying until when).
    /** A channel's settings and who may do what there (`channels` or `manageChannels`). */
    getChannel(channel: Snowflake): Promise<ChannelInfo>;
    /** Rename it, set its topic, slowmode (seconds), age restriction, category or position. Discord allows 2 renames or topics per 10 minutes. */
    editChannel(channel: Snowflake, edit: ChannelEdit, options?: ModerationOptions): Promise<void>;
    /** Stop @everyone posting there (and in its threads), or let them again; roles allowed to post still can, and so can the bot. */
    lockChannel(channel: Snowflake, options?: ModerationOptions): Promise<void>;
    unlockChannel(channel: Snowflake, options?: ModerationOptions): Promise<void>;
    /** Hide it from @everyone (roles allowed to see it still do, and so does the bot), or show it again. */
    hideChannel(channel: Snowflake, options?: ModerationOptions): Promise<void>;
    unhideChannel(channel: Snowflake, options?: ModerationOptions): Promise<void>;
    /**
     * A new channel like this one: its settings, category and permissions, not its messages (its name by default).
     * A copy of a channel the bot is added to is added too: `/nuke` is clone, then delete the old one.
     */
    cloneChannel(channel: Snowflake, options?: ModerationOptions & { name?: string }): Promise<{ id: Snowflake }>;
    /**
     * One of the bot's channels' messages, oldest first: the newest `limit` (50; 100 at most), or before or after a
     * message. Only the bot's channels (those it is added to or made, and their threads): not a command's channel
     * elsewhere, which throws "this bot isn't added to channel …".
     */
    fetchMessages(channel: Snowflake, options?: { limit?: number; before?: Snowflake; after?: Snowflake }): Promise<FetchedMessage[]>;
  }

  /** ctx.discord's moderation (kick, ban, timeout, nicknames), roles and a member's permissions. */
  export interface DiscordMembers {
    // Moderation needs `moderation: true`, roles `roles: true` (listRoles either; getRole and fetchMember nothing). Only in the bot's
    // servers (`event.guild`), and as Discord's role hierarchy allows: its app's highest role must be above the
    // member's (and above any role it gives, takes or edits), and nobody can act on the server's owner. 120 a minute
    // per bot by default; each is in the server's audit log as "camel bot <name> (<id>): <reason>" and in the bot's logs, and a
    // retried event doesn't do it twice. A bot that bans or kicks more than 20 members in 10 minutes is stopped from
    // bans and kicks for 30 minutes (they throw, saying until when; its owner is told): time out the rest of a raid.
    // Its owner alone (not camel-builder) can raise these for the bot, up to 5 times (60 a minute … 150; the stop's
    // limits likewise), or have actions past the rate wait for room while the event has time instead of throwing:
    // the bot's page, Settings → Safety limits (https://bots.camelai.com/bots/<id>?tab=settings).
    /** Remove a member (they can join again with an invite). Camel's app allows 10 kicks and bans together an hour, 30 a day. */
    kick(guild: Snowflake, user: Snowflake, options?: ModerationOptions): Promise<void>;
    /** Ban a user (a member or not), deleting their recent messages when asked. Camel's app allows 10 kicks and bans together an hour, 30 a day. */
    ban(guild: Snowflake, user: Snowflake, options?: ModerationOptions & { deleteMessageSeconds?: number }): Promise<void>;
    unban(guild: Snowflake, user: Snowflake, options?: ModerationOptions): Promise<void>;
    /** Time a member out: for `until` seconds, or until a Date or ISO time (28 days at most); null or 0 lifts it. */
    timeout(guild: Snowflake, user: Snowflake, until: number | Date | string | null, options?: ModerationOptions): Promise<void>;
    /** Set a member's nickname (32 characters at most); null or "" resets it (Manage Nicknames, with `moderation`). */
    setNickname(guild: Snowflake, user: Snowflake, nick: string | null, options?: ModerationOptions): Promise<void>;
    /** Give or take any role below the app's highest (not @everyone, nor a bot's or an integration's). */
    addRole(guild: Snowflake, user: Snowflake, role: Snowflake, options?: ModerationOptions): Promise<void>;
    removeRole(guild: Snowflake, user: Snowflake, role: Snowflake, options?: ModerationOptions): Promise<void>;
    /** A role in the event's server (or `guild`): 50 the bot made per server at most; the same create in a retried event returns the first one's. */
    createRole(options: RoleOptions): Promise<{ id: Snowflake }>;
    /**
     * A role the bot made, or (with `manageRoles`) any in its servers below the app's highest (not @everyone, nor a
     * bot's or an integration's). `position` orders it among the server's roles (higher is above; 1 is just over
     * @everyone; listRoles gives theirs), below the bot's own role: Discord refuses a place at or above it.
     */
    editRole(role: Snowflake, edit: Partial<Omit<RoleOptions, "guild">> & { position?: number }): Promise<void>;
    /**
     * As editRole. Past 5 roles deleted (not its own) in 10 minutes a bot's deletes, bans and kicks are stopped for 30
     * minutes (they throw, saying until when).
     */
    deleteRole(role: Snowflake): Promise<void>;
    /** The server's roles, highest first (@everyone, whose id is the server's, last). */
    listRoles(guild: Snowflake): Promise<GuildRole[]>;
    /** The app's highest role in this server, or null for only @everyone. Needs `roles` or `moderation`. */
    botRole(guild?: Snowflake): Promise<{ id: Snowflake; name: string; position: number } | null>;
    /**
     * A role's name, whether anyone may mention it, and whether Discord manages it (`managed`: a bot's or an
     * integration's own role, such as Server Booster or a Twitch subscriber role, which nobody can give or take); null
     * when it isn't in the server. Needs no capability. Pass undefined for the event's server (or the bot's only server
     * when the event has none).
     */
    getRole(guild: Snowflake | undefined, role: Snowflake): Promise<{ id: Snowflake; name: string; mentionable: boolean; managed: boolean } | null>;
    /**
     * A member's roles and when they joined; null when they aren't in the server. Needs nothing in the manifest (no
     * permission, no Server Members intent): a staff check by role (`roles.some(…)`) asks servers for nothing.
     */
    fetchMember(guild: Snowflake, user: Snowflake): Promise<GuildMember | null>;
    /**
     * A member's permissions by name, in the server or in one of its `channel`s (its overwrites applied; a thread's
     * are its channel's): every one for the server's owner or an Administrator (check `includes("administrator")`
     * before acting on someone), none in a channel they can't view, only `view` and `history` while they are timed out
     * (as Discord leaves a timed-out member). null when they aren't in the server. Needs `roles` or `moderation`, except
     * in a page call for its own caller in its own server (`call.user.id` in `call.guild.id`). That one, in a channel but
     * the call's own (`call.channel`), still needs a server reached by a public link to have allowed roles or moderation.
     */
    memberPermissions(guild: Snowflake, user: Snowflake, channel?: Snowflake): Promise<CommandPermission[] | null>;
  }

  /** ctx.discord's servers: a server's info, channels, members, presences, invites and audit log; own apps' joins; leaving; voice moves. */
  export interface DiscordServers {
    // Reads of the bot's servers (`guild`: the event's by default, or the bot's only one).
    /** Its name, icon, owner, member and online counts, and boosts: needs nothing in the manifest. */
    getServer(guild?: Snowflake): Promise<ServerInfo>;
    /**
     * Its channels and categories (not threads) that the bot's app can view, as getChannel gives one, in Discord's
     * order (those in no category first, then each category and its channels): needs nothing in the manifest. Changing
     * one keeps its rules: a channel the bot made (`channels`), or any (`manageChannels`). A role's overwrite
     * everywhere: `for (const c of await ctx.discord.listChannels()) await ctx.discord.setPermissions(c.id, { role }, …)`.
     */
    listChannels(guild?: Snowflake): Promise<ChannelInfo[]>;
    /**
     * Its members, by id, `limit` (100; 1000 at most) after `after` (the last id of the page before), to page through
     * all: needs `members: true`, Discord's Server Members intent (the shared camel app has it only while Discord
     * allows; an own app switches it on in its portal). Without it, this throws: count them with getServer.
     */
    listMembers(guild?: Snowflake, options?: { limit?: number; after?: Snowflake }): Promise<GuildMember[]>;
    /**
     * A member's status, custom status and activities (needs `presence: true`): Discord's Presence intent. Works on
     * the bot's own app with Bot > Presence Intent switched on in its Developer Portal (not yet on the shared camel
     * app: it throws there, saying so). Counts as a Discord action.
     */
    getPresence(user: Snowflake, guild?: Snowflake): Promise<MemberPresence>;
    /**
     * Its invites and how often each was used (needs `invites: true`; its servers are asked for Manage Server, which
     * Discord requires). Invite tracking: on a member join, list them and compare with the uses you stored; the one
     * that went up is how they came in (two joins at once can't be told apart; a vanity URL's inviter is null).
     */
    listInvites(guild?: Snowflake): Promise<Invite[]>;
    /** Its audit log, newest first: of an `action`, by a `user`, `before` an entry; `limit` 50 (100 at most). Needs `audit: true`. */
    fetchAuditLog(guild?: Snowflake, options?: { action?: AuditAction; user?: Snowflake; before?: Snowflake; limit?: number }): Promise<AuditEntry[]>;
    /**
     * A link to Discord's screen where someone lets the bot's own app add them to servers (`joinServers: true`; own
     * app only, with its client secret and camel's redirect): send it in a button (`url`). Each lasts 30 minutes.
     * `data` (100 characters, readable by them) comes back in the `authorized` event, which arrives once they allow it.
     */
    authorizeLink(options?: { data?: string }): Promise<{ url: string }>;
    /**
     * Add someone who authorized the bot (an `authorized` event) to one of its servers; `roles` (up to 10; needs
     * `roles: true`) given on joining. `added` false: they were in it already. 10 a minute; past 50 in 10 minutes
     * camel stops it for 30 (its limit against pulling people in en masse). Throws when they never authorized it, or
     * removed it since (send a new link), or the server is one the bot isn't in.
     */
    addToServer(guild: Snowflake, user: Snowflake, options?: { roles?: Snowflake[]; reason?: string }): Promise<{ added: boolean }>;
    /**
     * Leave one of the bot's servers (an owner's `/leave` command: gate it with `requires`): under its own app, the
     * app leaves it; on the camel app, only this bot is removed from it (camelBot stays for the server's other bots).
     * Its events from there stop, and adding it back takes its install link. `left` false when it wasn't in it.
     */
    leaveServer(guild: Snowflake): Promise<{ left: boolean }>;
    /**
     * Replace call.guild.id's commands, only from a ui.methods handler whose call.rights is owner or manager.
     * Returns how people type them, in order: ["/mochi rules"] on Camel's app, ["/rules"] on its own app.
     * At most 10; [] clears them. Save forms with setServerForms first. Throws with words a page can show.
     * Commands and forms together may change 20 times an hour; an unchanged set costs nothing. Own apps may try
     * at most 50 new command names per server per UTC day, retries included. The manifest always wins on release:
     * clashing commands, or last ones that don't fit, are left out. Other nodes see changes within 10 seconds.
     */
    setServerCommands(commands: ServerCommand[]): Promise<string[]>;
    /**
     * Replace call.guild.id's forms, under the same dashboard-action rights as setServerCommands. At most 10 forms,
     * 16 KB of JSON together; {} clears them. Names: 1-32 lowercase letters, digits, - or _. A name also in the
     * manifest overrides that form in this server. Removing a form a stored command names is refused: change the
     * command first. A form changed while open must be opened again before submitting.
     * Previews record both calls and keep their sets for that test-data generation, without writing to Discord.
     */
    setServerForms(forms: Record<string, Modal>): Promise<void>;
    /**
     * Move a member who is in voice to another voice or stage channel of the server, or disconnect them (`channel`
     * null; someone already out of voice is fine): needs `moveMembers: true` (its servers are asked for Move Members
     * and Connect). An AFK mover, a "move everyone to the stage" command. A moderation action: 120 a minute, in the
     * audit log with its reason; past 60 moves and disconnects in 10 minutes a bot's moves, deletes, bans and kicks
     * are stopped for 30 minutes. Throws when they aren't in voice (a move), or as the role hierarchy refuses.
     */
    moveMember(guild: Snowflake, user: Snowflake, channel: Snowflake | null, options?: ModerationOptions): Promise<void>;
    // Emojis and stickers: the lists need nothing; making and deleting need `manageExpressions: true` (its servers are
    // asked for Create Expressions and Manage Expressions). `guild`: the event's server by default. Server slots are
    // Discord's (50 emojis and 5 stickers without boosts). Past 10 emojis and stickers deleted (not its own) in 10
    // minutes a bot's deletes, bans and kicks are stopped for 30 minutes (they throw, saying until when).
    listEmojis(guild?: Snowflake): Promise<ServerEmoji[]>;
    /**
     * A custom emoji in a server: `name` 2-32 letters, digits or _; `roles` keeps it to those roles. To copy ("steal")
     * the custom emojis in a message: `for (const [mention, name] of content.matchAll(/<a?:(\w+):\d+>/g))
     * await ctx.discord.createEmoji({ name, image: mention })`.
     */
    createEmoji(options: { name: string; image: ExpressionImage; roles?: Snowflake[]; guild?: Snowflake }): Promise<ServerEmoji>;
    /** By id or as written (`<:name:id>`). */
    deleteEmoji(emoji: Snowflake | string, options?: ModerationOptions): Promise<void>;
    listStickers(guild?: Snowflake): Promise<ServerSticker[]>;
    /** `tags`: the emoji or words it comes up for ("😂"); `name` 2-30 characters, `description` up to 100. */
    createSticker(options: { name: string; tags: string; description?: string; image: ExpressionImage; guild?: Snowflake }): Promise<ServerSticker>;
    deleteSticker(sticker: Snowflake, options?: ModerationOptions): Promise<void>;
    // Scheduled events (a server's Events tab): listing needs nothing; making them, and changing and deleting those
    // it made, `scheduledEvents: true` (Create Events); anyone's, `manageEvents: true` (Manage Events; past 5 deleted
    // in 10 minutes its deletes, bans and kicks are stopped for 30 minutes). People see who made it as the app.
    /** Its server's events, soonest first. */
    listScheduledEvents(guild?: Snowflake): Promise<ScheduledEvent[]>;
    /** The same create in a retried event returns the first one's. */
    createScheduledEvent(options: ScheduledEventOptions): Promise<ScheduledEvent>;
    /** Change it; `status` "active" starts it, "completed" ends it (once active), "canceled" cancels it (before). */
    editScheduledEvent(event: Snowflake, edit: Partial<Omit<ScheduledEventOptions, "guild">> & { status?: "active" | "completed" | "canceled" }): Promise<ScheduledEvent>;
    deleteScheduledEvent(event: Snowflake): Promise<void>;
  }

  /**
   * The bot's secrets (API keys and tokens its owner added on its page; camel-builder: request_bot_secret), by name:
   * `ctx.secrets.STRIPE_KEY`, undefined until it's added (check, and say which is missing). Each is a stand-in that
   * ctx.fetch alone turns into the value, in the URL, a header or the body: put it there as it is
   * (`headers: { authorization: "Bearer " + ctx.secrets.KEY }`; Basic auth as `"Basic " + id + ":" + secret`, which
   * ctx.fetch encodes). Anywhere else (a reply, a log, the database, ctx.ai) it shows the stand-in, and a value an API
   * sends back is hidden. It can't sign or hash (HMAC).
   */
  export interface Secrets { readonly [name: string]: string | undefined }

  /**
   * Voice channels (needs `listen: true`). Without `speak` the bot joins muted and transcribes: what people say comes
   * to its `speech` handler as text. With `speak: true` the call is realtime: a voice model hears the call and talks
   * with the people there aloud, as the bot's persona: who it is (its name and description), its first agent's
   * instructions, and the join's `style`. For anything beyond talk (facts, its data, actions) the model asks that
   * agent, in one conversation per server's call (key "voice-<server>"), and says its answer in its own words; without
   * an agent it only talks. ctx.reply to a speech event is written in the voice chat, never spoken.
   *
   * `join(channel)`: the bot joins that voice channel (in one of its servers); camel posts a notice in its chat that it
   * is transcribing (and may speak), always: bots can't turn it off. One voice channel per server; joining another moves
   * it. On camel's shared app one camel bot can be in voice per server: join throws while another is. `leave(guild?)`:
   * leaves (the event's server by default); `left` false when it wasn't in voice there. camel also leaves by itself
   * when nobody else is in the channel for a minute, after 30 minutes without speech, after 4 hours, when the bot's AI
   * budget runs out, or when someone disconnects it: the bot's logs say why, and camel says why in the voice channel's
   * chat (not after a disconnect). After a call nobody used (nobody else there, or nobody spoke), `join` from an event
   * no person caused (a schedule) throws for that channel until a person comes into it or asks (a command, a message):
   * don't keep the bot in voice on a schedule; use `autoJoin`. A new version that turns `speak` on or off joins again;
   * one without `listen` leaves.
   * Hearing and talking are billed to the AI budget. A
   * bot's own `/join` and `/leave` commands call these.
   *
   * "Join me": `join()` without a channel joins the voice channel the event's person is in (a command's caller), and
   * throws when they aren't in one. `channelOf(user, guild?)` says which voice channel someone is in now (null when
   * none; the event's server by default). Give a /join's `channel` option `channelTypes: ["voice"]` so Discord's
   * picker lists only voice channels, and leave it optional for "join me":
   *
   *     commands: [{ name: "join", description: "Join your voice channel, or the one you pick",
   *       options: [{ name: "channel", type: "channel", channelTypes: ["voice"], description: "A voice channel" }] }]
   *     // in command(event, ctx):
   *     try { await ctx.voice.join(event.options.channel ? String(event.options.channel) : undefined); await ctx.reply("Joined!"); }
   *     catch (error) { await ctx.reply(`I can't join: ${(error as Error).message}`); }
   *
   * `join(channel?, options?)` takes how it is in the call (VoiceJoinOptions: voice, style, bargeIn, pauseMs,
   * language, vocabulary, only, ignore). They are set as it joins: change them by leaving and joining again (`only`
   * and `ignore` change with a join while it is in). It is in one call per server (Discord's rule), in as many servers
   * as it likes: `list()` says which. Talking, in a group call it answers what is said to it and stays quiet while
   * people talk to each other; with the manifest's `wakeWords` it answers only turns that name it (or a wake word), or
   * come from someone already talking with it.
   *
   * A `speech` handler gets what people said, as transcripts (optional with `speak`, where the model answered
   * already): keep notes, score a game, moderate in text. `stop(guild?)` cuts off what the voice model is saying.
   *
   * Recording (`recordVoice: true`): `record.start({ guild?, tracks?, maxMinutes? })` records the call: `tracks`
   * "mixed" (default, one file) or "speakers" (a file each); `maxMinutes` 1 to 240 (60); 24 MiB at most (a mixed hour
   * is about 7 MB). camel first posts in the voice chat that it records (if it can't, start throws), tells people who
   * join, and says when it stops. `record.stop(guild?)` answers the VoiceRecording, its files this event's. One that
   * ends by itself comes to the `recording` handler. Asking the people recorded for consent is the owner's job.
   *
   *     const rec = await ctx.voice.record.stop();
   *     await ctx.reply({ content: `Recording (${Math.round(rec.seconds / 60)} min)`, files: rec.files });
   */
  export interface Voice extends VoiceOutput {
    join(channel?: Snowflake, options?: VoiceJoinOptions): Promise<{ channel: Snowflake; guild: Snowflake }>;
    channelOf(user: Snowflake, guild?: Snowflake): Promise<Snowflake | null>;
    leave(guild?: Snowflake): Promise<{ left: boolean }>;
    stop(guild?: Snowflake): Promise<{ stopped: boolean }>;
    list(): Promise<VoiceCall[]>;
    record: {
      start(options?: { guild?: Snowflake; tracks?: "mixed" | "speakers"; maxMinutes?: number }): Promise<{ id: string; guild: Snowflake; channel: Snowflake; tracks: "mixed" | "speakers"; maxMinutes: number }>;
      stop(guild?: Snowflake): Promise<VoiceRecording>;
      /** One of the bot's recordings again, its files this event's, until it expires. */
      get(id: string): Promise<VoiceRecording>;
      delete(id: string): Promise<{ deleted: boolean }>;
    };
  }

  /**
   * ctx.roblox: use it, never ctx.fetch to roblox.com (all bots share camel's addresses, and Roblox limits each
   * address; these are cached and wait out its limit). Ids are numbers; null when there is none. A read throws when
   * Roblox's limit is used up for a while ("try again in N s"): say so.
   *
   * - `user(id | "username")` (description, created, banned too); `users(ids)` up to 100 at once (names only).
   * - `avatar(user, { type: "headshot" | "bust" | "full", size: 48 | 60 | 75 | 100 | 150 | 180 | 352 | 420 })`: a PNG
   *   URL for an embed or layout thumbnail.
   * - `groups(user)` with their role in each; `rank(user, group)`: their role there, or null; `group(id)` with its roles.
   * - `game(universeId)`, or `game(placeId, { place: true })` (the number in a roblox.com/games/ link): name,
   *   `playing`, `visits`, `maxPlayers`, `updated`.
   * - Verification: `linked(event.user)` is the Roblox account that person linked on camel's page, or null: send
   *   `await linkUrl()` in a link button ("Link Roblox") and let them press Verify again. One link per person,
   *   every camel bot, made and unlinked by them; no codes to check in the bot. Only for the event's person or members
   *   of the bot's servers. Previews: everyone is linked to Roblox's own account (id 1).
   * - `setRank(group, robloxUser, role, { reason, guild, secret })`: `role` is a rank (1-254) or a role's name. Needs
   *   `robloxRanks: true` and the group's Open Cloud API key (group:write) in the bot's secret ROBLOX_API_KEY (or
   *   `secret`). 120 a minute; past 60 in 10 minutes camel stops it for 30 minutes. `changed` false: they had it.
   *   `guild`: the server it's for, when the event has none.
   * - `erlc(secret?)`: an ER:LC private server (PRC's API), its key in the bot's secret ERLC_SERVER_KEY (or `secret`, or
   *   the manifest's `erlc.secret`): `server()` (name, players, maxPlayers, joinKey), `players()` (team, permission,
   *   callsign, location), `queue()`, `staff()`, `vehicles()`, `logs()` and `joinLogs()`, `killLogs()`, `commandLogs()`,
   *   `modCalls()`, `emergencyCalls()`. One read every 5 s per server, shared. `command(":h hi", { reason, guild })`
   *   needs `erlcCommands: true`; 1 per 5 s per server (PRC's), and past 20 bans, kicks and unbans in 10 minutes camel
   *   stops them for 30 minutes. To act on new log entries, use the `erlc` handler, not a schedule that polls.
   */
  export interface Roblox {
    user(idOrName: number | string): Promise<RobloxUser | null>;
    users(ids: number[]): Promise<RobloxUser[]>;
    avatar(user: number, options?: { type?: "headshot" | "bust" | "full"; size?: number }): Promise<string | null>;
    groups(user: number): Promise<RobloxMembership[]>;
    rank(user: number, group: number): Promise<RobloxRole | null>;
    group(id: number): Promise<RobloxGroup | null>;
    game(id: number, options?: { place?: boolean }): Promise<RobloxGame | null>;
    linked(user: Snowflake | { id: Snowflake }): Promise<RobloxLink | null>;
    linkUrl(): Promise<string>;
    setRank(group: number, user: number, role: number | string, options?: { reason?: string; guild?: Snowflake; secret?: string }): Promise<RankChange>;
    erlc(secret?: string): ErlcServer;
  }
  interface ErlcServer {
    server(): Promise<{ id: string; name: string; ownerId: number; coOwnerIds: number[]; players: number; maxPlayers: number; joinKey: string; accountVerification: string; teamBalance: boolean }>;
    players(): Promise<Array<ErlcPlayerRef & { team: string; permission: string; callsign: string | null; wantedStars: number; location: { x: number; z: number; postal: string; street: string; building: string } | null }>>;
    /** Roblox ids waiting to join, first in line first. */
    queue(): Promise<number[]>;
    staff(): Promise<{ admins: ErlcPlayerRef[]; mods: ErlcPlayerRef[]; helpers: ErlcPlayerRef[] }>;
    vehicles(): Promise<Array<{ name: string; owner: string; plate: string; texture: string; color: string }>>;
    /** The server's recent logs, every kind, oldest first; the others filter them (joinLogs: joins and leaves). */
    logs(): Promise<ErlcEntry[]>;
    joinLogs(): Promise<ErlcEntry[]>;
    killLogs(): Promise<ErlcEntry[]>;
    commandLogs(): Promise<ErlcEntry[]>;
    modCalls(): Promise<ErlcEntry[]>;
    emergencyCalls(): Promise<ErlcEntry[]>;
    command(command: string, options?: { reason?: string; guild?: Snowflake }): Promise<{ message: string }>;
  }

  interface RobloxUser { id: number; name: string; displayName: string; verified: boolean; description?: string; created?: string; banned?: boolean }
  interface RobloxRole { id: number; name: string; rank: number; memberCount?: number }
  interface RobloxMembership { group: { id: number; name: string; memberCount: number; verified: boolean }; role: RobloxRole }
  interface RobloxGroup { id: number; name: string; description: string; owner: { id: number; type: string } | null; created: string; verified: boolean; roles: RobloxRole[] }
  interface RobloxGame {
    id: number; rootPlaceId: number; name: string; description: string; creator: { id: number; name: string; type: string };
    playing: number; visits: number; maxPlayers: number; favorites: number; created: string; updated: string;
  }
  /** A person's linked Roblox account: `via` how they proved it (Roblox's sign-in, or a code in their profile). */
  interface RobloxLink { id: number; name: string; displayName: string; via: "oauth" | "profile"; linkedAt: string }
  interface RankChange { group: number; user: number; from: RobloxRole; to: RobloxRole; changed: boolean }

  /** Why, for the server's audit log: 400 characters at most. */
  export interface ModerationOptions { reason?: string }

  /**
   * Twitch, through camel's Twitch app (no keys needed). `login` is a channel's login or twitch.tv link. Reads are
   * cached (a stream for 30 s) and 60 calls to Twitch a minute: never poll them for go-live, hear it with `twitch`.
   * `follow` adds a channel to those the twitch handler hears (needs `twitch` in the manifest; its events), throwing
   * for a channel Twitch doesn't have; `followed` false when it heard it already. 100 a bot with the manifest's.
   * `following()`: its channels; `status` "pending" until camel hears it (about a minute), "not_found" when gone.
   */
  export interface Twitch {
    /** Who it is and what it streams (title, game; live or not); null when there's no such channel. */
    channel(login: string): Promise<TwitchChannel | null>;
    /** Its live stream now, or null when it's offline. */
    stream(login: string): Promise<TwitchStream | null>;
    /** Its most viewed clips of the last `days` (7; 1-365), `limit` 1-20 (5). */
    clips(login: string, options?: { days?: number; limit?: number }): Promise<Array<{ id: string; url: string; title: string; creator: string; views: number; createdAt: number; thumbnail: string; seconds: number }>>;
    /** Its videos, newest first: `type` archive (past broadcasts), highlight, upload or all (the default); `limit` 1-20 (5). `thumbnail` "" while live. */
    videos(login: string, options?: { type?: "all" | "archive" | "highlight" | "upload"; limit?: number }): Promise<Array<{ id: string; url: string; title: string; type: string; createdAt: number; seconds: number; views: number; thumbnail: string }>>;
    /** Hear this channel. Other people's servers and DMs share 50 of 100 channels per bot and 150 of 300 across the owner's bots. */
    follow(login: string): Promise<{ followed: boolean }>;
    /** Throws for one in the manifest's `twitch.channels`. */
    unfollow(login: string): Promise<{ unfollowed: boolean }>;
    following(): Promise<Array<{ login: string; from: "manifest" | "follow"; status: "listening" | "pending" | "not_found" }>>;
  }

  /** Times are epoch ms; `url`s are twitch.tv pages. `broadcasterType`: "partner", "affiliate" or "". */
  export interface TwitchChannel { id: string; login: string; name: string; url: string; avatar: string; description: string; broadcasterType: string; createdAt: number; title: string; game: string; tags: string[]; language: string }
  /** `thumbnail`: 1280x720, a new URL every 5 minutes. */
  export interface TwitchStream { id: string; login: string; name: string; url: string; title: string; game: string; viewers: number; startedAt: number; thumbnail: string; tags: string[]; language: string; mature: boolean }

  /** What a role (or a channel's overwrite) may allow. Administrator, Manage Server and Manage Webhooks are never a bot's to give. */
  export type RolePermission =
    | "view" | "send" | "history" | "react" | "attach" | "embed" | "threads" | "createThreads" | "externalEmojis" | "useCommands"
    | "connect" | "speak" | "mentionEveryone" | "manageMessages" | "manageThreads" | "manageChannels" | "manageRoles"
    | "manageNicknames" | "changeNickname" | "kick" | "ban" | "timeout";
  /** What a command may require: a role's permissions, or Manage Server or Administrator. */
  export type CommandPermission = RolePermission | "manageServer" | "administrator";
  /** What a channel overwrite allows or denies (a channel's own permissions). */
  export type ChannelPermission = Exclude<RolePermission, "manageChannels" | "manageRoles" | "manageNicknames" | "changeNickname" | "kick" | "ban" | "timeout">;
  export interface ChannelPermissions { allow?: ChannelPermission[]; deny?: ChannelPermission[] }

  export interface RoleOptions {
    /** 1-100 characters. */
    name: string;
    /** The event's server by default (or the bot's only one). */
    guild?: Snowflake;
    /** 0xRRGGBB. */
    color?: number;
    /** Shown apart in the member list. */
    hoist?: boolean;
    mentionable?: boolean;
    /** None by default. */
    permissions?: RolePermission[];
  }

  export interface GuildRole {
    id: Snowflake;
    name: string;
    color: number;
    /** Higher is above. */
    position: number;
    hoist: boolean;
    mentionable: boolean;
    /** A bot's or an integration's: nobody gives or takes it. */
    managed: boolean;
    /** What it allows, by name: `administrator` is every permission. */
    permissions: CommandPermission[];
  }

  export interface GuildMember {
    id: Snowflake;
    /** Their name in the server. */
    name: string;
    /** Their avatar's URL (their server avatar first). */
    avatar: string;
    bot: boolean;
    /** Their roles' ids (@everyone not among them). */
    roles: Snowflake[];
    /** Epoch ms. */
    joinedAt: number;
    /** Epoch ms, while they are timed out. */
    timedOutUntil?: number;
    /** The server tag their profile shows, when they show one. */
    serverTag?: ServerTag;
  }

  /**
   * A server tag someone shows on their profile (Discord's "primary guild"): its text ("CAML"), the server it stands for
   * (often not one of the bot's), and its badge's URL. Absent when they show none.
   */
  export interface ServerTag { text: string; guild: Snowflake; badge?: string }

  export interface ThreadOptions {
    /** 1-100 characters. */
    name: string;
    /** true by default (false with `message`). */
    private?: boolean;
    members?: Snowflake[];
    /** Start a public thread from this message of the channel. */
    message?: Snowflake;
    /** Minutes idle before it archives itself: 60, 1440 (the default), 4320 or 10080. */
    autoArchive?: 60 | 1440 | 4320 | 10080;
    /**
     * In a forum or media channel, where a thread is a post (public, `name` its title): its first message, which
     * Discord needs (content, embeds, rows, files or a layout). Left out, the post's text is its name.
     */
    post?: Message;
  }

  /** A channel as getChannel gives it. */
  export interface ChannelInfo {
    id: Snowflake;
    guild: Snowflake;
    name: string;
    type: "text" | "voice" | "category" | "announcement" | "stage" | "forum" | "media" | "thread" | "other";
    topic: string | null;
    category: Snowflake | null;
    /** Seconds between a member's messages (0: off). */
    slowmode: number;
    nsfw: boolean;
    position: number;
    /** Members' and roles' own permissions there; @everyone is the role whose id is the server's. */
    overwrites: Array<({ user: Snowflake } | { role: Snowflake }) & { allow: ChannelPermission[]; deny: ChannelPermission[] }>;
  }

  /** `slowmode` 0-21600 seconds; `topic` or `category` null clears it. */
  export interface ChannelEdit { name?: string; topic?: string | null; slowmode?: number; nsfw?: boolean; category?: Snowflake | null; position?: number }

  export interface ChannelOptions {
    /** 1-100 characters (a text channel's Discord lowercases, spaces made dashes). */
    name: string;
    /**
     * "text" by default; "category" (channels go under it with `category: id`), "voice", "stage", "announcement" and
     * "forum" (the last two only in a Community server). Members and roles let into a voice channel may connect and speak.
     */
    type?: "text" | "voice" | "category" | "announcement" | "stage" | "forum";
    /** The event's server by default (or the bot's only one). */
    guild?: Snowflake;
    /** A category of that server to put it under. */
    category?: Snowflake;
    topic?: string;
    /** true by default: hidden from everyone but the bot, `members` and `roles`. */
    private?: boolean;
    /** Who can see, post and read back there: 25 members and roles at most, with `permissions`. */
    members?: Snowflake[];
    roles?: Snowflake[];
    /**
     * A member's or a role's own allow and deny there (on top of `members` and `roles` for those): never @everyone's,
     * a bot role's or the bot's own. `[{ role: staff, allow: ["manageThreads"] }, { user, deny: ["attach"] }]`.
     */
    permissions?: Array<({ user: Snowflake } | { role: Snowflake }) & ChannelPermissions>;
  }

  /** A message `fetchMessages` read back. */
  export interface FetchedMessage {
    id: Snowflake;
    content: string;
    author: { id: Snowflake; name: string; avatar: string; bot: boolean };
    /** Epoch ms. */
    at: number;
    editedAt?: number;
    replyTo?: Snowflake;
    attachments?: Attachment[];
    embeds?: ReceivedEmbed[];
    stickers?: MessageSticker[];
  }

  /** A pinned message (listPins): `pinnedAt`, epoch ms. */
  export interface PinnedMessage extends FetchedMessage { pinnedAt: number }

  export type StickerFormat = "png" | "apng" | "lottie" | "gif";
  /** A sticker on a message: `url`, its image (null for a Lottie one, which only Discord's own servers have). */
  export interface MessageSticker { id: Snowflake; name: string; format: StickerFormat; url: string | null }
  /** A server's custom emoji: `mention` writes it in a message (`<:name:id>`) or reacts with it; `mine`: the bot made it. */
  export interface ServerEmoji { id: Snowflake; name: string; animated: boolean; url: string; mention: string; roles: Snowflake[]; available: boolean; mine: boolean }
  /** A server's sticker: `url`, its image (null for a Lottie one); `mine`: the bot made it. */
  export interface ServerSticker { id: Snowflake; name: string; description: string; tags: string; format: StickerFormat; url: string | null; available: boolean; mine: boolean }
  /**
   * An emoji's or sticker's image: a message's attachment or sticker, a server emoji (or its `url`), a custom emoji as
   * messages write it (`"<:name:id>"`, copied from another server: steal), a file from ctx.fetch or ctx.images.generate,
   * or bytes (`{ data }`). Emojis: PNG, JPEG, GIF or WebP, 256 KiB at most. Stickers: PNG, APNG or GIF, 512 KiB.
   */
  export type ExpressionImage = Attachment | MessageSticker | ServerEmoji | FetchedFile | Image | { data: Uint8Array | string; name?: string } | string;
  /**
   * A server's scheduled event (its Events tab): in a voice or stage `channel`, or at a `location` (a place or a link).
   * Times are epoch ms; `interested`: people who said they're interested; `url` opens it; `mine`: the bot made it.
   */
  export interface ScheduledEvent {
    id: Snowflake; guild: Snowflake; name: string; description: string | null; start: number; end: number | null;
    channel: Snowflake | null; location: string | null; status: "scheduled" | "active" | "completed" | "canceled";
    creator: Snowflake | null; interested: number; url: string; mine: boolean;
  }
  /**
   * A scheduled event to make: `start` (a Date, an ISO time or epoch ms, in the future) and `end`; a voice or stage
   * `channel` of the server, or a `location` (an hour long when no `end`). `guild`: the event's server by default.
   */
  export interface ScheduledEventOptions {
    name: string; start: Date | number | string; end?: Date | number | string | null; description?: string | null;
    channel?: Snowflake; location?: string; guild?: Snowflake;
  }

  export interface AgentSendOptions {
    stream?: boolean | { channel: Snowflake };
    /** Who the turn is for, when not the event's person (a voice speaker). In a DM it's always the person there. */
    user?: { id: string; name: string };
    maxUsd?: number;
    data?: Record<string, string>;
    /** Audio attachments or recording files (5 at most), transcribed before the turn starts: the agent reads their transcripts first. */
    audio?: Array<Attachment | RecordingFile>;
    /**
     * Images the agent sees (4 at most; PNG, JPEG, GIF or WebP, 5 MiB each, and files 4 MiB in all): a message's
     * attachments, or files. They may come alone (`text` ""), or with words saying what to do with them; they stay in
     * the conversation.
     */
    images?: Array<Attachment | BotFile>;
  }

  export interface Agent {
    /** Start a turn and return once it is accepted; the answer streams and comes as an agent event. `text` may be "" with audio or images.
     * `error.limit` is "day" when its owner's AI is used up (a preview's builder budget too). */
    send(text: string, options?: AgentSendOptions): Promise<{ turn: string }>;
    stop(): Promise<void>;
    reset(): Promise<void>;
  }

  type Handler<E> = (event: E, ctx: Ctx) => Promise<unknown> | unknown;

  /** A bot's default export: `export default { async message(event, ctx) {} } satisfies Bot`. Every handler is optional. */
  export interface Bot {
    /** Saved settings already apply; failure here does not undo them. */
    configChanged?: Handler<ConfigChangedEvent>;
    message?: Handler<MessageEvent>;
    command?: Handler<CommandEvent>;
    interaction?: Handler<InteractionEvent>;
    feed?: Handler<FeedEvent>;
    schedule?: Handler<ScheduleEvent>;
    webhook?: Handler<WebhookEvent>;
    agent?: Handler<AgentEvent>;
    /** Reactions added and removed (with `reactions: true`). */
    reaction?: Handler<ReactionEvent>;
    /** Members joining and leaving (with `members: true`). */
    member?: Handler<MemberEvent>;
    /** Messages edited and deleted in its channels (with `edits: true`). */
    messageEdited?: Handler<MessageEditedEvent>;
    messageDeleted?: Handler<MessageDeletedEvent>;
    /** Voice channel joins, leaves and moves (with `voice: true`). */
    voice?: Handler<VoiceEvent>;
    /** Its servers boosted (with `boosts: true`). */
    boost?: Handler<BoostEvent>;
    /** New audit log entries (with `audit: true`). */
    audit?: Handler<AuditEvent>;
    /** What people say in the voice channel it joined, as transcripts (with `listen: true`; optional with `speak`, whose voice model answered already). */
    speech?: Handler<SpeechEvent>;
    /** A recording that ended by itself (its limit, or the call ended), with its files (needs `recordVoice: true`). */
    recording?: Handler<RecordingEvent>;
    /** New ER:LC log entries (the manifest's `erlc`). */
    erlc?: Handler<ErlcEvent>;
    /** Someone authorized it to add them to servers (with `joinServers: true`). */
    authorized?: Handler<AuthorizedEvent>;
    /** Members' custom statuses changing, and their coming online or going offline (with `presence: true`). */
    presence?: Handler<PresenceEvent>;
    /** A Twitch channel it hears went live or offline (with `twitch`). */
    twitch?: Handler<TwitchEvent>;
  }

  /** A tool for the bot's agents: `export const tools = { name: {...} } satisfies Tools`. */
  export interface Tool<Args = any> {
    description: string;
    /** JSON Schema of the arguments' object. */
    input: { type: "object"; [key: string]: unknown };
    /** ms: 30,000 by default, 120,000 at most. */
    timeoutMs?: number;
    /** CPU ms: 5,000 by default, 10,000 at most. */
    cpuMs?: number;
    /**
     * What a streamed answer shows while this tool runs, in the bot's language: one line of 80 characters at most,
     * like "🎨 Desenhando…". Without it the line is "🛠 " and the tool's name.
     */
    working?: string;
    /** Returns JSON for the model (64 KB at most); a throw is the call's error. */
    run(args: Args, ctx: Ctx, call: ToolCall): Promise<unknown> | unknown;
  }
  export type Tools = Record<string, Tool>;

  export type PageAccess = "owner" | "guildAdmin" | "member";
  export type PageRights = "owner" | "manager" | "member";
  /** Trusted server context, never taken from args. Filter rows by call.guild.id. */
  export interface PageCall {
    id: string;
    user: { id: string; name: string };
    /**
     * "owner": the bot's owner or an editor, in any server but one that added the bot through its link. Any other
     * rights keep the handler's Discord and voice calls in call.guild.id: another server's channels, threads, messages
     * and roles throw, and `dm` reaches only that server's members.
     */
    rights: PageRights;
    guild: { id: string; name: string };
    channel: string | null;
    surface: "web" | "activity";
    /** Where the call came from: checked when the session started and before every method; reads don't check it again. */
    instance: string | null;
    preview: boolean;
    /**
     * Say no, in words the person who pressed can read: `call.refuse("You need Ban Members")`. It stops the handler,
     * undoes its database writes, and the page shows those words (plain text, cut at 200 characters). Works in a data
     * handler too. A Discord action already taken can't be undone, so check first, act after. Anything else thrown is a crash.
     * Never pass an error's message: it can hold addresses or database text, and the words reach every viewer.
     */
    refuse(text: string): never;
  }
  /** Closed JSON Schema subset for page arguments and results. */
  export type JsonSchema = { title?: string; description?: string; enum?: readonly Json[] } & (
    | { type: "null" | "boolean" }
    | { type: "string"; minLength?: number; maxLength?: number }
    | { type: "number" | "integer"; minimum?: number; maximum?: number }
    | { type: "array"; items: JsonSchema; minItems?: number; maxItems?: number }
    | { type: "object"; properties?: Record<string, JsonSchema>; required?: readonly string[]; additionalProperties?: false }
  );
  export interface PageHandlerSpec { access: PageAccess; input: JsonSchema; output?: JsonSchema }
  export interface BotUi { data: Record<string, PageHandlerSpec>; methods: Record<string, PageHandlerSpec> }
  export interface PageHandler<Args = any> {
    /** Defaults to owner; guildAdmin means Manage Server. */
    access?: PageAccess;
    /** Defaults to an empty object. Treat arguments as untrusted. */
    input?: JsonSchema;
    output?: JsonSchema;
    /** Data only reads; methods change state. Results are at most 64,000 JSON characters. */
    run(args: Args, ctx: Ctx, call: PageCall): Promise<unknown> | unknown;
  }
  /** export const ui = { data: {...}, methods: {...} } satisfies Ui. */
  export interface Ui {
    data?: Record<string, PageHandler>;
    methods?: Record<string, PageHandler>;
  }


  export interface AgentConfig {
    instructions: string;
    /** @deprecated Ignored: every bot's AI runs on the model camelBots picks. */
    model?: string;
    thinking?: "off" | "minimal" | "low" | "medium" | "high";
    /** images: `generate_image`; an image the agent presents is attached to its streamed reply. */
    builtins?: Array<"web" | "code" | "files" | "images">;
    tools?: string[];
    /** Per turn: maxSeconds 30-1,800 (600 by default), maxUsd. */
    limits?: {
      maxSeconds?: number;
      maxUsd?: number;
      /** the most tokens of context a model request in this agent's turns keeps; older context is summarized. 20,000 to 1,000,000; default: camel's */
      contextTokens?: number;
    };
  }

  export interface CommandOption {
    name: string;
    description: string;
    /** user, channel, role and mentionable (a user or a role) give ids; attachment, the file. */
    type: "string" | "integer" | "number" | "boolean" | "user" | "channel" | "role" | "mentionable" | "attachment";
    required?: boolean;
    choices?: Array<{ name: string; value: string | number }>;
    /** attachment: which files the picker offers, 10 at most: "image", "video", "audio" or extensions such as ".pdf". */
    fileTypes?: string[];
    /** channel: which channels the picker offers (all by default): `["voice"]` for a /join's channel. */
    channelTypes?: ChannelKind[];
  }
  /** A form: a title (45 characters) and 1-5 fields. */
  export interface Modal {
    title: string;
    fields: ModalField[];
  }
  /** A field's id (1-40 letters, digits, - or _), label (45) and an optional description under it (100). */
  interface ModalFieldBase { id: string; label: string; description?: string }
  export interface ModalOption { label: string; value: string; description?: string; default?: boolean }
  /** A choice of a modal's `select` field: also accepts `emoji` (Unicode `"📁"` or custom `"<:name:id>"` / `"<a:name:id>"`). */
  export interface ModalSelectOption extends ModalOption { emoji?: string }
  /**
   * Inputs are required by default. Where each comes in the submit: text and radio in `fields`; select, member, role,
   * mentionable and channel selects and checkboxes (a group) in `selected`; checkbox in `checked`; file in `files`.
   */
  export type ModalField =
    | (ModalFieldBase & { type?: "input"; style?: "short" | "paragraph"; required?: boolean; placeholder?: string; min?: number; max?: number; value?: string })
    | (ModalFieldBase & { type: "select"; options: ModalSelectOption[]; placeholder?: string; min?: number; max?: number; required?: boolean })
    | (ModalFieldBase & { type: "userSelect" | "roleSelect" | "mentionableSelect" | "channelSelect"; placeholder?: string; min?: number; max?: number; required?: boolean; channelTypes?: ChannelKind[] })
    /** 1 file by default, 10 at most; `fileTypes` as an attachment option's. */
    | (ModalFieldBase & { type: "file"; min?: number; max?: number; required?: boolean; fileTypes?: string[] })
    /** One of 2-10. */
    | (ModalFieldBase & { type: "radio"; options: ModalOption[]; required?: boolean })
    /** Any of 1-10 (min 1 and max all by default). */
    | (ModalFieldBase & { type: "checkboxes"; options: ModalOption[]; min?: number; max?: number; required?: boolean })
    | (ModalFieldBase & { type: "checkbox"; default?: boolean })
    /** Text shown in the form (markdown), not asked. */
    | { type: "text"; content: string };
  /** A command set by this server's manager from a dashboard action (ctx.discord.setServerCommands). */
  export interface ServerCommand {
    /** 1-32 lowercase letters (any script), digits, -, _ or '. Not a manifest command or group name, or camel, help, settings. */
    name: string;
    /** 1-100 characters on one line. */
    description: string;
    /** Open this form instead of running command: a manifest modal's name or one saved with setServerForms. */
    form?: string;
    /** Answer privately. */
    ephemeral?: boolean;
  }

  export interface Command {
    /** 1-32 letters (lowercase; any script, such as Arabic or Japanese), digits, -, _ or '. */
    name: string;
    /** 1-100 characters. */
    description: string;
    options?: CommandOption[];
    /**
     * Put it under a group: `/<bot> mod ban` on the shared camel app (`/mod ban` on an own app). 25 commands and groups
     * at the top, 25 in a group, 100 in all; groups may share command names (`event.name` "ban", `event.group` "mod").
     */
    group?: string;
    /** Answer privately: only the user who ran it sees the replies. */
    ephemeral?: boolean;
    /**
     * Usable in DMs with the bot too (`event.guild` null there), on its own Discord app only: the camel app's commands
     * work in servers only. Not with `requires`. In a group, the group is in DMs when all of its commands are.
     */
    dms?: boolean;
    /**
     * Usable by anyone who adds the bot's own Discord app to their account ("Add to my apps"): in any server (the app
     * need not be in it), group DM or DM. There `event.context` is "user" and the bot can only answer (ctx.reply; a
     * button's message: edit or delete it): no other ctx.discord call. Own app only; not with `requires`.
     */
    userInstall?: boolean;
    /** Only members with all of these (in the channel) may use it, as `requires: ["manageMessages"]`; others don't see it. */
    requires?: CommandPermission[];
    /** Open this form instead (no options then): its own, or one of `modals` by name; its submit is an interaction with customId the command's name. */
    modal?: Modal | string;
  }
  /** `export const manifest = { ... } satisfies Manifest`: the bot's slash commands and schedules. */
  export interface Manifest {
    /** "server": a database per server (ctx.sql, ctx.kv) and a bot-wide one (ctx.shared); "bot", the default: one database. Set it when the bot is new: data it already has stays in the shared database. */
    storage?: "bot" | "server";
    /** SQL migrations, oldest first, run on each database (each server's with storage: "server") before its next event. Append new entries; a changed or removed applied entry fails the bot's events. */
    migrations?: string[];
    /** With storage: "server", the migrations of the bot-wide database (ctx.shared, and ctx.sql in an event with no server). */
    sharedMigrations?: string[];
    /** Editable owner settings. Values are independent of releases; each option needs a valid default. */
    config?: ConfigSchema;
    /** All their names, descriptions, options and choices: under 8000 characters in all (Discord's limit; check counts it). */
    commands?: Command[];
    /** Public RSS/Atom feeds; new items run the feed handler. First poll seeds without old events. */
    feeds?: FeedSubscription[];
    /** Each runs the schedule handler with its name: a five-field cron string in UTC, or an interval in ms (60000 at least). Set `scope: "guild"` to fan out one isolated 30 s event per installed server (with `event.guild` set). */
    schedules?: Array<{ name: string; every: string | number; scope?: "bot" | "guild" }>;
    /** Inbound URLs are created on publish; see read_guide("webhooks"). */
    webhooks?: Array<{ name: string }>;
    /** Its agents by name (as command names; 8 at most). */
    agents?: Record<string, AgentConfig>;
    /**
     * Forms by name (as command names; 25 at most), which a button opens with `modal: "<name>"` (and a command can).
     * Discord opens a form only as the first answer, so it is declared here, not sent from a handler.
     */
    modals?: Record<string, Modal>;
    /**
     * It makes and manages threads and channels (ctx.discord.createThread and the rest): its servers are asked for
     * Manage Channels and Manage Threads, and its owner sees that when publishing it.
     */
    channels?: boolean;
    /** It reads its channels' messages, older ones included (ctx.discord.fetchMessages). */
    history?: boolean;
    /**
     * It kicks, bans, times out and renames members (ctx.discord.kick and the rest): its servers are asked for Kick
     * Members, Ban Members, Moderate Members and Manage Nicknames, and its owner sees that when publishing it.
     */
    moderation?: boolean;
    /**
     * It deletes anyone's messages in its channels and DMs its servers' members (ctx.discord.deleteMessage,
     * deleteMessages, dm): its servers are asked for Manage Messages, and its owner sees that when publishing it.
     * Without it, dm may still reach the event's server owner once in 10 minutes per bot and owner.
     */
    messages?: boolean;
    /** It hears messages edited and deleted in its channels: the `messageEdited` and `messageDeleted` handlers (either, or neither). */
    edits?: boolean;
    /**
     * Its message handler hears bots' and webhooks' messages too (`"camel"`: only other camel bots'), routed as people's
     * are (its channels, its name or prefix, a reply to it), with `event.message.fromBot` set. Never its own. Camel stops
     * loops whatever the code: no bot's message of depth 3 or more is delivered, and past 20 bots' messages a minute in
     * a channel (or 6 a minute from one bot to another) bots' messages there pause for 5 minutes, said in the logs.
     * Each one is an event like any other, on the bot's budget.
     */
    hearBots?: boolean | "camel";
    /**
     * Which messages reach the message handler. `"addressed"`: only those addressed to the bot (`mentionsBot`: its
     * mention, name or prefix first, a reply to it, a DM); the others in its channels never run it, so they cost nothing
     * and don't queue ahead of the ones for it. Set it on a bot that answers only when addressed (one whose handler
     * starts `if (!event.message.mentionsBot) return;`): in a busy server most messages aren't. `"all"` (the default):
     * every message it sees, for a filter, a counter, XP, or a chat bot answering its whole channel.
     */
    messageEvents?: "all" | "addressed";
    /**
     * It chats in DMs with the camel app (needs a message handler). camel-builder and every camel bot share one DM chat
     * with each person there, who talks to one at a time: camel-builder, unless they switch to this bot with **Talk to
     * mochi** on its newest DM message, or **Chat in DMs** on its server message (`{ type: "button", dm: true }`,
     * DmButton); **Back to camel-builder** switches back. While they talk to it, all they type there reaches its
     * message handler; a reply to one of its DM messages always does, just that once. Without it people's DMs never
     * reach it: it can still DM them (ctx.discord.dm), its name line there says "can't read replies", and a reply to it
     * isn't sent. Left out, it is on for a bot that answered someone in a DM in the 30 days before this setting came,
     * until its manifest sets it. Not the per-command `dms`; on its own app, ignored: every DM to its own app is its.
     */
    dmChat?: boolean;
    /**
     * It gives, takes and makes roles, and (with `channels`) changes who may use the channels it made: its servers are
     * asked for Manage Roles, and its owner sees that when publishing it.
     */
    roles?: boolean;
    /**
     * It reads, edits, locks, hides, copies and deletes any channel in its servers, and sets anyone's permissions there
     * (@everyone's too): its servers are asked for Manage Channels and Manage Roles, and its owner sees that when publishing it.
     */
    manageChannels?: boolean;
    /**
     * It edits and deletes any role in its servers below the app's highest, not only those it made (ctx.discord.editRole,
     * deleteRole): its servers are asked for Manage Roles, and its owner sees that when publishing it.
     */
    manageRoles?: boolean;
    /**
     * Its messages ping @everyone and @here (without it they show as text): 3 such messages per channel an hour, the
     * rest sent without the ping. Its servers are asked for Mention Everyone, and its owner sees that when publishing it.
     * Messages it posts under a persona (a server with other camel bots) never ping @everyone or @here.
     */
    mentionEveryone?: boolean;
    /**
     * Its app messages ping all roles they mention (`<@&id>`): those the server lets anyone mention, or any with
     * Mention Everyone permission. Message.pingRoles is the per-message way and needs no capability; this flag
     * keeps all-role parsing instead. Persona messages use pingRoles only. Without either, roles show without a ping.
     */
    mentionRoles?: boolean;
    /**
     * It makes and deletes its servers' emojis and stickers, anyone's (ctx.discord.createEmoji and the rest): its servers
     * are asked for Create Expressions and Manage Expressions, and its owner sees that when publishing it.
     */
    manageExpressions?: boolean;
    /** It pins and unpins messages in its channels (ctx.discord.pin, unpin): its servers are asked for Pin Messages. */
    pins?: boolean;
    /** It makes scheduled events, and changes and deletes the ones it made: its servers are asked for Create Events. */
    scheduledEvents?: boolean;
    /** It changes and deletes anyone's scheduled events in its servers: its servers are asked for Manage Events. */
    manageEvents?: boolean;
    /** It hears reactions in its channels and on its messages: the `reaction` handler (both or neither). */
    reactions?: boolean;
    /**
     * It hears members join and leave its servers (the `member` handler) and lists them (ctx.discord.listMembers). This
     * is Discord's Server Members intent: the shared camel app has it only while Discord allows (Discord reviews apps by
     * the users they reach); a bot under its own app needs it switched on in the app's Developer Portal (Bot > Server
     * Members Intent).
     */
    members?: boolean;
    /**
     * It reads members' statuses and custom statuses (ctx.discord.getPresence) and hears them change (the `presence`
     * handler, optional). Discord's Presence intent: a bot under its own app needs it switched on in the app's
     * Developer Portal (Bot > Presence Intent); the shared camel app doesn't have it yet. The owner sees it when
     * publishing (people's statuses are personal: use them for what the server expects, like vanity roles).
     */
    presence?: boolean;
    /**
     * It sees members join, leave and move between voice channels (who is in which): the `voice` handler (both or
     * neither). It doesn't join a call or hear anything said there: that is `listen` (and `speak` to talk).
     */
    voice?: boolean;
    /** It hears its servers boosted: the `boost` handler (both or neither). */
    boosts?: boolean;
    /**
     * It joins voice calls and hears what people say there, as text (ctx.voice.join, the `speech` handler): its servers
     * are asked for Connect, and its owner sees that it listens when publishing it. Not `voice`, which only sees who
     * joins and leaves voice channels.
     */
    listen?: boolean;
    /**
     * With `listen: true`: it talks in the calls it joins, through a realtime voice model as its persona (its first
     * agent's instructions), so it joins unmuted; its servers are asked for Speak, and its owner sees that it talks. Its
     * code can have it say words (ctx.voice.say) or speak up (ctx.voice.prompt).
     */
    speak?: boolean;
    /**
     * With `listen: true`: it may record the calls it is in (ctx.voice.record). Its owner sees that when publishing it,
     * and camel posts in the voice channel's chat as a recording starts and stops, and to people who join meanwhile.
     */
    recordVoice?: boolean;
    /** With `speak: true`: it plays audio in its calls (ctx.voice.play), which its owner sees when publishing it. */
    playAudio?: boolean;
    /** Its realtime character voice. A join option overrides this; otherwise the saved Voice setting applies. */
    voiceCharacter?: VoiceCharacter;
    /**
     * With `listen`: it joins a voice channel by itself when a person enters one in its servers, and leaves once nobody
     * else is there: `true`, or only these voice channels' ids; off when left out. Give a bot that talks
     * `autoJoin: true` unless asked otherwise. It never moves from a channel it is in, waits 10 minutes after /leave or being
     * disconnected, and needs Connect (and Speak) there and AI budget. /join and /leave commands still work alongside.
     */
    autoJoin?: boolean | Snowflake[];
    /** With `listen`: names it answers to besides its own (10 at most, 40 characters each): in a group call it then answers only turns that name it, or come from someone already talking with it. */
    wakeWords?: string[];
    /**
     * It reads its servers' audit logs and hears new entries (ctx.discord.fetchAuditLog, the `audit` handler): its
     * servers are asked for View Audit Log, and its owner sees that when publishing it.
     */
    audit?: boolean;
    /**
     * It reads its servers' invites and their uses (ctx.discord.listInvites): its servers are asked for Manage Server
     * (Discord's permission for reading invites), and its owner sees that when publishing it.
     */
    invites?: boolean;
    /**
     * It asks people to authorize its own app and adds those who did to its servers (ctx.discord.authorizeLink,
     * addToServer, the `authorized` handler): its servers are asked for Create Invite. Own app only (camelBot never adds
     * people to servers), with the app's client secret and camel's redirect, as one-screen Add to Discord needs.
     */
    joinServers?: boolean;
    /**
     * Twitch channels whose going live (and offline) runs its twitch handler: logins (100 at most with those its code
     * follows), and `events` (["online"] by default). `{}` alone: only channels its code follows (a /streamer add command).
     */
    twitch?: { channels?: string[]; events?: Array<"online" | "offline"> };
    /**
     * It moves members between its servers' voice channels and disconnects them (ctx.discord.moveMember): its servers
     * are asked for Move Members and Connect, and its owner sees that when publishing it.
     */
    moveMembers?: boolean;
    /**
     * It changes ranks in Roblox groups (ctx.roblox.setRank) with the group owner's Open Cloud key in its secrets; its
     * owner sees that when publishing it.
     */
    robloxRanks?: boolean;
    /**
     * Its ER:LC private server's logs as `erlc` events: `secret` the bot's secret holding the server's key
     * (ERLC_SERVER_KEY by default), `events` the kinds it hears (all by default).
     */
    erlc?: { secret?: string; events?: Array<"join" | "leave" | "kill" | "command" | "modcall" | "emergency"> };
    /** It runs commands in its ER:LC server (ctx.roblox.erlc().command); its owner sees that when publishing it. */
    erlcCommands?: boolean;
  }
}

/** Into the bot's logs, as ctx.log (warn and error at their levels). */
declare var console: {
  log(...values: unknown[]): void;
  info(...values: unknown[]): void;
  debug(...values: unknown[]): void;
  warn(...values: unknown[]): void;
  error(...values: unknown[]): void;
};



/** Page files are parsed, never executed. The page compiler's diagnostics define the allowed syntax. */
declare module "@camel/ui" {
  export type Format = "number" | "percent" | "date" | "datetime" | "relative" | "duration" | "user";
  export type Tone = "default" | "muted" | "success" | "warning" | "danger";
  export type Value = import("camel-bots").Json;
  export interface Element { readonly component: string }
  export type Content = Element | Element[];
  /** `when={value}` hides a part while the value is false, 0, empty or missing; `when={!value}` (written `unless` in the tree) while it isn't. Not both on one part. It is for looks: the handler still checks. Every part takes it but Page, Tab and Window. */
  export interface Shown { when?: Value; unless?: Value }
  /** Shows a Form part while an earlier Field matches. A select controller has fixed choices. The controller has no showIf of its own. */
  export type ShowIf = { key: string; equals: string | number | boolean | Array<string | number | boolean> };
  /** A small icon beside a Stat's, Progress's or titled Section's words: one of these names, never a web address. */
  export type Icon = "users" | "user" | "user-plus" | "user-minus" | "user-check" | "message-square" | "messages-square" | "hash" | "at-sign" | "shield" | "shield-check" | "shield-alert" | "ban" | "gavel" | "ticket" | "coins" | "wallet" | "gem" | "gift" | "party-popper" | "trophy" | "medal" | "crown" | "star" | "heart" | "flame" | "zap" | "sparkles" | "target" | "clock" | "calendar" | "timer" | "hourglass" | "trending-up" | "trending-down" | "activity" | "server" | "gamepad-2" | "dice-5" | "swords" | "music" | "mic" | "bell" | "megaphone" | "mail" | "book-open" | "scroll-text" | "circle-help" | "info" | "circle-check" | "triangle-alert" | "lock" | "flag" | "settings" | "bot" | "globe";
  /** `order={10}` sorts a bot's pages: low first, pages with no order after them. `activity` opens this page first when someone opens the bot inside Discord (one page per bot). */
  export interface PageProps { title: Value; access?: import("camel-bots").PageAccess; refresh?: "live" | "off"; order?: number; activity?: true; children?: Content }
  /** `tone` makes a notice box for Text and Buttons. `fact` (with a `title`) is a small label over one Text, Tag, DiscordLink or Person. `fold` (with a `title`) is closed until clicked, and what it reads loads then: rules, FAQs, long logs. `icon` goes before the title. */
  export interface SectionProps extends Shown { title?: Value; description?: Value; columns?: 1 | 2 | 3 | 4; tone?: "danger" | "warning"; fact?: true; fold?: true; icon?: Icon; children?: Content }
  /** `quote` is for someone's words. `spoiler` hides the words until pressed. `title` is the title of a Window or of a Button's window, written first in it. In a Form, plain Text reads fixed words or config. `live` reads data with the Form values, sharing at most two fetches across its live parts. `showIf` only applies inside a Form. `zone` on date, datetime or relative reads an IANA name, timezone config, a Window row or a field of data this Text already reads. */
  export interface TextProps extends Shown { showIf?: ShowIf; zone?: Value; live?: true; tone?: Tone; size?: "sm" | "md" | "lg"; format?: Format | "markdown" | "role"; quote?: true; spoiler?: true; title?: true; children?: Value | Value[] }
  /** `unit` is words after the value ("2,500 coins"), not with a date or duration format. `icon` goes before the label. `zone` on date, datetime or relative reads an IANA name, timezone config, a Window row or a field of data this Stat already reads. Invalid data zones fall back to the viewer's zone. */
  export interface StatProps extends Shown { zone?: Value; label: Value; value: Value; format?: Format; hint?: Value; icon?: Icon; unit?: Value }
  /** A bar: `value` of `max` (100 when left out), the label over it on the left and "1,240 / 2,000" on the right, `hint` under it. `tone` may come from data, as a Tag's. */
  export interface ProgressProps extends Shown { value: Value; max?: Value; label?: Value; hint?: Value; tone?: Value; format?: Format; icon?: Icon; unit?: Value }
  /** What the bot will post, drawn as Discord draws it: `of` is what `ctx.discord.send` takes (words, content with embeds and rows, or a layout). Build it in the data handler with the same code that posts it. Links show as words; buttons do nothing. `time` is when it is posted (a date from data or the row); without it, now. Inside a Form, use `live` to follow its values and optionally `showIf`. Only `of` is live; `time`, `when` and `unless` keep their saved reads. At most one live Message and two distinct live fetches per Form. */
  export interface MessageProps extends Shown { showIf?: ShowIf; of: Value; time?: Value; live?: true }
  /** A Discord form preview. Without `live`, `of` reads a Window row or a fetch another part on this page or in this Window already reads. Its buttons do nothing and mentions stay unnamed. Inside a Form use `live`, with optional `showIf`. At most one live Modal and two distinct live fetches shared by all live parts per Form. */
  export interface ModalProps extends Shown { showIf?: ShowIf; of: Value; live?: true }
  /** `avatar`, `tag`, `channel`, `message` and `progress` each name another field of the row: a picture beside the name, the tone of a label, the ids of a link into Discord, the most for a small bar of `key`. One kind per column. `unit` is words after the value. `zone` on date, datetime or relative reads an IANA name, timezone config, a Window row or a field of the Table's fetch. The column names the zone after its label. */
  export interface Column { zone?: Value; key: string; label: string; format?: Format | "markdown" | "role"; align?: "start" | "end"; avatar?: string; tag?: string; channel?: string; message?: string; progress?: string; unit?: string }
  /** A pick list over a Table or List. The handler gets the picked choice's value in `args` under `name`. It starts on the first choice. */
  export interface Filter { name: string; label: string; choices: Array<{ label: string; value: string | number }> | string }
  /** `paged` needs `of={bot.data("x").rows}`: the handler gets `page` (from 1) and `limit` in `args` and returns `{ rows, total }`. `search` is the box's grey hint: the handler gets `q`. `opens` is a Window's id and works inside a Window, opening another over it. `highlight="isMe"` names a row field and highlights rows where it is true. */
  export interface TableProps extends Shown { of: Value; columns: Column[]; numbered?: boolean; empty?: Value; limit?: number; paged?: true; search?: string; filters?: Filter[]; opens?: string; highlight?: string; reorder?: string; reorderArgs?: Record<string, Value>; children?: (row: any) => Element }
  /** `columns` draws the rows as cards in a grid of 2 or 3 (a shop, giveaways). `opens` works inside a Window, opening another over it. `highlight="isMe"` names a row field and highlights rows where it is true. */
  export interface ListProps extends Shown { of: Value; empty?: Value; limit?: number; columns?: 2 | 3; paged?: true; search?: string; filters?: Filter[]; opens?: string; highlight?: string; reorder?: string; reorderArgs?: Record<string, Value>; children: (row: any) => Element }
  /** A donut takes one `y` and names its slices by `x`. `stacked` bars take 2 to 4 `y`. `names` gives each `y` its words in the legend: `{ warns: "Warnings" }`. */
  export interface ChartProps extends Shown { of: Value; kind: "line" | "bar" | "donut"; x: string; y: string | string[]; names?: Record<string, string>; label?: string; format?: Format; stacked?: true }
  /** Fields and live parts, plus up to two Submits. Enter and Save changes run the Form action. */
  export interface FormProps extends Shown { action: string; submit?: string; confirm?: string; args?: Record<string, Value>; children?: Content }
  /** An extra Form action, directly inside it and outside list row templates. Sends the same fields and args. Use a different method and 1 to 40 fixed characters for label. `confirm` is a sentence asking first. `keep` keeps edits after success. */
  export interface SubmitProps { action: string; label: string; confirm?: string; keep?: true }
  /**
   * What the method gets: text, a number, true or false, a choice's value; `date` "2026-11-12"; `datetime` a UTC ISO time
   * ("2026-11-12T15:00:00.000Z"), picked in the person's own time zone; `duration` whole milliseconds; `channel`, `role`,
   * `member` a Discord id, checked by the server to be in this server. Channel, role and member pickers are for a
   * method with `access: "guildAdmin"` or "owner". `multiple` (text, select, channel, role, member) sends a list, at most `max`
   * (25, up to 500 for text chips). `channelTypes` narrows a channel picker; only with "thread" in it does the picker take
   * threads (it offers the active ones under their channel, when it takes that channel's kind too; one saved before passes while it exists). `color` sends an integer from 0 to
   * 16777215, `emoji` one emoji, `time` "HH:MM". `zone` reads an IANA name, a timezone setting, a Window row or a data
   * field from a fetch the Form already reads (such as a Field default). A non-IANA data value falls back to the
   * viewer's zone. `hint` reads fixed words, config or a Window row. `showIf` names an earlier sibling without showIf. Required applies while shown.
   * Dynamic choices are checked for shape by the server. Check membership in the method.
   * `picture` is for admins: the method gets a picture id `pic_...`, which goes where an image URL goes in send.
   */
  export interface FieldProps extends Shown { name: string; label: string; type: "text" | "number" | "boolean" | "select" | "channel" | "role" | "member" | "date" | "datetime" | "duration" | "color" | "emoji" | "time" | "picture"; default?: Value; choices?: Value; hint?: Value; zone?: Value; showIf?: { key: string; equals: string | number | boolean | Array<string | number | boolean> }; min?: number; max?: number; multiple?: true; channelTypes?: Array<"text" | "announcement" | "voice" | "stage" | "forum" | "media" | "category" | "thread">; multiline?: boolean; required?: boolean }
  /** A Form's ordered rows, each with 1 to 5 Fields. Sends an array of objects, including [] when empty. `max` defaults to 25 and is at most 25. No nesting. */
  export interface FieldListProps { name: string; label: string; add?: string; min?: number; max?: number; hint?: Value; default?: Value; children: Content }
  /** Saves immediately. `disabled={!row.enabled}` fades it while the value is false. Sends args plus the boolean named by name ("on" when omitted). */
  export interface SwitchProps extends Shown { label: Value; value: Value; action: string; args?: Record<string, Value>; name?: string; hint?: Value; disabled?: Value }
  /** With `confirm`, the Button asks first in a window. Its children go in that window: a `<Text title>`, Texts, a Person, and Fields that reach the method beside `args`. `disabled={row.full}` keeps it in its place, faded, unpressable; `disabled={!row.enabled}` fades it while the value is false. The method still checks. A method that returns `{ done: "Words." }` has them shown to whoever pressed. */
  export interface ButtonProps extends Shown { action: string; label: Value; submit?: string; args?: Record<string, Value>; confirm?: string; tone?: "default" | "danger"; disabled?: Value; children?: Content }
  export interface TabsProps extends Shown { children?: Content }
  export interface TabProps { title: string; count?: Value; children?: Content }
  export interface ImageProps extends Shown { src: Value; alt: string; width?: number; height?: number }
  export interface SettingsProps extends Shown { fields?: string[] }
  /** A round picture, the name, and a small grey line (`detail`). `time` is a date from data or the row, shown beside the name. */
  export interface PersonProps extends Shown { name: Value; avatar?: Value; detail?: Value; time?: Value }
  /** A small label. The tone comes from the data handler: `{ status: "Open", tone: "warning" }`. Inside a Form use `live` to follow its current values, with optional `showIf`. Its reads share the Form's limit of two distinct live fetches. */
  export interface TagProps extends Shown { showIf?: ShowIf; live?: true; text: Value; tone?: Value }
  /** A link into Discord from ids: `channel` (and `message`), or `user`. `label` is fixed words; `name` in its place draws a #mention or @mention. A page can't hold a web address. */
  export interface DiscordLinkProps extends Shown { channel?: Value; message?: Value; user?: Value; label?: string; name?: Value }
  /** One row's details, as a child of Page. A Table or List opens it with `opens="<id>"`. Only inside it may `bot.data` take the row: `bot.data("person", { user: row.user_id })`. */
  export interface WindowProps { id: string; title: string; children: (row: any) => Element }
  export function Page(props: PageProps): Element;
  export function Section(props: SectionProps): Element;
  export function Text(props: TextProps): Element;
  export function Stat(props: StatProps): Element;
  export function Progress(props: ProgressProps): Element;
  export function Message(props: MessageProps): Element;
  export function Modal(props: ModalProps): Element;
  export function Table(props: TableProps): Element;
  export function List(props: ListProps): Element;
  export function Chart(props: ChartProps): Element;
  export function Form(props: FormProps): Element;
  export function Submit(props: SubmitProps): Element;
  export function Field(props: FieldProps): Element;
  export function FieldList(props: FieldListProps): Element;
  export function Switch(props: SwitchProps): Element;
  export function Button(props: ButtonProps): Element;
  export function Tabs(props: TabsProps): Element;
  export function Tab(props: TabProps): Element;
  export function Image(props: ImageProps): Element;
  export function Settings(props: SettingsProps): Element;
  export function Person(props: PersonProps): Element;
  export function Tag(props: TagProps): Element;
  export function DiscordLink(props: DiscordLinkProps): Element;
  export function Window(props: WindowProps): Element;
  export const bot: { data(name: string, args?: Record<string, Value>): any; method(name: string): string };
  export const config: Record<string, Value>;
}
