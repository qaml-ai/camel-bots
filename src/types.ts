/**
 * The shared contract between the three parts of camel-bots (see PLAN.md): the Discord edge makes `BotEvent`s, the
 * runtime runs a bot's handler for one in a v8-exec process, and every `ctx.*` call the bot makes is answered by a
 * `BotHost`, which the storage and Discord parts implement pieces of.
 */

import type { ConfigSchema, ConfigValues } from "./shared/bot-config.ts";
import type { BotUi, PageCall } from "./shared/bot-ui.ts";
export type { ConfigValue, ConfigValues, ConfigOption, ConfigSchema } from "./shared/bot-config.ts";

import type { AvatarType, RankChange, RobloxGame, RobloxGroup, RobloxMembership, RobloxUser } from "./app/roblox.ts";
import type { RobloxLink } from "./app/roblox-links.ts";
import type { ErlcEntry, ErlcEntryType, ErlcSnapshot } from "./app/erlc.ts";

export type Snowflake = string;

/** What every event carries. */
export interface EventBase {
  bot: string;
  guild: Snowflake | null;
  channel: Snowflake;
  /**
   * `avatar`: their picture's URL on Discord's CDN (their server avatar first); absent only where Discord doesn't say who
   * (a reaction's removal). `bot`: Discord said whether this author is a bot; absent when unknown. `serverTag`: the server tag their profile shows, when Discord sends one.
   */
  user: { id: Snowflake; name: string; avatar?: string; serverTag?: ServerTag; bot?: boolean };
  /** Epoch ms. */
  at: number;
  /**
   * Its inbox key (src/app/inbox.ts), which the owner records in the bot's database with the handler's writes, so a
   * retry runs it once; bots never see it.
   */
  delivery?: string;
  /**
   * The chain depth of what the bot posts while handling it, when it follows from a bot's message (an agent event of a
   * turn that message started; src/discord/hear-bots.ts); bots never see it.
   */
  chain?: number;
}

export interface MessageEvent extends EventBase {
  /** The router verified a user mention or an action on this bot's own message. */
  dmChoice?: true;
  kind: "message";
  /** The thread's parent channel, only for messages in threads. */
  parent?: Snowflake;
  message: {
    id: Snowflake; content: string; mentionsBot: boolean; forOtherBot?: true; replyTo?: Snowflake; attachments?: Attachment[]; embeds?: ReceivedEmbed[]; stickers?: MessageSticker[];
    /** An @everyone or @here that actually pinged. */
    mentionsEveryone?: true;
    /**
     * A bot's or webhook's message (only with the manifest's `hearBots`; src/discord/hear-bots.ts): the camel bot that
     * wrote it, when one did; `webhook` when it came through one; its chain depth.
     */
    fromBot?: { camelBot?: string; webhook?: true; depth: number };
  };
}

/** A file on a message (its `url` on Discord's CDN, signed for about a day; in a preview, on our origin). `voice`: a voice message's recording. */
export interface Attachment {
  id: Snowflake;
  name: string;
  url: string;
  contentType: string | null;
  size: number;
  voice?: { seconds: number };
}

/**
 * A sticker on a message (`stickers`): `url` is its image on Discord's CDN, which createSticker can copy; null for a
 * Lottie (animated vector) sticker, which only Discord's own servers can have.
 */
export interface MessageSticker { id: Snowflake; name: string; format: StickerFormat; url: string | null }
export type StickerFormat = "png" | "apng" | "lottie" | "gif";

/**
 * Audio for camelRun to transcribe, as the bridge checked it: an attachment's URL (on Discord's CDN, or the event's
 * own), or an event's file's bytes (`data`: a voice recording's).
 */
export interface AudioInput {
  url?: string;
  data?: Uint8Array;
  name?: string;
  contentType?: string;
  /** Its length when Discord gave one (a voice message's): the cost is checked against the budget first. */
  seconds?: number;
}

export interface Transcript { text: string; language: string | null; seconds: number }

export interface CommandEvent extends EventBase {
  kind: "command";
  name: string;
  /** Its group's name when it is in one (`/giveaway create`): two groups may each have a command of the same name. */
  group?: string;
  /** By option name; an `attachment` option's is the file (its URL on Discord's CDN, signed for about a day; in a preview, on our origin). */
  options: Record<string, string | number | boolean | Attachment>;
  /** Who and what its user, role, mentionable and channel options name (their values are ids). */
  resolved?: Resolved;
  /** The interaction this answers (the edge acknowledges it; `ctx.reply` completes it). */
  /** `ephemeral`: the edge deferred privately (the command is `ephemeral` in the manifest), so replies are private. */
  interaction: { id: Snowflake; token: string; ephemeral?: boolean };
  /** "user": run through someone's own install of the app (`userInstall`), where the app isn't installed: it can only answer. */
  context?: "user";
}

/**
 * The users, roles and channels an event's ids name, as Discord resolved them: a user's display name (and whether it
 * is an app), a role's and a channel's name. A mentionable's id is in `users` or `roles`, which tells which it is.
 */
export interface Resolved {
  users?: Record<Snowflake, { id: Snowflake; name: string; avatar: string; bot?: boolean }>;
  roles?: Record<Snowflake, { id: Snowflake; name: string }>;
  channels?: Record<Snowflake, { id: Snowflake; name: string }>;
}

export interface InteractionEvent extends EventBase {
  kind: "interaction";
  /**
   * The presser's permissions in the channel, as Discord computed them for this click, select or form submit in a
   * server; absent in a DM. By name, as memberPermissions returns: every one for the owner or an Administrator.
   */
  permissions?: CommandPermission[];
  /**
   * The bot's own id (can't start with /), without the namespace the host adds: a modal's submit has its button's,
   * a manifest command's form the command's name, or a page command's form "/" + the command's name (no message).
   */
  customId: string;
  /** A grouped command's form, submitted: the command's group (`customId` is its name). */
  group?: string;
  /**
   * A select's chosen values: a member, role, mentionable or channel select's are ids, which `resolved` names. A form a
   * select opened: what was chosen there (ids unnamed).
   */
  values?: string[];
  /** A form's name on submits opened by a button or select, a page command, or any command using a stored form; absent for manifest commands using manifest forms. */
  modal?: string;
  /** A modal's text inputs by field id, and its radio groups' choices (absent when none was chosen). */
  fields?: Record<string, string>;
  /** A modal's selects and checkbox groups: the chosen values (a member, role or channel select's, ids). */
  selected?: Record<string, string[]>;
  /** A modal's checkboxes. */
  checked?: Record<string, boolean>;
  /** A modal's file uploads: the files given (on Discord's CDN, signed for about a day; in a preview, on our origin). */
  files?: Record<string, Attachment[]>;
  /** Who and what the ids in `values` and `selected` name. */
  resolved?: Resolved;
  interaction: { id: Snowflake; token: string; ephemeral?: boolean };
  /** "user": on a message of a command run through someone's own install of the app (CommandEvent.context). */
  context?: "user";
  message?: { id: Snowflake };
  /**
   * A click on its Chat in DMs button (`dm: true`, src/discord/dm-chat.ts): camelBot opened the person's DM with the
   * shared app, and they talk to this bot there now.
   */
  dmOpened?: true;
}

/**
 * An inbound POST to one of the bot's webhook URLs (src/app/webhooks.ts). Its body crosses once, as `rawBody` (base64):
 * the runtime gives code the bytes and their UTF-8 text.
 */
export interface WebhookEvent extends Omit<EventBase, "user" | "channel" | "guild"> {
  kind: "webhook";
  /** The hook's name. */
  name: string;
  method: string;
  /** Lowercase names; hop-by-hop, credential and proxy headers left out. */
  headers: Record<string, string>;
  query: Record<string, string[]>;
  contentType: string | null;
  rawBody: string;
  receivedAt: number;
  guild: null; channel: null; user: null;
}
export interface WebhookHost {
  create(name: string): Promise<{ name: string; url: string }>;
  list(): Promise<Array<{ name: string; url: string }>>;
  rotate(name: string): Promise<{ name: string; url: string }>;
  remove(name: string): Promise<void>;
}
export interface FeedSubscription { url: string; name?: string }
export interface FeedItem { id: string; title: string; link: string; published: string | null; author: string | null; summary: string; image?: string }
export interface Feeds {
  watch(url: string, name?: string): Promise<void>;
  unwatch(url: string): Promise<void>;
  list(): Promise<FeedSubscription[]>;
  read(url: string): Promise<FeedItem[]>;
}
export interface FeedEvent extends Omit<EventBase, "user" | "channel" | "guild"> {
  kind: "feed"; feed: FeedSubscription; item: FeedItem; guild: null; channel: null; user: null;
}

export interface ScheduleEvent extends Omit<EventBase, "user" | "channel" | "guild"> {
  kind: "schedule";
  name: string;
  guild: Snowflake | null;
  channel: null;
  user: null;
  /** A one-time alarm (`ctx.schedule.at`), deleted as it runs. */
  once?: true;
  /** Epoch ms: the time it was due, and when it was claimed to run (later when it was missed, as while no node ran). */
  scheduledAt: number;
  firedAt: number;
  /** The JSON it was set with. */
  data?: Json;
  /** An alarm's claim, which the owner must still find on it to run it (Schedules.take); bots never see it. */
  claim?: string;
  /** Deterministic enqueue delay (ms) to spread manifest cron & per-guild fan-out bursts across workerd; bots never see it. */
  jitterMs?: number;
}

/**
 * Someone added or removed a reaction (the manifest's `reactions`): on a message in the bot's channels (or one it
 * sent). `user.name` is "" for a removal (Discord doesn't say it).
 */
export interface ReactionEvent extends EventBase {
  /** The reaction was added to this bot's own message. */
  dmChoice?: true;
  kind: "reaction";
  action: "add" | "remove";
  /** A Unicode emoji ("👍"), or a custom one as `<:name:id>` (`<a:name:id>` animated): what ctx.discord.react takes. */
  emoji: string;
  /** The message reacted to; `author` when Discord says it (on an add). */
  message: { id: Snowflake; author?: Snowflake };
}

/** Someone joined or left one of the bot's servers (the manifest's `members`; a privileged intent). */
/**
 * Someone authorized the bot's own app on Discord's screen from its authorize link (ctx.discord.authorizeLink; the
 * manifest's `joinServers`): from now on the bot may add them to its servers (ctx.discord.addToServer). `data`: what
 * the link was made with. Not in a server or a channel: answer with ctx.discord.dm or in one of its channels.
 */
export interface AuthorizedEvent extends Omit<EventBase, "channel" | "guild"> {
  kind: "authorized";
  guild: null;
  channel: null;
  /** What they allowed: `identify` and `guilds.join`. */
  scopes: string[];
  data?: string;
}

export interface MemberEvent extends Omit<EventBase, "channel" | "guild"> {
  kind: "member";
  action: "join" | "leave";
  guild: Snowflake;
  channel: null;
  /** `bot`: an app's bot user; `joinedAt` (epoch ms) on a join. */
  member: { bot: boolean; joinedAt?: number };
}

/** A member's status and activities as Discord shows them (ctx.discord.getPresence; the manifest's `presence`). */
export interface MemberPresence {
  /** "offline" also for someone invisible, or not in the server. */
  status: "online" | "idle" | "dnd" | "offline";
  /** Their custom status's text, null when none (its emoji is the custom activity's). */
  customStatus: string | null;
  /** What Discord shows they are doing, up to 5: playing, listening, the custom status (type "custom")… */
  activities: PresenceActivity[];
}

/**
 * A member's custom status changed, or they came online or went offline, in one of the bot's servers (the manifest's
 * `presence`; Discord's Presence intent). Switches between online, idle and do not disturb alone, and activities alone (a
 * new song), aren't changes: ctx.discord.getPresence reads them. A member's changes within 10 s are one event, and a bot
 * gets at most PRESENCE_EVENTS_PER_MINUTE (more are dropped). `user.name` is "" (Discord doesn't say it here).
 */
export interface PresenceEvent extends Omit<EventBase, "channel" | "guild"> {
  kind: "presence";
  guild: Snowflake;
  channel: null;
  /** As it is now. */
  presence: MemberPresence;
  /** As it was. */
  before: MemberPresence;
}

/** One activity: `name` is the game or app ("Custom Status" for a custom one); texts at most 128 characters. */
export interface PresenceActivity {
  type: "playing" | "streaming" | "listening" | "watching" | "custom" | "competing" | "other";
  name: string;
  /** A custom status's text; a song's artist, a game's party state. */
  state?: string;
  details?: string;
  /** A stream's link. */
  url?: string;
  /** A custom status's emoji: Unicode as it is, a custom one as `<:name:id>`. */
  emoji?: string;
}

/**
 * Someone edited a message in one of the bot's channels (the manifest's `edits`): its new text as Discord gives it. Its
 * text before isn't kept anywhere (a bot that wants it keeps its messages itself); edits by bots never arrive.
 */
export interface MessageEditedEvent extends EventBase {
  kind: "messageEdited";
  /** `editedAt`: epoch ms. */
  message: { id: Snowflake; content: string; editedAt: number; attachments?: Attachment[]; embeds?: ReceivedEmbed[] };
}

/**
 * Messages deleted in one of the bot's channels (the manifest's `edits`): their ids only (one, or a bulk delete's).
 * Discord doesn't say who deleted them or what they said.
 */
export interface MessageDeletedEvent extends Omit<EventBase, "user" | "guild"> {
  kind: "messageDeleted";
  guild: Snowflake;
  user: null;
  messages: Snowflake[];
}

/**
 * Someone joined, left or moved between voice channels in one of the bot's servers (the manifest's `voice`; Discord's
 * Voice States intent, not privileged). Mute, deafen and streaming changes don't arrive. `from` is where they were (a
 * leave's, a move's): absent when camel didn't see them come in (after a restart, their next change may come as a join).
 */
export interface VoiceEvent extends Omit<EventBase, "channel" | "guild"> {
  kind: "voice";
  action: "join" | "leave" | "move";
  guild: Snowflake;
  /** The voice channel they are in now; null when they left. */
  channel: Snowflake | null;
  from?: Snowflake;
  member: { bot: boolean };
}

/**
 * Someone boosted one of the bot's servers (the manifest's `boosts`): Discord's boost message in the server's system
 * channel, which the server's settings must post (on by default). `count`: boosts in it (Discord says 1 or more), `level`
 * when it took the server to a new level. Discord sends nothing when a boost ends.
 */
export interface BoostEvent extends Omit<EventBase, "guild"> {
  kind: "boost";
  guild: Snowflake;
  boost: { count: number; level?: 1 | 2 | 3 };
  /** Discord's boost message, which `reply` answers. */
  message: { id: Snowflake };
}

/**
 * Someone spoke in the voice channel the bot is in (the manifest's `listen`; ctx.voice.join): their speech until a
 * pause, transcribed, for a bot with a speech handler. The call's realtime voice model heard it and answered it (or
 * chose not to) already: this is the transcript, for the code to keep or act on in text. `channel` is the voice
 * channel, whose own text chat `ctx.reply` posts in (never spoken). `user.name` is
 * their name in the server when Discord gave it ("" when not). `seconds`: how long they spoke; `language`: what the
 * transcription heard (null when it didn't say).
 */
export interface SpeechEvent extends Omit<EventBase, "guild"> {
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
 * A recording of a voice call (ctx.voice.record, the manifest's `recordVoice`; src/app/voice.ts): its Ogg Opus files,
 * kept by camelRun until `expiresAt` (RECORDING.retentionDays), each the event's file (its `handle`) where the code got it.
 */
export interface VoiceRecording {
  id: string;
  guild: Snowflake;
  /** The voice channel recorded. */
  channel: Snowflake;
  /** mixed: one file, everyone mixed; speakers: a file each, the bot's own speech among them. */
  tracks: "mixed" | "speakers";
  seconds: number;
  /** stopped: ctx.voice.record.stop (or a new version without recordVoice); maxMinutes, maxSize: its limits; callEnded: the bot left the call. */
  endedBy: "stopped" | "maxMinutes" | "maxSize" | "callEnded";
  startedAt: number;
  /** When camelRun deletes its files (epoch ms). */
  expiresAt: number;
  files: RecordingFile[];
}
/** One of a recording's files: Ogg Opus. `speaker`: whose track (tracks speakers; the bot's own id for its speech). */
export interface RecordingFile { name: string; contentType: "audio/ogg"; size: number; seconds: number; speaker?: Snowflake; handle?: string; error?: string }

/**
 * A recording the bot started ended without its code stopping it (its limits, or the call ended): its files, for the
 * `recording` handler (the manifest's `recordVoice`). One stopped by ctx.voice.record.stop is that call's answer instead.
 */
/**
 * New entries in an ER:LC private server's logs (the manifest's `erlc`; src/app/erlc-feed.ts): camel reads each server's
 * logs once for every bot that hears it and delivers what is new, oldest first, at most ERLC_FEED.entriesPerEvent.
 */
export interface ErlcEvent extends Omit<EventBase, "user" | "channel" | "guild"> {
  kind: "erlc";
  guild: null;
  channel: null;
  user: null;
  /** The private server: its internal id (its key's part after the dash) and name. */
  server: { id: string; name: string };
  entries: ErlcEntry[];
}

export interface RecordingEvent extends Omit<EventBase, "user" | "guild"> {
  kind: "recording";
  guild: Snowflake;
  user: null;
  recording: VoiceRecording;
}

/** What an audit log entry did, by Discord's action type (AUDIT_ACTIONS); "other" for the rest (its `type` says which). */
export type AuditAction =
  | "serverUpdate" | "channelCreate" | "channelUpdate" | "channelDelete" | "permissionCreate" | "permissionUpdate" | "permissionDelete"
  | "kick" | "prune" | "ban" | "unban" | "memberUpdate" | "memberRoleUpdate" | "memberMove" | "memberDisconnect" | "botAdd"
  | "roleCreate" | "roleUpdate" | "roleDelete" | "inviteCreate" | "inviteUpdate" | "inviteDelete" | "webhookCreate" | "webhookUpdate" | "webhookDelete"
  | "emojiCreate" | "emojiUpdate" | "emojiDelete" | "messageDelete" | "messageBulkDelete" | "messagePin" | "messageUnpin"
  | "integrationCreate" | "integrationUpdate" | "integrationDelete" | "threadCreate" | "threadUpdate" | "threadDelete" | "other";

/** One entry of a server's audit log: who did what to what, and why. */
export interface AuditEntry {
  id: Snowflake;
  action: AuditAction;
  /** Discord's action type (https://discord.com/developers/docs/resources/audit-log#audit-log-entry-object-audit-log-events). */
  type: number;
  /** Who did it (a camel bot's actions are the camel app's, their reason starting "camel bot …"); null when Discord doesn't say. */
  user: Snowflake | null;
  /** What it was done to: a channel's, a member's, a role's id. */
  target: Snowflake | null;
  reason: string | null;
  /** Epoch ms. */
  at: number;
  /** What changed, as Discord lists it: a key with its old and new values (a role's `permissions`, a channel's `name`). */
  changes?: Array<{ key: string; old?: Json; new?: Json }>;
  /** Where (a message delete's, a member move's channel), and how many (a bulk delete's messages, a prune's members). */
  channel?: Snowflake;
  count?: number;
}

/**
 * An entry added to one of the bot's servers' audit log (the manifest's `audit`; the server must give it View Audit
 * Log): channels, roles and webhooks deleted or made, bans, kicks, permission changes, as they happen. `user` is who did
 * it (their id; Discord doesn't say their name here).
 */
export interface AuditEvent extends Omit<EventBase, "channel" | "guild" | "user"> {
  kind: "audit";
  guild: Snowflake;
  channel: null;
  user: { id: Snowflake; name: string } | null;
  entry: AuditEntry;
}

/**
 * A Twitch channel the bot hears went live or offline (the manifest's `twitch`, and ctx.twitch.follow; src/app/twitch.ts),
 * from camel's Twitch app's EventSub webhooks. Not in a server or a channel: the bot posts with ctx.discord.send.
 */
export interface TwitchEvent extends Omit<EventBase, "channel" | "guild" | "user"> {
  kind: "twitch";
  guild: null;
  channel: null;
  user: null;
  action: TwitchAction;
  /** The Twitch channel: its user id, login (lowercase), display name, page and picture (when Twitch said). */
  streamer: { id: string; login: string; name: string; url: string; avatar?: string };
  /**
   * online: the stream, with its title and game as the channel had them a moment after it started (absent when
   * Twitch didn't answer in time). `type` is Twitch's: "live" for a live broadcast.
   */
  stream?: { id: string; type: string; startedAt: number; thumbnail: string; title?: string; game?: string };
}
export type TwitchAction = "online" | "offline";

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** Where an agent's turn was sent from, and who sent it (null when a schedule or a tool sent it). */
interface TurnOrigin {
  guild: Snowflake | null;
  channel: Snowflake | null;
  user: { id: Snowflake; name: string } | null;
}

/** How one of the bot's agent turns ended (src/app/turns.ts): delivered once to the `agent` handler. */
export interface AgentEvent extends TurnOrigin {
  kind: "agent";
  bot: string;
  at: number;
  agent: { name: string; key: string };
  turn: string;
  phase: "done" | "error";
  /** The final answer ("" when none). */
  text: string;
  /** Done early: the turn's time or spend limit stopped it, and `text` is what it had. */
  stopped?: "time" | "budget";
  /** Only with stopped: "budget": the owner's AI credit or this turn's maxUsd limit. */
  stoppedBy?: "day" | "turn";
  /** error.limit is present only for code "budget": "day" for the owner's AI, "turn" for maxUsd. */
  error?: {
    code: "budget" | "service" | "failed" | "stopped";
    message: string;
    limit?: "day" | "turn";
    /** When the AI comes back by itself (epoch ms), when known. */
    backAt?: number;
  };
  /** The Discord messages a stream wrote. */
  messages: Snowflake[];
  data: Record<string, string>;
  /** The delivery's id, which the owner records in the bot's database with the handler's writes; bots never see it. */
  delivery?: string;
  /** The chain depth of the turn, when a bot's message started it (EventBase's `chain`); bots never see it. */
  chain?: number;
}

/** A call of one of the bot's tools by one of its agents (src/api/agent-tools.ts): runs `tools[name].run(args, ctx, call)`. */
export interface ToolEvent extends TurnOrigin {
  kind: "tool";
  bot: string;
  at: number;
  name: string;
  args: Record<string, unknown>;
  /** `id` is the same for every attempt of one call; `agent` is the calling agent; the turn's origin is the event's. */
  call: { id: string; agent: { name: string; key: string }; turn: string | null };
}

export interface ConfigChangedEvent {
  delivery?: string;
  kind: "configChanged"; bot: string; guild: Snowflake | null; channel: null; user: { id: string; name: string }; at: number;
  scope: "bot" | "guild"; baseRevision: number;
  /** Who saved: a camel account or a Discord user, with the rights used (absent on events queued before it existed). */
  actor?: { kind: "camel" | "discord"; id: string; rights: "owner" | "manager" };
  revision: number; oldValues: ConfigValues; newValues: ConfigValues; changedKeys: string[];
}

/**
 * A call from one of the bot's pages (docs/design/pages.md §3): runs `ui[op][name].run(args, ctx, call)`. Built only by
 * the server (src/app/page-calls.ts): `call` is who is asking and with what rights, never anything a browser sent.
 * `version`, when set, is the version the page was loaded from: a different released version refuses the call.
 */
export interface PageEvent {
  kind: "page"; bot: string; guild: Snowflake; channel: Snowflake | null; at: number;
  /** `call.user`, for what reads any event's user (bot_events); bots get only `call`. */
  user: { id: string; name: string };
  op: "data" | "method"; name: string; args: Json; call: PageCall; version?: number;
  /** Internal session hash and request-scoped authorization for checks after queueing. Never exposed to bot code. */
  pageAuth?: { session: string; version: number;
    /** The server's entry the request's rights were judged by; absent when they needed none (an owner, a preview). */
    guilds?: import("./api/signup-context.ts").ListedGuild[]; access: import("./shared/bot-ui.ts").PageAccess; generation?: number; savedHash?: string | null;
    /** A preview its owner looks at as an admin or as its member: who the owner is, and the narrower rights. */
    viewAs?: { owner: string; rights: "manager" | "member" } };
}
export type { PageAccess, PageCall, PageRights, BotUi, PageHandlerSpec, JsonSchema } from "./shared/bot-ui.ts";

export type BotEvent = PageEvent | ConfigChangedEvent | MessageEvent | CommandEvent | InteractionEvent | ScheduleEvent | AgentEvent | ToolEvent | ReactionEvent | MemberEvent | AuthorizedEvent | MessageEditedEvent | MessageDeletedEvent
  | VoiceEvent | BoostEvent | AuditEvent | SpeechEvent | PresenceEvent | RecordingEvent | TwitchEvent | WebhookEvent | ErlcEvent | FeedEvent;

/**
 * An event as a bot's handler gets it: without the interaction's token, an alarm's claim, or the event's delivery id. Bots never hold the token (it would let them answer Discord around the host); `ctx.reply` completes the
 * interaction through the host.
 */
export type BotVisibleEvent = WithoutToken<BotEvent>;
type WithoutToken<E> = E extends { interaction: { token: string } } ? Omit<E, "interaction" | "delivery" | "chain"> & { interaction: { id: Snowflake } }
  : E extends ScheduleEvent ? Omit<E, "claim" | "jitterMs" | "delivery" | "chain"> : Omit<E, "delivery" | "chain">;
/** The handlers the runtime calls on a bot's default export, in this order (what `check` reports). */
export const HANDLERS = ["configChanged", "message", "command", "interaction", "schedule", "agent", "reaction", "member", "messageEdited", "messageDeleted", "voice", "boost", "audit", "speech", "authorized", "presence", "recording", "twitch", "webhook", "erlc", "feed"] as const;
/** And `tool`: a tool event runs its tool's `run` (the `tools` export), not a default-export handler; `page`, the `ui` export's. */
export type HandlerName = (typeof HANDLERS)[number] | "tool" | "page";
export const HANDLER_OF: Record<BotEvent["kind"], HandlerName> = {
  configChanged: "configChanged", page: "page",
  message: "message", command: "command", interaction: "interaction", schedule: "schedule", agent: "agent", tool: "tool", reaction: "reaction", member: "member",
  messageEdited: "messageEdited", messageDeleted: "messageDeleted", voice: "voice", boost: "boost", audit: "audit", speech: "speech",
  authorized: "authorized", presence: "presence", recording: "recording", twitch: "twitch", webhook: "webhook", erlc: "erlc", feed: "feed",
};

/**
 * An embed on a message a bot received or read back (a bot's, or a link's preview), in a sent embed's shape, so it can
 * be sent again; with its author and time (ISO 8601), which a bot's own embeds don't set.
 */
export interface ReceivedEmbed {
  title?: string; description?: string; url?: string; color?: number; fields?: Array<{ name: string; value: string; inline?: boolean }>;
  footer?: { text: string }; image?: { url: string }; thumbnail?: { url: string }; author?: { name: string; url?: string }; timestamp?: string;
}

/**
 * A Discord message a bot sends (validated by the host: sizes, embed and component shapes, namespaced custom ids):
 * content with embeds and rows, or a layout (Discord's Components V2), never both.
 */
export type OutgoingMessage = ContentMessage | LayoutMessage;

export interface ContentMessage {
  content?: string;
  /** Roles this message may ping (up to 10 ids, duplicates dropped), without a capability. Still mention them as <@&id>. */
  pingRoles?: Snowflake[];
  embeds?: Array<{ title?: string; description?: string; url?: string; color?: number; fields?: Array<{ name: string; value: string; inline?: boolean }>; footer?: { text: string }; image?: { url: string }; thumbnail?: { url: string } }>;
  components?: MessageRow[];
  layout?: never;
  /** Only for interaction replies. */
  ephemeral?: boolean;
  /** Uploaded with it, as attachments (an embed's `attachment://<name>` shows one); an edit's replace the message's. */
  files?: OutgoingFile[];
}

/** A message of layout components (Discord's IS_COMPONENTS_V2): no content or embeds, and a layout for good once sent. */
export interface LayoutMessage {
  layout: LayoutComponent[];
  /** As on ContentMessage: roles this message may ping, without a capability. */
  pingRoles?: Snowflake[];
  content?: never;
  embeds?: never;
  components?: never;
  ephemeral?: boolean;
  /** Shown only where a file, gallery or thumbnail names one (`attachment://<name>`). */
  files?: OutgoingFile[];
}

/** `modal`: the name of one of the manifest's modals, which the click opens (its submit is the bot's event). */
export type MessageButton = { type: "button"; customId?: string; url?: string; label: string; style?: "primary" | "secondary" | "success" | "danger" | "link"; emoji?: string; disabled?: boolean; modal?: string; dm?: false; activity?: true; page?: string };
/**
 * Chat in DMs, on the shared app (src/discord/dm-chat.ts): the click opens the person's DM talking to the bot, then is
 * its event with `dmOpened`. Label "Chat in DMs" and customId "dm" when left out. On an own app, a plain button.
 */
export type MessageDmButton = { type: "button"; dm: true; label?: string; customId?: string; style?: "primary" | "secondary" | "success" | "danger"; emoji?: string; disabled?: boolean };
/** `modal`: one of the manifest's modals, which choosing opens; its submit carries the choices as `values`. */
export type MessageSelect = { type: "select"; customId: string; placeholder?: string; options: Array<{ label: string; value: string; description?: string; emoji?: string; default?: boolean }>; min?: number; max?: number; disabled?: boolean; modal?: string };
/** The channel kinds a channel select may offer. */
export type ChannelKind = "text" | "voice" | "category" | "announcement" | "thread" | "stage" | "forum" | "media";
/** A select Discord fills with the server's members, roles, both, or channels: its values are their ids. */
export type MessagePickerSelect = {
  type: "userSelect" | "roleSelect" | "mentionableSelect" | "channelSelect";
  customId: string;
  placeholder?: string;
  /** 0-25 (1 and 1 by default). */
  min?: number;
  max?: number;
  /** Picked to start with: ids, a mentionable's as `{ user }` or `{ role }`. */
  defaults?: Array<Snowflake | { user: Snowflake } | { role: Snowflake }>;
  channelTypes?: ChannelKind[];
  disabled?: boolean;
  /** One of the manifest's modals, which choosing opens; its submit carries the ids chosen as `values`. */
  modal?: string;
};
export type MessageRow = { type: "row"; components: Array<MessageButton | MessageDmButton | MessageSelect | MessagePickerSelect> };
/** An image (or a gallery's video): https, or `attachment://<name>` for one of the message's files. */
export type LayoutMedia = { url: string; description?: string; spoiler?: boolean };
export type LayoutText = { type: "text"; content: string };
export type LayoutThumbnail = { type: "thumbnail" } & LayoutMedia;
export type LayoutSection = { type: "section"; text: string | string[]; accessory: LayoutThumbnail | MessageButton | MessageDmButton };
export type LayoutGallery = { type: "gallery"; items: LayoutMedia[] };
export type LayoutFile = { type: "file"; url: string; spoiler?: boolean };
export type LayoutSeparator = { type: "separator"; divider?: boolean; spacing?: "small" | "large" };
export type LayoutContainer = { type: "container"; components: Array<Exclude<LayoutComponent, LayoutContainer>>; accentColor?: number; spoiler?: boolean };
export type LayoutComponent = LayoutContainer | LayoutSection | LayoutText | LayoutGallery | LayoutFile | LayoutSeparator | MessageRow;

/** A file on a bot's message, as the bridge resolved it (the bot's bytes, or an image it made): src/discord/files.ts checks it. */
export interface OutgoingFile {
  name: string;
  data: Uint8Array;
  contentType?: string;
  /**
   * Set by the bridge on a file ctx.images.renderSvg drew with one of a server's pictures (a pic_ id): like the picture
   * itself, it posts only in that server (attachPictures), or in a DM sent from that server's events.
   */
  guild?: string;
}

/** `ctx.images.generate`'s request, as the bridge checked it: images to edit are an attachment's URL or bytes. */
export interface ImageRequest {
  prompt: string;
  size?: "1024x1024" | "1536x1024" | "1024x1536";
  quality?: "low" | "medium" | "high";
  images?: Array<{ url: string } | { data: Uint8Array; contentType: string }>;
}

/**
 * `ctx.decide`'s questions (camelRun's decisions, its docs/guides/decisions.md): yes/no (`noul`), one of a set of options
 * (`choice`, `{option: description}`), or a level on a scale (`score`, levels lowest first).
 */
export type DecisionQuestion =
  | { type: "noul"; instructions: string; criteria?: { true?: string; false?: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };
/** What a decision's questions are about: text, or JSON (an object or an array). */
export type DecisionState = string | { [key: string]: Json } | Json[];
export interface DecisionItem { state: DecisionState; questions: Record<string, DecisionQuestion> }
/** An answer: `noul` the probability it is true; `choice` the likeliest option; `score` the expected level from 0. */
export type DecisionAnswer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> }
  | { type: "score"; score: number; confidence: number; probabilities: number[] };
/** `ctx.decide`'s request, as the bridge checked its shape (camelRun checks the rest): one state, or a batch of `items`. */
export type DecisionRequest = DecisionItem | { items: DecisionItem[] };
/** One state's answers, or a batch's in order: each item's answers, or why it alone failed. */
export type DecisionResult =
  | { answers: Record<string, DecisionAnswer> }
  | { results: Array<{ answers: Record<string, DecisionAnswer> } | { error: { message: string } }> };

/** An image camelRun made. */
export interface GeneratedImage { data: Uint8Array; contentType: string; width: number; height: number }
export type SvgPicture = { bytes: Uint8Array; contentType: "image/png" | "image/jpeg" };
export type SvgPictureSize = { bytes: number; width: number; height: number };

/** An image a model sees (`ctx.ai`'s, or an agent send's), as the bridge checked it: an attachment's URL and what it says of itself, or an event's file's bytes. */
export type AiImage = { url: string; name?: string; contentType?: string; size?: number } | { data: Uint8Array; name?: string; contentType?: string };

export type SqlValue = string | number | bigint | null | Uint8Array;
export type SqlRow = Record<string, SqlValue>;
export interface SqlBatchStatement { sql: string; params?: SqlValue[] }
export interface SqlBatchResult { rows: SqlRow[]; changes: number; lastInsertRowid: number | null }

export type GameKind = "minecraft" | "bedrock" | "source" | "fivem";
/** ctx.games.status's question: a public server, by name or IP; `port` defaults by kind. */
export interface GameQuery { kind: GameKind; host: string; port?: number }
/** ctx.games.status's answer (bot-sdk.d.ts GameStatus); `online: false` when the server didn't answer in time or sensibly. */
export interface GameStatus {
  online: boolean;
  name?: string;
  motd?: string;
  players: { online: number; max: number; sample?: Array<{ name: string; id?: string }> };
  version?: string;
  map?: string;
  latencyMs: number;
  raw?: Record<string, unknown>;
}

/**
 * Everything a running handler can reach, one event at a time. The runtime turns each `ctx.*` call in the sandbox into
 * a call here (the methods take plain JSON-able arguments). Implementations must enforce their own limits and never
 * trust arguments.
 */
export interface BotHost {
  /** Bot-wide storage; omitted hosts alias the event database. */
  shared?: { sql: BotHost["sql"] };
  config?(): Promise<ConfigValues>;
  /** The bot's current command prefix: its name on the shared app, or "" on its own app. */
  commandPrefix?(): Promise<string>;
  /**
   * ctx.othersServer: whether the event's server was reached through the bot's public link (a bot_public_servers row),
   * or, on its own app, is owned on Discord by neither the bot's owner nor an editor (guild-access.ts's strangerSql).
   * Omitted, false: previews, replays and events with no server.
   */
  othersServer?(): Promise<boolean>;
  webhooks?: WebhookHost;
  discord: {
    reply(event: BotEvent, message: OutgoingMessage | string): Promise<{ id: Snowflake | null }>;
    send(channel: Snowflake, message: OutgoingMessage | string): Promise<{ id: Snowflake }>;
    edit(channel: Snowflake, messageId: Snowflake, message: OutgoingMessage | string): Promise<void>;
    /** Only one of the bot's own messages, as for edit. */
    delete(channel: Snowflake, messageId: Snowflake): Promise<void>;
    /** Anyone's messages in the bot's channels, and DMs to members of its servers (the manifest's `messages`). */
    deleteMessage(channel: Snowflake, messageId: Snowflake, options: ModerationOptions): Promise<void>;
    deleteMessages(channel: Snowflake, messageIds: Snowflake[], options: ModerationOptions): Promise<void>;
    dm(user: Snowflake, message: OutgoingMessage | string, options?: { guild?: Snowflake }): Promise<{ id: Snowflake }>;
    react(channel: Snowflake, messageId: Snowflake, emoji: string): Promise<void>;
    /** Threads and channels (the manifest's `channels`), and history (its `history`): src/discord/host.ts scopes them. */
    createThread(channel: Snowflake, options: ThreadOptions): Promise<{ id: Snowflake }>;
    createChannel(options: ChannelOptions): Promise<{ id: Snowflake }>;
    addMember(channel: Snowflake, user: Snowflake): Promise<void>;
    removeMember(channel: Snowflake, user: Snowflake): Promise<void>;
    editThread(thread: Snowflake, edit: ThreadEdit): Promise<void>;
    /** A channel it made (`channels`), or any channel in its servers (`manageChannels`). */
    deleteChannel(channel: Snowflake, options: ModerationOptions): Promise<void>;
    fetchMessages(channel: Snowflake, options: FetchOptions): Promise<FetchedMessage[]>;
    /** A made channel's overwrites (the manifest's `channels` and `roles`), or any channel's, @everyone's too (`manageChannels`). */
    setPermissions(channel: Snowflake, target: PermissionTarget, permissions: ChannelPermissions | null, options: ModerationOptions): Promise<void>;
    /** Any channel in the bot's servers (the manifest's `manageChannels`; getChannel with `channels` too). */
    getChannel(channel: Snowflake): Promise<ChannelInfo>;
    editChannel(channel: Snowflake, edit: ChannelEdit, options: ModerationOptions): Promise<void>;
    /** @everyone's Send Messages (and threads) denied, or that deny lifted; its other permissions kept. */
    lockChannel(channel: Snowflake, options: ModerationOptions): Promise<void>;
    unlockChannel(channel: Snowflake, options: ModerationOptions): Promise<void>;
    /** @everyone's View Channel denied, or that deny lifted. */
    hideChannel(channel: Snowflake, options: ModerationOptions): Promise<void>;
    unhideChannel(channel: Snowflake, options: ModerationOptions): Promise<void>;
    cloneChannel(channel: Snowflake, options: CloneOptions): Promise<{ id: Snowflake }>;
    /** Moderation (the manifest's `moderation`): in the bot's servers, as Discord's role hierarchy allows. */
    kick(guild: Snowflake, user: Snowflake, options: ModerationOptions): Promise<void>;
    ban(guild: Snowflake, user: Snowflake, options: BanOptions): Promise<void>;
    unban(guild: Snowflake, user: Snowflake, options: ModerationOptions): Promise<void>;
    /** Seconds from now, an ISO time, or null (or 0) to lift it. */
    timeout(guild: Snowflake, user: Snowflake, until: number | string | null, options: ModerationOptions): Promise<void>;
    /** null (or "") resets it to their name. */
    setNickname(guild: Snowflake, user: Snowflake, nick: string | null, options: ModerationOptions): Promise<void>;
    /** Roles (the manifest's `roles`): anyone's roles, and the roles the bot made. */
    addRole(guild: Snowflake, user: Snowflake, role: Snowflake, options: ModerationOptions): Promise<void>;
    removeRole(guild: Snowflake, user: Snowflake, role: Snowflake, options: ModerationOptions): Promise<void>;
    createRole(options: RoleOptions): Promise<{ id: Snowflake }>;
    editRole(role: Snowflake, edit: RoleEdit): Promise<void>;
    deleteRole(role: Snowflake): Promise<void>;
    /** With `moderation` or `roles`. */
    listRoles(guild: Snowflake): Promise<GuildRole[]>;
    botRole(guild?: Snowflake): Promise<{ id: Snowflake; name: string; position: number } | null>;
    /** No capability needed. Undefined guild uses the event's server (or the bot's only one); null if the role is absent. */
    getRole(guild: Snowflake | undefined, role: Snowflake): Promise<{ id: Snowflake; name: string; mentionable: boolean; managed: boolean } | null>;
    /** With no capability: Discord needs no permission or intent to read one member. */
    fetchMember(guild: Snowflake, user: Snowflake): Promise<GuildMember | null>;
    /**
     * A member's permissions by name, in the server or (`channel`) in one of its channels, its overwrites applied: all of
     * them for its owner or an Administrator, none in a channel they can't view, only `view` and `history` while they are
     * timed out (as Discord leaves a timed-out member). null when they aren't in the server. With `moderation` or `roles`,
     * or with neither in a page call for its own caller in its own server (pageCaller): in another channel than the
     * call's own (pageCallChannel), a public link's server must still have allowed one of them.
     */
    memberPermissions(guild: Snowflake, user: Snowflake, channel: Snowflake | null): Promise<CommandPermission[] | null>;
    /**
     * Any of the bot's servers' channels and categories its app can view (null: the event's server, or the bot's only
     * one), as getChannel gives one, in Discord's order: needs nothing in the manifest. Changing them keeps its rules.
     */
    listChannels(guild: Snowflake | null): Promise<ChannelInfo[]>;
    /** Any of the bot's servers (null: the event's, or the bot's only one): its name, icon, owner, member and boost counts. */
    getServer(guild: Snowflake | null): Promise<ServerInfo>;
    /** Its members (the manifest's `members`: Discord's Server Members intent), by id, a page at a time. */
    listMembers(guild: Snowflake | null, options: MemberListOptions): Promise<GuildMember[]>;
    /**
     * A member's status, custom status and activities (the manifest's `presence`: Discord's Presence intent), in one of
     * its servers (null: the event's, or the bot's only one).
     */
    getPresence(user: Snowflake, guild: Snowflake | null): Promise<MemberPresence>;
    /** Its invites and their uses (the manifest's `invites`: Manage Server). */
    listInvites(guild: Snowflake | null): Promise<Invite[]>;
    /** Its audit log, newest first (the manifest's `audit`: View Audit Log). */
    fetchAuditLog(guild: Snowflake | null, options: AuditLogOptions): Promise<AuditEntry[]>;
    /**
     * The link to Discord's screen where someone allows the bot's own app to add them to servers (the manifest's
     * `joinServers`; src/discord/authorizations.ts): `data` comes back in the `authorized` event. Own app only.
     */
    authorizeLink(options: AuthorizeLinkOptions): Promise<{ url: string }>;
    /**
     * Add someone who authorized the bot (an `authorized` event) to one of its servers, with `roles` (the manifest's
     * `roles` too). `added` false: they were in it already.
     */
    addToServer(guild: Snowflake, user: Snowflake, options: AddToServerOptions): Promise<{ added: boolean }>;
    /**
     * Leave one of the bot's servers: its own app leaves it; on the shared app only this bot is removed from it (the
     * camel app never leaves). `left` false when it wasn't in it.
     */
    leaveServer(guild: Snowflake): Promise<{ left: boolean }>;
    /** Replace the calling dashboard manager's server's commands or forms; only in ui.methods. */
    setServerCommands(commands: ServerCommand[]): Promise<string[]>;
    setServerForms(forms: Record<string, BotModal>): Promise<void>;
    /**
     * Move a member in voice to another voice channel of the server, or (null) disconnect them (the manifest's
     * `moveMembers`: Move Members): rate-limited and counted by the moderation breaker as moderation is.
     */
    moveMember(guild: Snowflake, user: Snowflake, channel: Snowflake | null, options: ModerationOptions): Promise<void>;
    /** Pin or unpin a message in the bot's channels (the manifest's `pins`: Pin Messages); its pins (`pins` or `history`). */
    pin(channel: Snowflake, messageId: Snowflake, options: ModerationOptions): Promise<void>;
    unpin(channel: Snowflake, messageId: Snowflake, options: ModerationOptions): Promise<void>;
    listPins(channel: Snowflake, options: PinListOptions): Promise<PinnedMessage[]>;
    /**
     * A server's emojis and stickers (null: the event's, or the bot's only one), and making and deleting them (the
     * manifest's `manageExpressions`: Create Expressions and Manage Expressions). Deleting one it didn't make is counted
     * by the moderation breaker.
     */
    listEmojis(guild: Snowflake | null): Promise<ServerEmoji[]>;
    createEmoji(options: EmojiOptions): Promise<ServerEmoji>;
    deleteEmoji(emoji: Snowflake, options: ModerationOptions): Promise<void>;
    listStickers(guild: Snowflake | null): Promise<ServerSticker[]>;
    createSticker(options: StickerOptions): Promise<ServerSticker>;
    deleteSticker(sticker: Snowflake, options: ModerationOptions): Promise<void>;
    /**
     * A server's scheduled events; making them, and changing and deleting those it made (the manifest's
     * `scheduledEvents`: Create Events), or anyone's (`manageEvents`: Manage Events, its deletes counted by the breaker).
     */
    listScheduledEvents(guild: Snowflake | null): Promise<ScheduledEvent[]>;
    createScheduledEvent(options: ScheduledEventOptions): Promise<ScheduledEvent>;
    editScheduledEvent(event: Snowflake, edit: ScheduledEventEdit): Promise<ScheduledEvent>;
    deleteScheduledEvent(event: Snowflake): Promise<void>;
  };
  /**
   * Statements arrive serialized per event: the runtime sends the next only once the last has settled, in the order the
   * bot made them, even when it starts several at once (`Promise.all`, in a transaction or not).
   */
  sql: {
    exec(sql: string, params: SqlValue[]): Promise<{ changes: number; lastInsertRowid: number | null }>;
    query(sql: string, params: SqlValue[]): Promise<SqlRow[]>;
    /** Optional atomic multi-statement batch; hosts without one fall back to sequential exec/query inside a savepoint. */
    batch?(statements: ReadonlyArray<SqlBatchStatement>): Promise<SqlBatchResult[]>;
    /**
     * Opens a transaction for the rest of the handler's statements until `commit`/`rollback`, nested in the one open (a
     * savepoint): its depth (1 the outermost), which they name. Ending one that isn't the innermost fails the event.
     */
    begin(): Promise<number | void>;
    commit(depth?: number): Promise<void>;
    rollback(depth?: number): Promise<void>;
  };
  /**
   * `bytes`: a body that isn't text (a picture, a PDF), as it was; `body` is then "". `maxBytes`: the most such a body
   * may be, when less than the host's own cap (the room the event's files have).
   */
  fetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string; maxBytes?: number }): Promise<{ status: number; headers: Record<string, string>; body: string; bytes?: Uint8Array }>;
  /**
   * `audio` is transcribed first, and its transcripts lead the input; `images` go with it, for the model to see.
   * `deadline` (epoch ms): when the call gives up, so the handler still has time to answer within its event's.
   */
  ai(request: { prompt?: string; messages?: Array<{ role: "user" | "assistant"; content: string }>; system?: string; model?: string; json?: boolean; audio?: AudioInput[]; images?: AiImage[] }, options?: { deadline?: number }): Promise<{ text: string; json?: unknown }>;
  /** camelRun's transcription of one audio attachment, billed to the owner's shared bots pool. */
  transcribe(audio: AudioInput, options: { language?: string; prompt?: string }): Promise<Transcript>;
  images: {
    /** An image camelRun makes (or edits), billed to the owner's shared bots pool. `deadline` (epoch ms): as `ai`'s. */
    generate(request: ImageRequest, options?: { deadline?: number }): Promise<GeneratedImage>;
    /** renderSvg's `asset:NAME` (src/runtime/svg-pictures.ts): this bot's saved image (src/api/image-assets.ts), or null. */
    asset?(name: string): Promise<SvgPicture | null>;
    /** This bot's saved images' names, for an unknown name's error. */
    assetNames?(): Promise<string[]>;
    /** renderSvg's `pic_` ids: a page picture of the event's server (a test run's: the test server's), or null. */
    picture?(id: string): Promise<SvgPicture | null>;
    /** Stored bytes and dimensions by asset:NAME or pic_ id. Missing pictures are omitted. */
    sizes?(refs: string[]): Promise<Map<string, SvgPictureSize>>;
    /**
     * Take one of the bot's ctx.fetch requests this minute for a new avatar or icon download. False past the limit.
     * A host without it downloads none: links draw their default avatars.
     */
    takeFetch?(): boolean;
  };
  /**
   * Typed answers with probabilities from camelRun's decision model, billed to the owner's shared bots pool as `ai` is.
   * `deadline` (epoch ms): when the call gives up, as `ai`'s.
   */
  decide(request: DecisionRequest, options?: { deadline?: number }): Promise<DecisionResult>;
  /** Public game servers' status (src/games/status.ts). */
  games: { status(query: GameQuery): Promise<GameStatus> };
  feeds?: Feeds;
  /** `at`'s `when` is a delay in ms or an ISO-8601 time; `data` is JSON. */
  schedule: { every(name: string, spec: string | number, data?: Json): Promise<void>; at(name: string, when: string | number, data?: Json): Promise<void>; cancel(name: string): Promise<void> };
  /** The bot's agents (docs/agents.md): `name` is a manifest agent (its only one when null), `key` the bot's own. */
  /**
   * Voice channels (the manifest's `listen`; src/app/voice.ts): join one to listen (what people say comes as `speech`
   * events, transcripts) and, with `speak`, talk with them through a realtime voice model; and leave (the event's server, or the
   * bot's only one in voice, when null). Absent where voice is off (VOICE).
   */
  voice?: {
    /**
     * `channel` null: the voice channel the event's person is in (a command's caller: "join me"). `options` as bot code
     * gave them, checked by the host (src/app/voice-options.ts).
     */
    join(channel: Snowflake | null, options?: unknown): Promise<{ channel: Snowflake; guild: Snowflake }>;
    /** The voice channel `user` is in now, in `guild` (the event's when null); null when they aren't in one. */
    channelOf(user: Snowflake, guild: Snowflake | null): Promise<Snowflake | null>;
    leave(guild: Snowflake | null): Promise<{ left: boolean }>;
    /** Cut off what its voice model is saying: `guild` the event's, or the bot's only call, when null. */
    stop(guild: Snowflake | null): Promise<{ stopped: boolean }>;
    /** Say `text` word for word in its call's voice (camelRun's text to speech), after what it is saying (`interrupt`: now). */
    say(text: string, options: { guild: Snowflake | null; interrupt?: boolean }): Promise<{ queued: number }>;
    /** Its voice model speaks up on its own about `instructions`. */
    prompt(instructions: string, options: { guild: Snowflake | null; interrupt?: boolean }): Promise<{ queued: number }>;
    /** Play audio in its call (the manifest's `playAudio`): an https URL camelRun reads as it plays, or a file's bytes. */
    play(source: { url: string } | { bytes: Uint8Array }, options: { guild: Snowflake | null; title?: string; next?: boolean; volume?: number }): Promise<{ track: string; position: number }>;
    /** What its call plays and has waiting, after `action` and `volume` when given. */
    audio(options: { guild: Snowflake | null; action?: "pause" | "resume" | "skip" | "stop"; volume?: number }): Promise<VoiceAudioState>;
    /** The calls the bot is in now. */
    list(): Promise<Array<{ guild: Snowflake; channel: Snowflake; speaks: boolean; since: number }>>;
    /**
     * Recording its call (the manifest's `recordVoice`): `guild` the event's, or the bot's only call, when null. The
     * files' bytes are fetched by name (`file`), into the event's files. Absent where recording is off.
     */
    record?: {
      start(guild: Snowflake | null, options?: unknown): Promise<{ id: string; guild: Snowflake; channel: Snowflake; tracks: "mixed" | "speakers"; maxMinutes: number }>;
      stop(guild: Snowflake | null): Promise<VoiceRecording>;
      get(id: string): Promise<VoiceRecording>;
      delete(id: string): Promise<{ deleted: boolean }>;
      file(id: string, name: string): Promise<Uint8Array>;
    };
  };
  /**
   * Roblox (ctx.roblox; src/app/roblox-host.ts): public reads cached per node, the Roblox accounts people linked on
   * camel's link page, and rank changes (the manifest's `robloxRanks`). Absent where it isn't set up.
   */
  roblox?: RobloxHost;
  agent: {
    send(name: string | null, key: string, text: string, options: AgentSendOptions): Promise<{ turn: string }>;
    stop(name: string | null, key: string): Promise<void>;
    reset(name: string | null, key: string): Promise<void>;
  };
  /**
   * Twitch (src/app/twitch.ts): reads through camel's Twitch app, cached, and the channels the bot hears go live (the
   * manifest's `twitch`). Absent where Twitch isn't set up (TWITCH_CLIENT_ID and the rest).
   */
  twitch?: TwitchHost;
  log(level: "info" | "warn" | "error", message: string): void;
  /**
   * The bot's secrets (ctx.secrets; src/app/bot-secrets.ts): their names, and the values of those a ctx.fetch carries
   * (src/runtime/secrets.ts). Absent where secrets are off (no vault): ctx.secrets is empty.
   */
  secrets?: {
    load?(names: readonly string[]): Promise<Record<string, { value: string; hosts: string[] | null; inBody: boolean; shared: boolean }>>;
    names(): Promise<string[]>;
    values(names: readonly string[]): Promise<Record<string, string>>;
  };
}

/** ctx.twitch: `login` is a channel's login (or its twitch.tv link). */
export interface TwitchHost {
  channel(login: string): Promise<TwitchChannel | null>;
  stream(login: string): Promise<TwitchStream | null>;
  clips(login: string, options: { days?: number; limit?: number }): Promise<TwitchClip[]>;
  videos(login: string, options: { type?: "all" | "archive" | "highlight" | "upload"; limit?: number }): Promise<TwitchVideo[]>;
  follow(login: string): Promise<{ followed: boolean }>;
  unfollow(login: string): Promise<{ unfollowed: boolean }>;
  following(): Promise<TwitchFollow[]>;
}

/** A Twitch channel: who it is, and what it streams (its title and game, live or not). */
export interface TwitchChannel {
  id: string; login: string; name: string; url: string; avatar: string; description: string;
  /** "partner", "affiliate" or "". */
  broadcasterType: string;
  /** Epoch ms. */
  createdAt: number;
  title: string; game: string; tags: string[]; language: string;
}

/** A live stream: `thumbnail` a 1280x720 picture of it, refreshed every few minutes. */
export interface TwitchStream {
  id: string; login: string; name: string; url: string; title: string; game: string; viewers: number;
  /** Epoch ms. */
  startedAt: number;
  thumbnail: string; tags: string[]; language: string; mature: boolean;
}

export interface TwitchClip { id: string; url: string; title: string; creator: string; views: number; createdAt: number; thumbnail: string; seconds: number }

export interface TwitchVideo { id: string; url: string; title: string; type: string; createdAt: number; seconds: number; views: number; thumbnail: string }

/** A channel the bot hears: from its manifest or its code's follow; `status` whether camel hears it yet. */
export interface TwitchFollow { login: string; from: "manifest" | "follow"; status: "listening" | "pending" | "not_found" }

/** A thread in one of the bot's channels: private (the default) or public; `message` starts a public one from a message. */
export interface ThreadOptions {
  name: string;
  private?: boolean;
  /** Added to it (10 at most). */
  members?: Snowflake[];
  message?: Snowflake;
  /** Minutes without messages before it archives itself: 60, 1440 (the default), 4320 or 10080. */
  autoArchive?: 60 | 1440 | 4320 | 10080;
  /** A forum's or media channel's post: its first message (its name when left out). */
  post?: OutgoingMessage | string;
}

/** A channel in one of the bot's servers (text by default): private (the default) to the bot, `members` and `roles`. */
export interface ChannelOptions {
  name: string;
  /** "text" by default; a "category" holds channels (`category` puts one under it); "voice" and "stage" are voice channels. */
  type?: "text" | "voice" | "category" | "announcement" | "stage" | "forum";
  /** The event's server by default (or the bot's only one). */
  guild?: Snowflake;
  /** A category of that server. */
  category?: Snowflake;
  topic?: string;
  private?: boolean;
  /** Let in as it is made (see, post, read back): 25 at most, with `roles` and `permissions`. */
  members?: Snowflake[];
  roles?: Snowflake[];
  /** A member's or a role's own allow and deny as it is made (on top of `members` and `roles` for those). */
  permissions?: Array<PermissionTarget & ChannelPermissions>;
}

/** A channel as getChannel gives it. @everyone's overwrite is the role whose id is the server's. */
export interface ChannelInfo {
  id: Snowflake;
  guild: Snowflake;
  name: string;
  type: "text" | "voice" | "category" | "announcement" | "stage" | "forum" | "media" | "thread" | "other";
  topic: string | null;
  /** Its category's id. */
  category: Snowflake | null;
  /** Seconds between a member's messages (0: off). */
  slowmode: number;
  nsfw: boolean;
  position: number;
  /** Each member's and role's own permissions here (the names a bot may set; others it has are left out). */
  overwrites: Array<PermissionTarget & { allow: ChannelPermission[]; deny: ChannelPermission[] }>;
}

/** What editChannel changes: `slowmode` 0-21600 seconds; `category` null takes it out of its category. */
export interface ChannelEdit { name?: string; topic?: string | null; slowmode?: number; nsfw?: boolean; category?: Snowflake | null; position?: number }

/** A copy of a channel (its settings and permissions, not its messages): its name by default. */
export interface CloneOptions extends ModerationOptions { name?: string }

export interface ThreadEdit { name?: string; archived?: boolean; locked?: boolean }

/** What a role or a channel overwrite may allow (Administrator, Manage Server and Manage Webhooks are never a bot's to give). */
export type RolePermission =
  | "view" | "send" | "history" | "react" | "attach" | "embed" | "threads" | "createThreads" | "externalEmojis" | "useCommands"
  | "connect" | "speak" | "mentionEveryone" | "manageMessages" | "manageThreads" | "manageChannels" | "manageRoles"
  | "manageNicknames" | "changeNickname" | "kick" | "ban" | "timeout";
/** What a command may require of whoever uses it: a role's permissions, or Manage Server or Administrator. */
export type CommandPermission = RolePermission | "manageServer" | "administrator";
export const COMMAND_PERMISSIONS = Object.freeze([
  "view", "send", "history", "react", "attach", "embed", "threads", "createThreads", "externalEmojis", "useCommands", "connect", "speak",
  "mentionEveryone", "manageMessages", "manageThreads", "manageChannels", "manageRoles", "manageNicknames", "changeNickname", "kick", "ban",
  "timeout", "manageServer", "administrator",
] as const satisfies readonly CommandPermission[]);
/** What a channel overwrite may allow or deny: the channel's own permissions among RolePermission. */
export type ChannelPermission = Exclude<RolePermission, "manageChannels" | "manageRoles" | "manageNicknames" | "changeNickname" | "kick" | "ban" | "timeout">;
export interface ChannelPermissions { allow?: ChannelPermission[]; deny?: ChannelPermission[] }
/** A member or a role, as an overwrite's target. */
export type PermissionTarget = { user: Snowflake } | { role: Snowflake };

/** Why, for the server's audit log (400 characters at most). */
export interface ModerationOptions { reason?: string }
export interface BanOptions extends ModerationOptions {
  /** Delete their messages from this far back: 0-604800 seconds (7 days). */
  deleteMessageSeconds?: number;
}

/** A role a bot makes, in the event's server by default (or its only one). */
export interface RoleOptions {
  name: string;
  guild?: Snowflake;
  /** 0xRRGGBB. */
  color?: number;
  /** Listed apart in the member list. */
  hoist?: boolean;
  mentionable?: boolean;
  /** None by default. */
  permissions?: RolePermission[];
}
/** `position`: its place among the server's roles (higher is above; 1 is just over @everyone). */
export type RoleEdit = Partial<Omit<RoleOptions, "guild">> & { position?: number };

/** A server's role, as listRoles gives it. */
export interface GuildRole {
  id: Snowflake;
  name: string;
  color: number;
  /** Higher is above: a bot only manages roles below its app's highest. */
  position: number;
  hoist: boolean;
  mentionable: boolean;
  /** A bot's or an integration's: nobody assigns it. */
  managed: boolean;
  /** What it allows, by name (any other bit left out): `administrator` is every permission. */
  permissions: CommandPermission[];
}

/** A server tag someone shows on their profile (Discord's "primary guild"): its text, its server, and its badge's URL. */
export interface ServerTag { text: string; guild: Snowflake; badge?: string }

/** A server member, as fetchMember gives it. */
export interface GuildMember {
  id: Snowflake;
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

/** A server, as getServer gives it: counts are Discord's estimates (`members`, `online`), as its invite screens show. */
export interface ServerInfo {
  id: Snowflake;
  name: string;
  /** Its icon's URL (PNG), or null. */
  icon: string | null;
  owner: Snowflake;
  members: number;
  online: number;
  boosts: number;
  /** Its boost level, 0-3. */
  level: number;
  /** Where Discord posts joins and boosts (the system channel), or null. */
  systemChannel: Snowflake | null;
  /** Epoch ms. */
  createdAt: number;
}

/** A page of a server's members, by id: `limit` 1-1000 (100), `after` the last id of the page before. */
export interface MemberListOptions { limit?: number; after?: Snowflake }

export interface AuthorizeLinkOptions {
  /** Up to 100 characters, back in the `authorized` event (which server to join, a code): people can read it. */
  data?: string;
}

export interface AddToServerOptions {
  /** Roles they get on joining (the manifest's `roles`): up to 10. */
  roles?: Snowflake[];
  reason?: string;
}

/** An invite to a server, as listInvites gives it. */
export interface Invite {
  code: string;
  /** Who made it (null for one of the server's own, as a vanity URL). */
  inviter: Snowflake | null;
  channel: Snowflake | null;
  uses: number;
  /** 0: unlimited. */
  maxUses: number;
  /** Epoch ms, or null when it never expires. */
  expiresAt: number | null;
  createdAt: number;
}

/** Which audit log entries: of an action, by someone, before an entry; `limit` 1-100 (50). */
export interface AuditLogOptions { action?: AuditAction; user?: Snowflake; before?: Snowflake; limit?: number }

/** A page of a channel's messages: `limit` 1-100 (50), before or after a message. */
export interface FetchOptions { limit?: number; before?: Snowflake; after?: Snowflake }

/** A message read back from a channel (oldest first). */
export interface FetchedMessage {
  id: Snowflake;
  content: string;
  author: { id: Snowflake; name: string; avatar: string; bot: boolean };
  /** Epoch ms; `editedAt` when it was edited. */
  at: number;
  editedAt?: number;
  replyTo?: Snowflake;
  attachments?: Attachment[];
  embeds?: ReceivedEmbed[];
  stickers?: MessageSticker[];
}

/** A pinned message (listPins): when it was pinned, epoch ms. */
export interface PinnedMessage extends FetchedMessage { pinnedAt: number }
/** listPins' page: `limit` 1-50 (50), pinned before `before` (epoch ms or an ISO time; a page's last `pinnedAt`). */
export interface PinListOptions { limit?: number; before?: number | string }

/** An image for createEmoji or createSticker, as the bridge read it: its bytes (the host checks their type and size). */
export interface ExpressionImage { data: Uint8Array; contentType?: string }
/** createEmoji's options, as the bridge read them: `roles` limits who may use it (none: everyone). */
export interface EmojiOptions { name: string; image: ExpressionImage; guild?: Snowflake; roles?: Snowflake[] }
/** createSticker's options: `tags`, the emoji or words it comes up for (Discord's autocomplete). */
export interface StickerOptions { name: string; tags: string; description?: string; image: ExpressionImage; guild?: Snowflake }
/** A server's custom emoji: `mention` writes it in a message (`<:name:id>`); `mine`: the bot made it. */
export interface ServerEmoji { id: Snowflake; name: string; animated: boolean; url: string; mention: string; roles: Snowflake[]; available: boolean; mine: boolean }
/** A server's sticker: `url` null for a Lottie one. */
export interface ServerSticker { id: Snowflake; name: string; description: string; tags: string; format: StickerFormat; url: string | null; available: boolean; mine: boolean }

/**
 * A server's scheduled event (its Events tab): in a voice or stage `channel`, or at a `location` (a place or a link).
 * Times are epoch ms; `interested`, the people who said they're interested; `mine`: the bot made it.
 */
export interface ScheduledEvent {
  id: Snowflake; guild: Snowflake; name: string; description: string | null; start: number; end: number | null;
  channel: Snowflake | null; location: string | null; status: "scheduled" | "active" | "completed" | "canceled";
  creator: Snowflake | null; interested: number; url: string; mine: boolean;
}
/** createScheduledEvent's options, as the bridge read them: times as epoch ms or ISO; a `channel` or a `location`. */
export interface ScheduledEventOptions {
  name: string; start: number | string; end?: number | string | null; description?: string | null;
  channel?: Snowflake; location?: string; guild?: Snowflake;
}
/** editScheduledEvent's change: its fields, and `status` to start, end or cancel it. */
export type ScheduledEventEdit = Partial<Omit<ScheduledEventOptions, "guild">> & { status?: "active" | "completed" | "canceled" };

/** `agent.send`'s options, as the bridge checked them. */
export interface AgentSendOptions {
  /** Stream the answer into Discord: as the event's reply (true), or as a new message in a channel. */
  stream?: true | { channel: Snowflake };
  /** Who is speaking; the event's user by default. */
  user?: { id: string; name: string };
  maxUsd?: number;
  data?: Record<string, string>;
  /** Transcribed before the turn starts; the transcripts lead its text. */
  audio?: AudioInput[];
  /** Its model sees them with the text, or alone: the message's files in camelRun. */
  images?: AiImage[];
}

/**
 * Why a storage call failed, on the error's `code`; the runtime maps it to `EventOutcome.reason`. Errors without one of
 * these codes are the bot's own SQL errors, as SQLite reports them (a syntax error, a constraint).
 * - "quota": a size or count limit (the database's size, a query's rows or bytes, an event's changes);
 * - "timeout": a statement ran past its deadline;
 * - "refused": SQL a bot may not run (docs/bot-authoring.md);
 * - "lost_claim": this node no longer owns the bot, so the event's writes were not kept.
 */
export type StorageErrorCode = "quota" | "timeout" | "refused" | "lost_claim";

/**
 * One bot's storage on the node that owns it. The runtime runs each handler as one event: `beginEvent`, the handler's
 * `ctx.sql` calls through `sql`, then `commitEvent`, or `abortEvent` when the handler failed. Events take turns.
 *
 * `commitEvent` resolves once the event's writes are durable; when it rejects they were not kept, or, if Postgres could
 * not say, may have been (the event is not retried: at most once). Discord actions, `fetch` and `ai` are not part of
 * the event: they take effect when made, so a handler whose commit fails may already have replied.
 */
export interface BotStorage {
  sql: BotHost["sql"];
  beginEvent(): Promise<void>;
  /**
   * The record's position in the bot's log, or null when the event wrote nothing; `delivery` is recorded with it.
   * `wrote`: whether the event's own statements changed rows it kept, the delivery's aside (bot_events.worked).
   */
  commitEvent(options?: { delivery?: string }): Promise<{ seq: number | null; wrote?: boolean }>;
  abortEvent(): void;
}

/** A bot version's manifest: what the edge registers and the scheduler runs. */
/** What ctx.voice.audio tells: the track playing (where it is), those waiting, the volume, whether it is paused. */
export type VoiceAudioState = { playing: { id: string; title: string | null; positionMs: number } | null; queue: Array<{ id: string; title: string | null }>; volume: number; paused: boolean };

export interface BotManifest {
  storage?: "bot" | "server";
  /** Ordered, append-only SQL migrations for the event database. */
  migrations?: string[];
  /** Ordered, append-only SQL migrations for the shared database. */
  sharedMigrations?: string[];
  config?: ConfigSchema;
  commands?: Array<{
    name: string;
    description: string;
    options?: Array<{ name: string; description: string; type: "string" | "integer" | "number" | "boolean" | "user" | "channel" | "role" | "mentionable" | "attachment"; required?: boolean; choices?: Array<{ name: string; value: string | number }>; fileTypes?: string[]; channelTypes?: ChannelKind[] }>;
    /**
     * Under a group: `/<bot> <group> <name>` on the shared app, `/<group> <name>` on an own app (src/discord/commands.ts,
     * COMMAND_LIMITS). Two groups may each have a command of the same name: an event's `group` and `name` name one.
     */
    group?: string;
    /** Answer privately: only the user who ran the command sees the replies. */
    ephemeral?: boolean;
    /**
     * Usable in DMs with the bot too, under its own app (src/discord/commands.ts appCommands): the event's guild is null
     * there. Not with `requires`. The shared app's commands are guild commands: never in DMs.
     */
    dms?: boolean;
    /**
     * Usable by anyone who adds the bot's own app to their account ("Add to my apps"): in any server (the app need not be
     * in it), group DM or DM, as well as where the app is installed (src/discord/commands.ts appCommands). There, where
     * the app isn't in the server, the event has `context: "user"` and the bot can only answer the command (host.ts).
     * Not with `requires`. The shared app's commands are guild commands: never user-installed.
     */
    userInstall?: boolean;
    /**
     * Only members with all of these permissions (in the channel) may use it; Discord hides it from the rest. The
     * edge checks it too, before the bot runs.
     */
    requires?: CommandPermission[];
    /**
     * Open this form instead of running the bot (a command with a modal has no options): its own, or one of `modals`
     * by name. Its submit is an `InteractionEvent` with `customId` the command's name (`group` its group's) and the fields' values.
     */
    modal?: BotModal | string;
  }>;
  /**
   * Forms by name, which a button opens (`modal: "<name>"`, the edge answering the click with it) as a command can.
   * They are the version's, so a button keeps opening its form while the version that sent it is released.
   */
  modals?: Record<string, BotModal>;
  /** Shared public RSS/Atom watches. */
  feeds?: FeedSubscription[];
  /** Declarative schedules, each running the `schedule` handler with its name: a cron string or an interval in ms. `scope: "guild"` fans out one isolated event per installed server. `ctx.schedule` sets dynamic ones. */
  schedules?: Array<{ name: string; every: string | number; scope?: "bot" | "guild" }>;
  webhooks?: Array<{ name: string }>;
  /** The bot's agents by name (docs/agents.md): each a camelRun definition, applied on release. */
  agents?: Record<string, BotAgentConfig>;
  /**
   * The bot's tools, read from its `tools` export when it is bundled (never written in the manifest itself): what its
   * agents may call, served over MCP (src/api/agent-tools.ts).
   */
  tools?: BotToolSpec[];
  /**
   * The bot's page data and methods, read from its `ui` export when it is bundled (never written in the manifest
   * itself), without their functions (docs/design/pages.md §3).
   */
  ui?: BotUi;
  /**
   * It creates and manages threads and channels (ctx.discord.createThread and the rest): its servers are asked for
   * Manage Channels and Manage Threads, and the owner sees that when publishing and adding it.
   */
  channels?: boolean;
  /** It reads its channels' messages (ctx.discord.fetchMessages), older ones included. */
  history?: boolean;
  /**
   * It kicks, bans, times out and renames members (ctx.discord.kick and the rest): its servers are asked for Kick
   * Members, Ban Members, Moderate Members and Manage Nicknames, and the owner sees that when publishing and adding it.
   */
  moderation?: boolean;
  /**
   * It deletes anyone's messages in its channels and DMs members of its servers (ctx.discord.deleteMessage,
   * deleteMessages and dm): its servers are asked for Manage Messages, and the owner sees that when publishing and adding it.
   * Without it, dm may still reach a server owner once in 10 minutes per bot and owner (options.guild or the event's).
   */
  messages?: boolean;
  /** It hears messages edited and deleted in its channels (the `messageEdited` and `messageDeleted` handlers). */
  edits?: boolean;
  /**
   * Its message handler hears bots' and webhooks' messages too (`"camel"`: only other camel bots'), within the
   * platform's limits against loops (src/discord/hear-bots.ts). Never its own.
   */
  hearBots?: boolean | "camel";
  /**
   * Which messages reach its message handler: every one it sees (`"all"`, the default), or only those addressed to it
   * (`"addressed"`: its mention, name or prefix first, a reply to it, a DM): the rest make no event at all, so no inbox
   * row, no turn and no Activity row (src/discord/messages.ts `addressedOnly`).
   */
  messageEvents?: "all" | "addressed";
  /**
   * It chats in DMs with the shared camel app (needs a message handler): people can talk to it there, and their DMs
   * reach its message handler (src/discord/messages.ts dmRoute). Not the per-command `dms`; an own app's bot ignores it
   * (every DM to its own app is its). Left out: what migrations/111 carried over (a bot that answered in a DM in its
   * last 30 days), else off.
   */
  dmChat?: boolean;
  /**
   * It gives and takes roles, makes roles, and changes who may use the channels it made (ctx.discord.addRole and the
   * rest): its servers are asked for Manage Roles, and the owner sees that when publishing and adding it.
   */
  roles?: boolean;
  /**
   * It reads, edits, locks, hides, clones and deletes any channel in its servers, and changes anyone's permissions there
   * (ctx.discord.editChannel and the rest): its servers are asked for Manage Channels and Manage Roles, and the owner
   * sees that when publishing and adding it.
   */
  manageChannels?: boolean;
  /**
   * It edits and deletes any role in its servers below the app's own (ctx.discord.editRole, deleteRole), not only those
   * it made: its servers are asked for Manage Roles, and the owner sees that when publishing and adding it.
   */
  manageRoles?: boolean;
  /**
   * Its messages ping @everyone and @here (validate.ts ALLOWED_MENTIONS pings users only), at most
   * MANAGE_LIMITS.everyonePingsPerHour per channel: its servers are asked for Mention Everyone, and the owner sees that
   * when publishing and adding it.
   */
  mentionEveryone?: boolean;
  /**
   * Its app messages ping all roles they mention: those anyone may mention, or any with Mention Everyone.
   * Message.pingRoles is the per-message way and needs no capability; this flag keeps all-role parsing instead.
   * Persona messages use pingRoles only.
   */
  mentionRoles?: boolean;
  /**
   * It moves members between its servers' voice channels and disconnects them (ctx.discord.moveMember): its servers are
   * asked for Move Members (and Connect), and the owner sees that when publishing and adding it.
   */
  moveMembers?: boolean;
  /**
   * It changes people's ranks in Roblox groups (ctx.roblox.setRank) through Open Cloud, with an API key the group's
   * owner saved as one of the bot's secrets: the owner sees that when publishing. Each change counts toward the
   * moderation breaker (src/discord/breaker.ts, kind `ranks`).
   */
  robloxRanks?: boolean;
  /**
   * An ER:LC private server's logs as `erlc` events (src/app/erlc-feed.ts): `secret` names the bot's secret holding the
   * server's key (ERLC_SERVER_KEY by default), `events` the kinds it hears (all by default).
   */
  erlc?: { secret?: string; events?: ErlcEntryType[] };
  /** It runs commands in its ER:LC server (ctx.roblox.erlc().command): the owner sees that when publishing. */
  erlcCommands?: boolean;
  /**
   * It makes and deletes its servers' emojis and stickers (ctx.discord.createEmoji and the rest): its servers are asked
   * for Create Expressions and Manage Expressions, and the owner sees that when publishing and adding it.
   */
  manageExpressions?: boolean;
  /** It pins and unpins messages in its channels (ctx.discord.pin, unpin): its servers are asked for Pin Messages. */
  pins?: boolean;
  /**
   * It makes scheduled events in its servers (their Events tab), and changes and deletes those it made: its servers are
   * asked for Create Events.
   */
  scheduledEvents?: boolean;
  /** It changes and deletes anyone's scheduled events in its servers: its servers are asked for Manage Events. */
  manageEvents?: boolean;
  /** It hears reactions added and removed in its channels and on its messages (the `reaction` handler). */
  reactions?: boolean;
  /**
   * It hears members join and leave its servers (the `member` handler), and lists their members
   * (ctx.discord.listMembers): Discord's Server Members intent, which the shared app has only while Discord allows it
   * (Discord reviews apps by the users they reach); an own app switches it on in its portal.
   */
  members?: boolean;
  /**
   * It reads members' statuses and custom statuses (ctx.discord.getPresence) and hears them change (the `presence`
   * handler): Discord's Presence intent, which an own app switches on in its portal; on the shared app only once
   * Discord grants it (SHARED_PRESENCE). The owner sees that when publishing and adding it.
   */
  presence?: boolean;
  /** It hears members join, leave and move between voice channels in its servers (the `voice` handler). */
  voice?: boolean;
  /** The realtime voice, before the saved Voice setting; a join option overrides it. */
  voiceCharacter?: import("./shared/voices.ts").VoiceCharacter;
  /** It hears its servers boosted (the `boost` handler), from Discord's boost messages. */
  boosts?: boolean;
  /**
   * It joins voice channels (ctx.voice.join): muted, transcribing (what people say comes to its `speech` handler as
   * text), or talking with `speak`. Its servers are asked for Connect, and the owner sees that when publishing and adding it.
   */
  listen?: boolean;
  /**
   * With `listen`: it talks in its calls through a realtime voice model that hears the call and answers aloud as the
   * bot's persona, asking its first agent for anything beyond talk. Its servers are asked for Speak too. Its code can
   * have it say words (ctx.voice.say) or speak up (ctx.voice.prompt).
   */
  speak?: boolean;
  /**
   * With `listen`: it records the calls it is in when its code asks (ctx.voice.record): camel posts in the voice
   * channel's chat when a recording starts and stops, and to people who join while it records. The owner sees it when
   * publishing.
   */
  recordVoice?: boolean;
  /**
   * With `speak`: its code plays audio in its calls (ctx.voice.play: music, sounds, from URLs or files), which the owner
   * sees when publishing it (it is noisy, and only audio the owner has the rights to may be played).
   */
  playAudio?: boolean;
  /**
   * Removed with realtime voice: refused when a version is saved (src/runtime/voice-removed.ts), ignored in a version
   * released before.
   */
  voiceReplies?: "both" | "speak" | "text";
  /**
   * With `listen`: it joins a voice channel by itself when a person enters one in its servers (and leaves once nobody
   * else is there): `true`, or only these voice channels' ids. Off when left out (camel-builder sets it for a bot that
   * talks).
   */
  autoJoin?: boolean | Snowflake[];
  /** With `listen`: names it answers to besides its own (10 at most, 40 characters each): in a group call it answers only turns that name it, or from someone talking with it. */
  wakeWords?: string[];
  /** Removed with realtime voice (as `voiceReplies`). */
  speechEvents?: "all" | "addressed";
  /** Removed with realtime voice (as `voiceReplies`). */
  followUpSeconds?: number;
  /**
   * It reads its servers' audit logs and hears new entries (ctx.discord.fetchAuditLog, the `audit` handler): its servers
   * are asked for View Audit Log, and the owner sees that when publishing and adding it.
   */
  audit?: boolean;
  /**
   * It reads its servers' invites and their uses (ctx.discord.listInvites): its servers are asked for Manage Server
   * (Discord's permission for reading invites), and the owner sees that when publishing and adding it.
   */
  invites?: boolean;
  /**
   * It asks people to authorize its own app (ctx.discord.authorizeLink: Discord's screen, `identify` and `guilds.join`)
   * and adds those who did to its servers (ctx.discord.addToServer; the `authorized` handler): its servers are asked
   * for Create Invite. Own app only, with its client secret and camel's redirect.
   */
  joinServers?: boolean;
  /**
   * The Twitch channels it hears go live and offline (the `twitch` handler; src/app/twitch.ts): their logins (100 at
   * most, with those its code follows), and which events (`online` alone by default). ctx.twitch.follow adds more.
   */
  twitch?: { channels?: string[]; events?: TwitchAction[] };
}

export interface BotAgentConfig {
  instructions: string;
  model?: string;
  thinking?: "off" | "minimal" | "low" | "medium" | "high";
  builtins?: Array<"web" | "code" | "files" | "images">;
  /** Which of the bot's tools it may call; all of them when left out. */
  tools?: string[];
  limits?: {
    maxSeconds?: number;
    maxUsd?: number;
    /** the most tokens of context a model request in this agent's turns keeps; older context is summarized. 20,000 to 1,000,000; default: camel's */
    contextTokens?: number;
  };
}

export interface BotToolSpec {
  name: string;
  description: string;
  /** A JSON Schema for an object. */
  input: Record<string, unknown>;
  timeoutMs?: number;
  cpuMs?: number;
  /** The line a streamed answer shows while it runs, in the bot's language ("🎨 Desenhando…"); else "🛠 <name>". */
  working?: string;
}

/** A server's page command. No options or groups; its event has the name and empty options. */
export interface ServerCommand {
  name: string;
  description: string;
  form?: string;
  ephemeral?: boolean;
}

/** A form: 1-5 fields (text included). */
export interface BotModal {
  /** 1-45 characters. */
  title: string;
  fields: ModalField[];
}

/** A modal field's id (1-40 letters, digits, - or _), its label (45) and an optional description under it (100). */
type ModalFieldBase = { id: string; label: string; description?: string };
/** A choice of a modal's radio group or checkbox group; `default`, chosen to start with. */
export type ModalOption = { label: string; value: string; description?: string; default?: boolean };
/** A choice of a modal's select: also accepts `emoji` (Unicode or `<:name:id>` / `<a:name:id>`). */
export type ModalSelectOption = ModalOption & { emoji?: string };
export type ModalField =
  /** Text: one line (`short`, the default) or several; `value` prefills it. Required by default. */
  | (ModalFieldBase & { type?: "input"; style?: "short" | "paragraph"; required?: boolean; placeholder?: string; min?: number; max?: number; value?: string })
  /** A list to choose from: its values come in `selected`. */
  | (ModalFieldBase & { type: "select"; options: ModalSelectOption[]; placeholder?: string; min?: number; max?: number; required?: boolean })
  /** The server's members, roles, both, or channels: their ids come in `selected`, `resolved` names them. */
  | (ModalFieldBase & { type: "userSelect" | "roleSelect" | "mentionableSelect" | "channelSelect"; placeholder?: string; min?: number; max?: number; required?: boolean; channelTypes?: ChannelKind[] })
  /** Files (1 by default, 10 at most), `fileTypes` as an attachment option's: they come in `files`. */
  | (ModalFieldBase & { type: "file"; min?: number; max?: number; required?: boolean; fileTypes?: string[] })
  /** One of 2-10 choices: it comes in `fields` (absent when none was chosen and it isn't required). */
  | (ModalFieldBase & { type: "radio"; options: ModalOption[]; required?: boolean })
  /** Any of 1-10 choices: they come in `selected`. */
  | (ModalFieldBase & { type: "checkboxes"; options: ModalOption[]; min?: number; max?: number; required?: boolean })
  /** Yes or no: it comes in `checked`. */
  | (ModalFieldBase & { type: "checkbox"; default?: boolean })
  /** Text shown in the form (markdown), not asked. */
  | { type: "text"; content: string };

/** An immutable bot version. */
export interface BotVersion {
  bot: string;
  version: number;
  /**
   * The bot's ES module bundled and compiled once to a script that sets `__bot` to its exports (`bundleBot`), as each
   * event loads it. Its sources, when recorded, are a pinned snapshot of its camelRun project (bot_versions.snapshot).
   */
  script: string;
  /**
   * The script's source map (`bundleBot`, bot_versions.source_map): how an error's place in the script reads as the
   * bot's file and line (src/runtime/source-map.ts). Ours: never given to bot code. Absent on versions made before maps
   * were kept, whose errors keep the script's own lines.
   */
  sourceMap?: string;
  manifest: BotManifest;
  /** Compiled pages; absent on versions released before pages were stored. */
  pages?: import("./shared/pages/tree.ts").PageTree[];
  /**
   * Which of the runtime's handlers its code has (`loadScript`): left out for a version made before they were kept, until
   * its first message works them out (bot_versions.handlers).
   */
  handlers?: HandlerName[];
  createdAt: number;
}

/** What running one event produced. */
export interface EventOutcome {
  ok: boolean;
  error?: string;
  /**
   * "cpu" | "wall" | "memory" | "host" | "code": what ended it, when it failed. A page call may also end "refused":
   * the bot said no with `call.refuse`, `error` is its words, cleaned for anyone to read (refusalWords), and nothing it
   * wrote is kept. That is the bot working as written, not an error of its code.
   */
  reason?: string;
  cpuMs?: number;
  wallMs: number;
  /** A tool or page event's result: what its `run` returned. */
  result?: unknown;
  /** True when native workerd SQL (`BotShardDO` `nativeSql`) committed at least one row/schema write for this event. */
  sqlWrote?: true;
  /** True when native workerd SQL atomically recorded the event's `delivery` key inside `_camel_deliveries`. */
  deliveryRecorded?: true;
  /** True when `BotShardDO` found the event's `delivery` key already recorded inside its write turn lock and skipped execution. */
  alreadyDelivered?: true;
  /** Post-event SQLite database size in bytes reported by `BotShardDO` when native SQL ran. */
  databaseSizeBytes?: number;
  /**
   * It failed, and a host call it made failed on the platform's side (Postgres refused our statement, or a ctx.schedule
   * call could not reach it), whatever the bot's code then did with the error. A failed alarm with it, or with reason
   * "host", is kept and fired again (Schedules.retry).
   */
  platform?: true;
  /** A page method's call id seen before: `result` (or `error`) is what that call returned, and nothing ran now. */
  replayed?: true;
  /**
   * A page call told the bot is busy (reason "page_calls_queued") for its share of the bot's Discord actions: when it
   * has room again (ms, 1,000 to 10,000), its answer's Retry-After. Unset for a full page queue: a second.
   */
  retryAfterMs?: number;
  logs: Array<{ level: "info" | "warn" | "error"; message: string; at: number }>;
}

/** The host's side of ctx.roblox (src/app/roblox-host.ts). Ids are Roblox's; `user` in `linked` is a Discord user. */
export interface RobloxHost {
  user(idOrName: number | string): Promise<RobloxUser | null>;
  users(ids: Array<number | string>): Promise<RobloxUser[]>;
  avatar(user: number | string, options: { type?: AvatarType; size?: number }): Promise<string | null>;
  groups(user: number | string): Promise<RobloxMembership[]>;
  group(group: number | string): Promise<RobloxGroup | null>;
  game(game: number | string, options: { place?: boolean }): Promise<RobloxGame | null>;
  /** The Roblox account `user` (a Discord user: the event's, or a member of a server the bot shares with them) linked. */
  linked(user: Snowflake): Promise<RobloxLink | null>;
  /** camel's link page. */
  linkUrl(): Promise<string>;
  setRank(group: number | string, user: number | string, role: number | string, options: { reason?: string; secret?: string; guild?: Snowflake }): Promise<RankChange>;
  /** An ER:LC private server's state now, its key in the bot's secret `secret` (ERLC_SERVER_KEY when null). */
  erlc(secret: string | null): Promise<ErlcSnapshot>;
  /** Run a command there (the manifest's `erlcCommands`). */
  erlcCommand(secret: string | null, command: string, options: { reason?: string; guild?: Snowflake }): Promise<{ message: string }>;
}
