/**
 * Where the edge looks up which bot an event belongs to: bots' names and prefixes, their guild and channel bindings,
 * released manifests and handlers, which bot sent a message, and who people talk to in their DMs with the shared app.
 * The real implementation is in Postgres (pg-directory.ts); the in-memory one here is for tests and local runs. Both use
 * `checkCollision`, so bots in one guild never collide. The app layer changes bots through admin.ts, which also keeps
 * Discord's commands in step.
 */

import { CAMEL_APP_RULES, countRefusal, type CamelRule } from "./camel-app-rules.ts";
import type { ServerCommands } from "./server-commands.ts";
import type { Sql } from "../db.ts";
import type { BotManifest, HandlerName, Snowflake } from "../types.ts";
import { Limits, isSnowflake } from "./api.ts";
import type { BreakerTrip } from "./breaker.ts";
import type { SafetyLimits } from "../shared/safety-limits.ts";
import type { GuildDetails } from "./guilds.ts";
import { BOT_ID } from "./validate.ts";
import type { ChannelVisibility } from "./visibility.ts";

export interface BotProfile {
  /** The id used in events and custom-id namespaces. */
  id: string;
  /** Its top-level slash command in every guild it is bound to (`/mochi …`), and the name messages can address. */
  name: string;
  /** The top-level command's description. */
  description?: string;
  /** An optional message prefix (`m!roll`). */
  prefix?: string;
  /**
   * The bring-your-own Discord app it runs under (apps.ts), or absent for the shared camel app. Set with `setApp`, or
   * by `createBot` for a new bot (which then never is the shared app's); `upsertBot` leaves it as it is. Only shared
   * bots share guilds' commands, names and prefixes, so only they collide.
   */
  app?: Snowflake;
}

export interface GuildBot {
  bot: BotProfile;
  /** Channels whose every message this bot sees. */
  channels: Snowflake[];
  /**
   * It hears every channel of the guild (and their threads) that its app can view, ones made later too (`bind` with
   * ALL_CHANNELS): `channels` is empty then.
   */
  all?: true;
  /**
   * With `all`: the install made it (a voice bot that read no channel), not its owner. It hears no channel's messages,
   * reactions, edits or deletes until its owner picks channels (`hears`); server-wide events and commands as `all`.
   */
  auto?: true;
  /** Its released manifest (null: none): whether it hears reactions and members. */
  manifest: BotManifest | null;
  /**
   * The handlers of the version it runs, when known (left out: no release, or a version made before they were kept),
   * read with it, never copied (bot_versions.handlers): one without `message` hears no messages (messages.ts
   * `hearsMessages`).
   */
  handlers?: HandlerName[];
}

/**
 * A person's DM with the shared app (discord_dm; dm-chat.ts, docs/discord-ui.md "DMs with camelBot"): who they talk to,
 * since when, when they last wrote, each bot's message with its button, and the last message from a bot that chats in
 * DMs other than the one they talk to (for the asks to come).
 */
export interface DmTalk {
  /** A bot's id, or camel-builder (BUILDER). */
  to: string;
  /** Since when, epoch ms. */
  since: number;
  /** Who they talked to before `to`, until `since`: a bot's id, or camel-builder (BUILDER). */
  talkedTo: string;
  /** When they last wrote there, epoch ms (null: not since this was kept). */
  typedAt: number | null;
  /** Bot → its newest DM message, which has its button (Talk to, Back to camel-builder). */
  buttons: Record<string, Snowflake>;
  /** The last message from a bot that chats in DMs other than the one they talk to (`dmFromBot`). */
  lastBot: { bot: string; message: Snowflake; at: number } | null;
  /** The last message from a bot that can't read DMs (`dmCantRead`), until camelBot's note about it (`dmNoted`). */
  cantRead: { bot: string; message: Snowflake; at: number } | null;
  /** The bot their held DMs went to just once at the last "Who's this for?" (dm-asks.ts), or null. */
  picked: string | null;
  /** Whether a "Who's this for?" waits for their pick (dm_held; read with the rest in Postgres, else not known). */
  held?: boolean;
}

/** What `bind` takes for a bot that hears every channel of a guild its app can view (GuildBot.all). */
export const ALL_CHANNELS = "all";

/**
 * A bot's place in one guild: its channels, or every channel (`all`, with no channels; `auto`: the install's,
 * GuildBot.auto; `joined`: its own app's joining the server, `bindJoined`).
 */
export interface Binding {
  channels: Snowflake[];
  all: boolean;
  auto?: boolean;
  /**
   * With `all`: its own app joined the server (someone added the app with its invite link) and it had no channels
   * there, so it went into every one, as most Discord bots do. It hears as `all` does; channels picked replace it.
   */
  joined?: boolean;
}

/**
 * Whether a bot with `binding` hears a message (or a reaction, edit or delete) in `channel` (or a thread of `parent`):
 * one of its channels, or every channel its owner picked; never every channel the install picked (`auto`).
 */
export const hears = (binding: { channels: Snowflake[]; all?: boolean; auto?: boolean } | null, channel: Snowflake, parent: Snowflake | null = null) =>
  !!binding && ((!!binding.all && !binding.auto) || binding.channels.includes(channel) || (parent !== null && binding.channels.includes(parent)));

/**
 * What `bind` takes besides the channels: `auto`, every channel picked by the install, not the owner (GuildBot.auto);
 * `joined`, every channel because its own app joined the server (Binding.joined).
 */
export interface BindOptions {
  auto?: boolean;
  joined?: boolean;
}

/** A bring-your-own app's bot, with the handlers of the version it runs as `GuildBot` has them: what its gateway routes by. */
export interface AppBot extends BotProfile {
  handlers?: HandlerName[];
  /** Its released manifest's, when it takes only messages addressed to it (messages.ts `addressedOnly`). */
  messageEvents?: "addressed";
}

export interface BotDirectory extends CreatedChannels, ModerationActions {
  /** Production guild writers pin one connection and read the desired state inside this lock. */
  withCommandLock?<T>(app: string, guild: string, work: (directory: BotDirectory) => Promise<T>, lane?: "interactive" | "bulk"): Promise<T>;
  serverCommands?: ServerCommands;
  /**
   * Add or change a bot's profile (not its app: a new one starts on the shared app); a shared bot's new name or prefix
   * is checked against every guild it is in. A save racing a delete may add the bot again, but never under an app.
   * `alongside` commits with the profile or not at all: Postgres runs it in the profile's transaction, right after the
   * bot's public-link lock (the order a release takes its locks) and before the profile's checks; the memory directory,
   * which has no database, runs it with null before it saves.
   */
  upsertBot(profile: BotProfile, alongside?: (sql: Sql | null) => Promise<void>): Promise<void>;
  /**
   * Add a new bot, which is in no guild yet: under `profile.app` from the start when it has one (one app serves one
   * bot). Throws `BindingConflict` for an app that serves another bot, or an id that exists.
   */
  createBot(profile: BotProfile): Promise<void>;
  /**
   * Move a bot to a bring-your-own app (one app serves one bot) or back to the shared app (null), where its name and
   * prefix are checked against every guild it is in. Throws `BindingConflict`.
   */
  setApp(bot: string, app: Snowflake | null, owner?: string): Promise<void>;
  /**
   * Take a bot off its bring-your-own app, which is being removed: back on the shared app, in no guild (its bindings
   * were the app's servers, where the shared app may not be). Its profile and manifest stay. Returns the guilds it left.
   */
  leaveApp(bot: string, removing?: { app: Snowflake; owner: string }): Promise<Snowflake[]>;
  /** The bot a bring-your-own app serves, with the handlers of the version it runs. */
  appBot(app: Snowflake): Promise<AppBot | null>;
  /** Forget a bot and its bindings; returns the guilds it was in. */
  removeBot(bot: string): Promise<Snowflake[]>;
  /** The released version's manifest (null: no release). */
  setManifest(bot: string, manifest: BotManifest | null): Promise<void>;
  bot(id: string): Promise<BotProfile | null>;
  /** The shared app's bots bound in a guild (bots under their own app are not among them). */
  guildBots(guild: Snowflake): Promise<GuildBot[]>;
  /** A bot's channels in a guild (empty when it isn't bound there, or hears all of them), whichever app it runs under. */
  channels(bot: string, guild: Snowflake): Promise<Snowflake[]>;
  /** A bot's binding in a guild (null: it isn't bound there), whichever app it runs under. */
  binding(bot: string, guild: Snowflake): Promise<Binding | null>;
  botGuilds(bot: string): Promise<Snowflake[]>;
  publicGuilds(bot: string): Promise<Snowflake[]>;
  /** The guilds where a bot hears every channel (ALL_CHANNELS). */
  allChannelGuilds(bot: string): Promise<Snowflake[]>;
  /** Whether `channel` is one of the bot's channels by name (a guild's every channel, ALL_CHANNELS, isn't asked here: see `allChannelGuilds`). */
  isBoundChannel(bot: string, channel: Snowflake): Promise<boolean>;
  /** A channel's known server, from saved channel details, bindings or channels the bot made; no Discord lookup. */
  channelGuild(bot: string, channel: Snowflake): Promise<Snowflake | null>;
  /** The manifest of the bot's released version, or null when it has none. */
  manifest(bot: string): Promise<BotManifest | null>;
  /**
   * Bind a bot to a guild and channels there (replacing its channels in that guild), or to every channel there
   * (ALL_CHANNELS, which replaces them too). Throws `BindingConflict`.
   */
  bind(bot: string, guild: Snowflake, channels: Snowflake[] | typeof ALL_CHANNELS, options?: BindOptions): Promise<void>;
  unbind(bot: string, guild: Snowflake): Promise<void>;
  /**
   * A bot under its own app whose app joined `guild`: every channel there (Binding.joined), unless it has a binding there
   * already (its owner's picks stay). Returns whether it bound. Not for a bot on the shared app (false).
   */
  bindJoined(bot: string, guild: Snowflake): Promise<boolean>;
  /** Whether this is an other server now, for a target absent from an event's consent snapshot. */
  publicServer?(bot: string, guild: Snowflake): Promise<boolean>;
  /**
   * Which bot sent a message (the shared app has one Discord user, so this is the only way to tell), and its chain
   * depth (1 by default; hear-bots.ts). The host supplies budget origins explicitly; omitted or null means none.
   */
  recordSent(bot: string, channel: Snowflake, message: Snowflake, depth?: number, originGuild?: Snowflake | null): Promise<void>;
  /** The other-server budget origin of a reply to this bot, falling back to its latest message in this DM. */
  sentOrigin(bot: string, channel: Snowflake, message?: Snowflake): Promise<Snowflake | null>;
  sentBy(channel: Snowflake, message: Snowflake): Promise<string | null>;
  /** Which bot sent a message and its chain depth, or null. */
  sent(channel: Snowflake, message: Snowflake): Promise<{ bot: string; depth: number } | null>;
  /** Whether a Discord user or webhook is camel's: a persona's webhook or an own app's bot user (hear-bots.ts). */
  camelSender(id: Snowflake): Promise<boolean>;
  /**
   * Of a guild's `bots` (two or more), the one a bare @mention of the shared app is for: the last of them to send a
   * message in `channels` (a message's channel and a thread's parent), else the first of them added to the guild.
   */
  mentionedBot(guild: Snowflake, channels: Snowflake[], bots: string[]): Promise<string | null>;
  /**
   * Who a person is talking to in their DM with the shared app, and what it keeps (discord_dm; dm-chat.ts). Null: no
   * row yet, so camel-builder.
   */
  dmTalk(user: Snowflake): Promise<DmTalk | null>;
  /**
   * They talk to `to` (a bot, or camel-builder: BUILDER) from now on. Returns who they talked to before, which a change
   * keeps (`DmTalk.talkedTo`).
   */
  switchDm(user: Snowflake, to: string): Promise<string>;
  /** They wrote in their DM just now (anything, a reply too). */
  dmTyped(user: Snowflake): Promise<void>;
  /**
   * The message in their DM that has a bot's button (null: none). With `was`, only while it is that message: a click
   * clears the record of the message it was on, never a newer one's.
   */
  setDmButton(user: Snowflake, bot: string, message: Snowflake | null, was?: Snowflake): Promise<void>;
  /** A bot that chats in DMs messaged them, while they talk to someone else: kept as the last such (`DmTalk.lastBot`). */
  dmFromBot(user: Snowflake, bot: string, message: Snowflake): Promise<void>;
  /** A bot that can't read DMs messaged them: kept as the last such (`DmTalk.cantRead`). */
  dmCantRead(user: Snowflake, bot: string, message: Snowflake): Promise<void>;
  /** camelBot's note about that message is said: forgotten. Whether it was still kept (so the note is said once). */
  dmNoted(user: Snowflake, message: Snowflake): Promise<boolean>;
  /** The bot their held DMs went to just once at a "Who's this for?" (null: none, or anything else). */
  dmPicked(user: Snowflake, bot: string | null): Promise<void>;
  /**
   * In `channel`, a person's DM, as `recordSent` kept it, up to `before` (epoch ms): the newest message a bot (not
   * camel-builder, not camelBot) sent there in the last `withinMs`, its bot and when (null: none), and when camel-builder
   * last sent one there (`builderAt`; null: never, as far as the record goes).
   */
  dmLastSent(channel: Snowflake, withinMs: number, before: number): Promise<{ bot: { bot: string; at: number } | null; builderAt: number | null }>;
  /**
   * Whether a bot chats in DMs now (`dmChat`, docs/discord-ui.md): on the shared app, released, its manifest's `dmChat`
   * (else what migrations/111 carried over), with a message handler (or handlers not known), and not paused.
   */
  dmChats(bot: string): Promise<boolean>;
  /**
   * Install tracking from the gateway (GUILD_CREATE / GUILD_DELETE), and the server's details for the team when an event
   * gives them (GUILD_CREATE, GUILD_UPDATE: guilds.ts); a detail left out keeps what was stored.
   */
  guildInstalled(guild: Snowflake, name: string, details?: GuildDetails): Promise<void>;
  guildRemoved(guild: Snowflake, left?: boolean): Promise<void>;
  /**
   * The shared app's roles in a server, or a role's permissions there, may have changed (from the gateway: a role that
   * now has Change Nickname, its own member's roles, or GUILD_CREATE: `change` null): a name Discord refused there is
   * tried again (server-profiles.ts, retryRefusedName).
   */
  rolesChanged?(guild: Snowflake, change: { role: Snowflake } | { roles: Snowflake[] } | null): Promise<void>;
  /**
   * Which channels an app's gateway sent obfuscated (it can't view them) and which in full (visibility.ts), for the
   * channels bots are added to: `app` null for the shared app.
   */
  channelVisibility?(app: Snowflake | null, seen: ChannelVisibility): Promise<void>;
}

/** A channel, thread or role a bot made (or is making: `channel` null until Discord answers). */
export interface CreatedChannel {
  guild: Snowflake;
  /** A thread's channel, or a channel's category. */
  parent: Snowflake | null;
  /** Scheduled events, emojis and stickers too (`event`, `emoji`, `sticker`): what it made, it may change and delete. */
  kind: "channel" | "thread" | "role" | "emoji" | "sticker" | "event";
  name: string;
  /** Its id (a role's too). */
  channel: Snowflake | null;
  /** When the create was recorded, epoch ms. */
  at: number;
}

/** What bots made in Discord (migrations/034_discord_created.sql, 039): the channels, threads and roles they may manage. */
export interface CreatedChannels {
  /**
   * Record a create under its idempotency key before Discord is asked: null when it is new, else the row a run of the
   * same event recorded (with its channel, or null when that run never heard back).
   */
  startCreate(bot: string, key: string, entry: Omit<CreatedChannel, "channel" | "at">): Promise<CreatedChannel | null>;
  finishCreate(bot: string, key: string, channel: Snowflake): Promise<void>;
  /** Discord refused it: forget the key (while no channel is recorded for it). */
  abortCreate(bot: string, key: string): Promise<void>;
  /** A live channel, thread or role the bot made. */
  createdChannel(bot: string, channel: Snowflake): Promise<CreatedChannel | null>;
  /** Which bot made each of these channels or threads, of those some bot made (live): their messages are its to hear. */
  madeBy(channels: Snowflake[]): Promise<Map<Snowflake, string>>;
  /** The live ones of a kind the bot made in a guild. */
  createdIn(bot: string, guild: Snowflake, kind: CreatedChannel["kind"]): Promise<Snowflake[]>;
  /** Deleted, or found gone. */
  forgetCreated(bot: string, channel: Snowflake): Promise<void>;
}

/** A moderation or role action a bot takes (ban, addRole, …): what the ledger keeps. */
export interface ModerationAction {
  guild: Snowflake;
  camelLimited?: boolean;
  /** The server was an other server when this action began; removal must not move it into the owner's counter. */
  publicServer?: boolean;
  /** The call: "ban", "kick", "addRole", … */
  action: string;
  /** Its user, role or channel. */
  target: Snowflake;
  reason: string | null;
  /** How many things it destroys, for the breaker (breaker.ts): 1 unless said, a bulk delete's messages. */
  n?: number;
}

/** The moderation and role actions bots take (migrations/039_discord_moderation.sql): once per key, and their record. */
export interface ModerationActions {
  recordChoice(bot: string, user: string, at: number): Promise<void>;
  dmRecipient(bot: string, user: string, guild: string | null): Promise<{ owner: boolean; chosen: boolean; serverOwner: boolean }>;
  recordCamelHit(bot: string, rule: CamelRule): Promise<void>;
  /** Reserve an owner DM attempt, at most once per bot and owner in 10 minutes. */
  claimOwnerDm(bot: string, guild: Snowflake, owner: Snowflake): Promise<boolean>;
  /** Record an action under its idempotency key before Discord is asked: null when it is new, else whether a run of the same event finished it. */
  startAction(bot: string, key: string, action: ModerationAction): Promise<{ done: boolean; refused?: CamelRule; dmError?: string } | null>;
  refusedDm(bot: string, key: string, message: string): Promise<void>;
  finishAction(bot: string, key: string): Promise<void>;
  /** Discord refused it: forget the key while it isn't done. */
  abortAction(bot: string, key: string): Promise<void>;
  /**
   * How many things (`n`, summed) a bot's `actions` destroyed in the last `windowMs`, done or under way. Those from
   * before its breaker last lifted don't count again.
   */
  destroyed(bot: string, actions: string[], windowMs: number, guild?: string): Promise<number>;
  /** A bot's breaker (breaker.ts), while it is tripped. */
  breaker(bot: string, guild?: string): Promise<BreakerTrip | null>;
  /** Trip a bot's breaker for `cooloffMs`; one already tripped stays as it is. */
  tripBreaker(bot: string, trip: Omit<BreakerTrip, "until">, cooloffMs: number, guild?: string): Promise<BreakerTrip>;
  /** The safety limits its owner raised for it (src/shared/safety-limits.ts; bot_safety_limits), or null: the defaults. */
  safetyLimits(bot: string): Promise<SafetyLimits | null>;
}

export class BindingConflict extends Error {
  /** For a collision in a guild: its name is taken there, its prefix overlaps another's, or the guild is full. */
  readonly collision: "name" | "prefix" | "full" | undefined;
  constructor(message: string, collision?: "name" | "prefix" | "full") {
    super(message);
    this.name = "BindingConflict";
    this.collision = collision;
  }
}

/** Lowercase, like Discord requires of chat-input command names; ASCII so names are easy to type and to address. */
export const BOT_NAME = /^[a-z0-9_-]{1,32}$/;
export const RESERVED_NAMES = new Set(["camel", "help", "settings"]);
const PREFIX = /^[^\s]{1,10}$/;

export function validateChannels(channels: Snowflake[]): Snowflake[] {
  if (!Array.isArray(channels) || !channels.every(isSnowflake)) throw new BindingConflict("channels must be Discord channel ids");
  if (channels.length > 500) throw new BindingConflict("at most 500 channels per guild");
  return [...new Set(channels)];
}

export function validateProfile(profile: BotProfile): void {
  if (!BOT_ID.test(profile.id)) throw new BindingConflict(`bot id "${profile.id}" must match ${BOT_ID}`);
  if (!BOT_NAME.test(profile.name)) throw new BindingConflict(`bot name "${profile.name}" must be 1-32 lowercase letters, digits, - or _`);
  if (RESERVED_NAMES.has(profile.name)) throw new BindingConflict(`the bot name "${profile.name}" is reserved`);
  if (profile.prefix !== undefined && !PREFIX.test(profile.prefix)) throw new BindingConflict(`the prefix must be 1-10 characters without spaces`);
  if (profile.description !== undefined && (profile.description.length < 1 || profile.description.length > Limits.commandDescription)) {
    throw new BindingConflict(`the description must be 1-${Limits.commandDescription} characters`);
  }
}

/**
 * Whether `candidate` can join a guild whose other bots are `others`: names (its slash command) are unique, prefixes
 * don't overlap (neither is a start of the other, case-insensitively, so a message never matches two prefixes), and the
 * guild stays within Discord's 100 guild commands for the app.
 */
export function checkCollision(others: BotProfile[], candidate: BotProfile): void {
  validateProfile(candidate);
  const rest = others.filter((b) => b.id !== candidate.id);
  if (rest.length + 1 > Limits.guildCommands) throw new BindingConflict(`a server can have at most ${Limits.guildCommands} camel bots`, "full");
  for (const other of rest) {
    if (other.name === candidate.name) throw new BindingConflict(`another bot in this server is already called "${candidate.name}"`, "name");
    if (candidate.prefix && other.prefix) {
      const a = candidate.prefix.toLowerCase();
      const b = other.prefix.toLowerCase();
      if (a.startsWith(b) || b.startsWith(a)) throw new BindingConflict(`the prefix "${candidate.prefix}" overlaps "${other.name}"'s prefix "${other.prefix}"`, "prefix");
    }
  }
}

/** A bounded in-memory directory, for tests and local runs. */
export class MemoryBotDirectory implements BotDirectory {
  readonly #bots = new Map<string, BotProfile>();
  readonly #manifests = new Map<string, BotManifest>();
  /** The handlers of the versions bots run, where known: Postgres reads them from bot_versions; tests set them here. */
  readonly #handlers = new Map<string, HandlerName[]>();
  /** guild → bot → its channels there, or ALL_CHANNELS */
  readonly #bindings = new Map<Snowflake, Map<string, Snowflake[] | typeof ALL_CHANNELS>>();
  /** `${guild}:${bot}` of every-channel bindings the install made (GuildBot.auto). */
  readonly #auto = new Set<string>();
  readonly #joined = new Set<string>();
  readonly #sent = new Map<string, string>();
  /** When each record of `#sent` was made, epoch ms. */
  readonly #sentAt = new Map<string, number>();
  readonly #depths = new Map<string, number>();
  /** Persona webhooks and own apps' bot users (Postgres reads discord_webhooks and discord_apps); tests add them here. */
  readonly camelSenders = new Set<Snowflake>();
  readonly #dm = new Map<Snowflake, DmTalk>();
  /** Bots migrations/111 carried over as chatting in DMs (discord_bots.dm_chat_carried); tests add them here. */
  readonly dmChatCarried = new Set<string>();
  /** Paused bots (Postgres reads app_bots.paused); tests add them here. */
  readonly paused = new Set<string>();
  readonly installed = new Map<Snowflake, string>();
  /** Each server's details, as the events gave them (`guildInstalled`). */
  readonly guildDetails = new Map<Snowflake, GuildDetails>();
  /** bot → key → what it made */
  readonly #created = new Map<string, Map<string, CreatedChannel & { deleted?: true }>>();
  /** bot → key → action taken */
  readonly actions = new Map<string, Map<string, ModerationAction & { done: boolean; at: number }>>();
  /** bot → its breaker's latest trip */
  readonly breakers = new Map<string, BreakerTrip>();
  /** bot → the safety limits its owner raised */
  readonly safety = new Map<string, SafetyLimits>();
  readonly #maxSent: number;

  constructor({ maxSent = 10_000 } = {}) {
    this.#maxSent = maxSent;
  }

  async upsertBot(profile: BotProfile, alongside?: (sql: Sql | null) => Promise<void>): Promise<void> {
    validateProfile(profile);
    const { app: _, ...fields } = profile;
    const app = this.#bots.get(profile.id)?.app;
    if (!app) this.#checkGuilds({ ...fields });
    await alongside?.(null);
    this.#bots.set(profile.id, { ...fields, ...(app ? { app } : {}) });
  }

  async createBot(profile: BotProfile): Promise<void> {
    validateProfile(profile);
    if (this.#bots.has(profile.id)) throw new BindingConflict(`bot ${profile.id} already exists`);
    if (profile.app && [...this.#bots.values()].some((b) => b.app === profile.app)) throw new BindingConflict("that Discord app already serves another bot");
    const { app, ...fields } = profile;
    this.#bots.set(profile.id, { ...fields, ...(app ? { app } : {}) });
  }

  #checkGuilds(profile: BotProfile): void {
    for (const bots of this.#bindings.values()) {
      if (bots.has(profile.id)) checkCollision([...bots.keys()].map((id) => this.#bots.get(id)!).filter((b) => !b.app), profile);
    }
  }

  async setApp(bot: string, app: Snowflake | null): Promise<void> {
    const profile = this.#bots.get(bot);
    if (!profile) throw new BindingConflict(`unknown bot ${bot}`);
    const { app: _, ...fields } = profile;
    if (app && [...this.#bots.values()].some((b) => b.app === app && b.id !== bot)) throw new BindingConflict("that Discord app already serves another bot");
    if (!app) this.#checkGuilds(fields);
    this.#bots.set(bot, { ...fields, ...(app ? { app } : {}) });
  }

  async leaveApp(bot: string): Promise<Snowflake[]> {
    const profile = this.#bots.get(bot);
    if (!profile) throw new BindingConflict(`unknown bot ${bot}`);
    const guilds = await this.botGuilds(bot);
    for (const guild of guilds) await this.unbind(bot, guild);
    const { app: _, ...fields } = profile;
    this.#bots.set(bot, fields);
    return guilds;
  }

  async appBot(app: Snowflake): Promise<AppBot | null> {
    const bot = [...this.#bots.values()].find((b) => b.app === app);
    return bot ? { ...bot, ...this.#handlersOf(bot.id), ...(this.#manifests.get(bot.id)?.messageEvents === "addressed" ? { messageEvents: "addressed" as const } : {}) } : null;
  }

  #handlersOf(bot: string): { handlers?: HandlerName[] } {
    const handlers = this.#handlers.get(bot);
    return handlers ? { handlers: [...handlers] } : {};
  }

  async channels(bot: string, guild: Snowflake): Promise<Snowflake[]> {
    return (await this.binding(bot, guild))?.channels ?? [];
  }

  async binding(bot: string, guild: Snowflake): Promise<Binding | null> {
    const bound = this.#bindings.get(guild)?.get(bot);
    if (bound === undefined) return null;
    if (bound !== ALL_CHANNELS) return { channels: [...bound], all: false };
    return { channels: [], all: true, ...(this.#auto.has(`${guild}:${bot}`) ? { auto: true } : {}), ...(this.#joined.has(`${guild}:${bot}`) ? { joined: true } : {}) };
  }

  async allChannelGuilds(bot: string): Promise<Snowflake[]> {
    return [...this.#bindings].filter(([, bots]) => bots.get(bot) === ALL_CHANNELS).map(([guild]) => guild);
  }

  async removeBot(bot: string): Promise<Snowflake[]> {
    const guilds = await this.botGuilds(bot);
    for (const guild of guilds) await this.unbind(bot, guild);
    this.#bots.delete(bot);
    this.#manifests.delete(bot);
    this.#handlers.delete(bot);
    return guilds;
  }

  async setManifest(bot: string, manifest: BotManifest | null): Promise<void> {
    if (!this.#bots.has(bot)) throw new BindingConflict(`unknown bot ${bot}`);
    if (manifest) this.#manifests.set(bot, manifest);
    else this.#manifests.delete(bot);
  }

  /** The handlers of the version a bot runs (null: not known), as a release (or a first message) leaves them. */
  setHandlers(bot: string, handlers: HandlerName[] | null): void {
    if (handlers) this.#handlers.set(bot, [...handlers]);
    else this.#handlers.delete(bot);
  }

  async bot(id: string) {
    return this.#bots.get(id) ?? null;
  }

  async guildBots(guild: Snowflake): Promise<GuildBot[]> {
    return [...(this.#bindings.get(guild) ?? [])].filter(([id]) => !this.#bots.get(id)!.app).map(([id, channels]) => ({
      bot: this.#bots.get(id)!, channels: channels === ALL_CHANNELS ? [] : [...channels], ...(channels === ALL_CHANNELS ? { all: true as const } : {}),
      ...(channels === ALL_CHANNELS && this.#auto.has(`${guild}:${id}`) ? { auto: true as const } : {}),
      manifest: this.#manifests.get(id) ?? null, ...this.#handlersOf(id),
    }));
  }

  readonly otherServers = new Map<string, Set<string>>();
  async publicGuilds(bot: string): Promise<Snowflake[]> { return [...(this.otherServers.get(bot) ?? [])]; }

  async botGuilds(bot: string): Promise<Snowflake[]> {
    return [...this.#bindings].filter(([, bots]) => bots.has(bot)).map(([guild]) => guild);
  }

  async isBoundChannel(bot: string, channel: Snowflake): Promise<boolean> {
    for (const bots of this.#bindings.values()) {
      const bound = bots.get(bot);
      if (bound !== undefined && bound !== ALL_CHANNELS && bound.includes(channel)) return true;
    }
    return false;
  }

  async channelGuild(bot: string, channel: Snowflake): Promise<Snowflake | null> {
    for (const [guild, bots] of this.#bindings) {
      const bound = bots.get(bot);
      if (bound !== undefined && bound !== ALL_CHANNELS && bound.includes(channel)) return guild;
    }
    const made = await this.createdChannel(bot, channel);
    return made && (made.kind === "channel" || made.kind === "thread") ? made.guild : null;
  }

  async manifest(bot: string) {
    return this.#manifests.get(bot) ?? null;
  }

  async bind(bot: string, guild: Snowflake, channels: Snowflake[] | typeof ALL_CHANNELS, options: BindOptions = {}): Promise<void> {
    const profile = this.#bots.get(bot);
    if (!profile) throw new BindingConflict(`unknown bot ${bot}`);
    const bots = this.#bindings.get(guild) ?? new Map<string, Snowflake[] | typeof ALL_CHANNELS>();
    if (profile.app) validateProfile(profile);
    else checkCollision([...bots.keys()].map((id) => this.#bots.get(id)!).filter((b) => !b.app), profile);
    bots.set(bot, channels === ALL_CHANNELS ? ALL_CHANNELS : validateChannels(channels));
    this.#bindings.set(guild, bots);
    if (channels === ALL_CHANNELS && options.auto) this.#auto.add(`${guild}:${bot}`);
    else this.#auto.delete(`${guild}:${bot}`);
    if (channels === ALL_CHANNELS && options.joined && !options.auto) this.#joined.add(`${guild}:${bot}`);
    else this.#joined.delete(`${guild}:${bot}`);
  }

  async bindJoined(bot: string, guild: Snowflake): Promise<boolean> {
    if (!this.#bots.get(bot)?.app || this.#bindings.get(guild)?.has(bot)) return false;
    await this.bind(bot, guild, ALL_CHANNELS, { joined: true });
    return true;
  }

  async unbind(bot: string, guild: Snowflake): Promise<void> {
    this.#auto.delete(`${guild}:${bot}`);
    this.#joined.delete(`${guild}:${bot}`);
    const bots = this.#bindings.get(guild);
    bots?.delete(bot);
    if (bots?.size === 0) this.#bindings.delete(guild);
  }

  readonly #origins = new Map<string, Snowflake>();

  async recordSent(bot: string, channel: Snowflake, message: Snowflake, depth = 1, originGuild?: Snowflake | null): Promise<void> {
    if (this.#sent.has(`${channel}/${message}`)) return;
    this.#sent.set(`${channel}/${message}`, bot);
    this.#sentAt.set(`${channel}/${message}`, Date.now());
    if (originGuild) this.#origins.set(`${channel}/${message}`, originGuild);
    if (depth !== 1) this.#depths.set(`${channel}/${message}`, depth);
    if (this.#sent.size > this.#maxSent) {
      const oldest = this.#sent.keys().next().value!;
      this.#sent.delete(oldest);
      this.#sentAt.delete(oldest);
      this.#depths.delete(oldest);
      this.#origins.delete(oldest);
    }
  }

  async sentOrigin(bot: string, channel: Snowflake, message?: Snowflake): Promise<Snowflake | null> {
    const reply = message && this.#sent.get(`${channel}/${message}`) === bot ? `${channel}/${message}` : undefined;
    const key = reply ?? [...this.#sent].reverse().find(([key, sender]) => key.startsWith(`${channel}/`) && sender === bot)?.[0];
    return key ? this.#origins.get(key) ?? null : null;
  }

  async sent(channel: Snowflake, message: Snowflake) {
    const bot = this.#sent.get(`${channel}/${message}`);
    return bot === undefined ? null : { bot, depth: this.#depths.get(`${channel}/${message}`) ?? 1 };
  }

  async camelSender(id: Snowflake) {
    return this.camelSenders.has(id);
  }

  async sentBy(channel: Snowflake, message: Snowflake) {
    return this.#sent.get(`${channel}/${message}`) ?? null;
  }

  async mentionedBot(guild: Snowflake, channels: Snowflake[], bots: string[]) {
    const spoke = [...this.#sent].reverse().find(([key, bot]) => bots.includes(bot) && channels.includes(key.split("/")[0]!));
    return spoke?.[1] ?? [...(this.#bindings.get(guild)?.keys() ?? [])].find((bot) => bots.includes(bot)) ?? null;
  }

  /**
   * A person's row, made (talking to camel-builder: "@builder", messages.ts BUILDER) when there is none; the most
   * recently used kept, within `maxSent`.
   */
  #talk(user: Snowflake): DmTalk {
    const talk = this.#dm.get(user) ?? { to: "@builder", since: Date.now(), talkedTo: "@builder", typedAt: null, buttons: {}, lastBot: null, cantRead: null, picked: null };
    this.#dm.delete(user);
    this.#dm.set(user, talk);
    if (this.#dm.size > this.#maxSent) this.#dm.delete(this.#dm.keys().next().value!);
    return talk;
  }

  async dmTalk(user: Snowflake) {
    const talk = this.#dm.get(user);
    return talk ? { ...talk, buttons: { ...talk.buttons }, lastBot: talk.lastBot && { ...talk.lastBot }, cantRead: talk.cantRead && { ...talk.cantRead } } : null;
  }

  async switchDm(user: Snowflake, to: string) {
    const talk = this.#talk(user);
    const was = talk.to;
    if (was !== to) Object.assign(talk, { to, since: Date.now(), talkedTo: was });
    return was;
  }

  async dmTyped(user: Snowflake) {
    this.#talk(user).typedAt = Date.now();
  }

  async setDmButton(user: Snowflake, bot: string, message: Snowflake | null, was?: Snowflake) {
    const talk = this.#talk(user);
    if (was !== undefined && talk.buttons[bot] !== was) return;
    if (message) talk.buttons[bot] = message;
    else delete talk.buttons[bot];
  }

  async dmFromBot(user: Snowflake, bot: string, message: Snowflake) {
    const talk = this.#talk(user);
    if (talk.to !== bot) talk.lastBot = { bot, message, at: Date.now() };
  }

  async dmCantRead(user: Snowflake, bot: string, message: Snowflake) {
    this.#talk(user).cantRead = { bot, message, at: Date.now() };
  }

  async dmNoted(user: Snowflake, message: Snowflake) {
    const talk = this.#dm.get(user);
    if (talk?.cantRead?.message !== message) return false;
    talk.cantRead = null;
    return true;
  }

  async dmPicked(user: Snowflake, bot: string | null) {
    this.#talk(user).picked = bot;
  }

  async dmLastSent(channel: Snowflake, withinMs: number, before: number) {
    const from = Date.now() - withinMs;
    let last: { bot: string; at: number } | null = null, builderAt: number | null = null;
    for (const [key, bot] of [...this.#sent].reverse()) {
      const at = this.#sentAt.get(key) ?? 0;
      if (key.split("/")[0] !== channel || at > before) continue;
      if (!last && at > from && !bot.startsWith("@")) last = { bot, at };
      if (builderAt === null && bot === "@builder") builderAt = at;
      if (last && builderAt !== null) break;
    }
    return { bot: last, builderAt };
  }

  async dmChats(bot: string) {
    const profile = this.#bots.get(bot);
    const manifest = this.#manifests.get(bot);
    const handlers = this.#handlers.get(bot);
    if (!profile || profile.app || !manifest || this.paused.has(bot)) return false;
    return (manifest.dmChat ?? this.dmChatCarried.has(bot)) && (!handlers || handlers.includes("message"));
  }

  async guildInstalled(guild: Snowflake, name: string, details: GuildDetails = {}) {
    this.installed.set(guild, name);
    const kept = { ...this.guildDetails.get(guild) };
    for (const [key, value] of Object.entries(details)) if (value !== undefined) (kept as Record<string, unknown>)[key] = value;
    this.guildDetails.set(guild, kept);
  }

  async startCreate(bot: string, key: string, entry: Omit<CreatedChannel, "channel" | "at">) {
    const rows = this.#created.get(bot) ?? new Map();
    this.#created.set(bot, rows);
    const prior = rows.get(key);
    if (prior) return { ...prior };
    rows.set(key, { ...entry, channel: null, at: Date.now() });
    return null;
  }

  async finishCreate(bot: string, key: string, channel: Snowflake) {
    const row = this.#created.get(bot)?.get(key);
    if (row) row.channel = channel;
  }

  async abortCreate(bot: string, key: string) {
    if (this.#created.get(bot)?.get(key)?.channel === null) this.#created.get(bot)!.delete(key);
  }

  async createdChannel(bot: string, channel: Snowflake) {
    for (const row of this.#created.get(bot)?.values() ?? []) if (row.channel === channel && !row.deleted) { const { deleted: _, ...found } = row; return found; }
    return null;
  }

  async madeBy(channels: Snowflake[]) {
    const found = new Map<Snowflake, string>();
    for (const [bot, rows] of this.#created) {
      for (const row of rows.values()) if (row.channel && channels.includes(row.channel) && (row.kind === "channel" || row.kind === "thread") && !row.deleted) found.set(row.channel, bot);
    }
    return found;
  }

  async createdIn(bot: string, guild: Snowflake, kind: CreatedChannel["kind"]) {
    return [...(this.#created.get(bot)?.values() ?? [])].filter(row => row.guild === guild && row.kind === kind && row.channel && !row.deleted).map(row => row.channel!);
  }

  async forgetCreated(bot: string, channel: Snowflake) {
    for (const row of this.#created.get(bot)?.values() ?? []) if (row.channel === channel) row.deleted = true;
  }

  async guildRemoved(guild: Snowflake) {
    this.installed.delete(guild);
  }

  readonly owners = new Map<string, string>();
  readonly choices = new Map<string, number>();

  async recordChoice(bot: string, user: string, at: number) {
    this.choices.set(bot + ":" + user, Math.max(at, this.choices.get(bot + ":" + user) ?? 0));
  }

  async dmRecipient(bot: string, user: string, guild: string | null) {
    return { owner: this.owners.get(bot) === user, serverOwner: guild !== null && this.guildDetails.get(guild)?.ownerId === user,
      chosen: (this.choices.get(bot + ":" + user) ?? 0) > Date.now() - CAMEL_APP_RULES.dmUsedWithinDays * 86_400_000 };
  }

  async recordCamelHit(_bot: string, _rule: CamelRule) {}

  async startAction(bot: string, key: string, action: ModerationAction) {
    const rows = this.actions.get(bot) ?? new Map();
    this.actions.set(bot, rows);
    const prior = rows.get(key);
    if (prior) return { done: prior.done, ...(prior.action === "dmRefused" ? { dmError: prior.reason! } : {}) };
    rows.set(key, { ...action, publicServer: action.publicServer ?? this.otherServers.get(bot)?.has(action.guild) ?? false, done: false, at: Date.now() });
    if (action.camelLimited) {
      const since = Date.now();
      const dm = action.action === "dm";
      const counted = [...rows.values()].filter(a => a.camelLimited && (a.action === "dm") === dm && a.at > since - 86_400_000);
      let all = 0, ownerDay = 0, ownerHour = 0;
      const owner = this.owners.get(bot);
      if (dm) for (const [id, actions] of this.actions) {
        for (const a of actions.values()) {
          if (!a.camelLimited || a.action !== "dm" || a.at <= since - 86_400_000) continue;
          const recent = a.at > since - 3_600_000;
          if (recent) all++;
          if (owner && this.owners.get(id) === owner) {
            ownerDay++;
            if (recent) ownerHour++;
          }
        }
      }
      const refused = countRefusal(action.action, counted.filter(a => a.at > since - 3_600_000).length, counted.length, all, ownerHour, ownerDay);
      if (refused) {
        rows.delete(key);
        return { done: false, refused };
      }
    }
    return null;
  }

  async claimOwnerDm(bot: string, guild: Snowflake, owner: Snowflake): Promise<boolean> {
    const key = `owner-dm:${owner}`;
    const rows = this.actions.get(bot) ?? new Map();
    this.actions.set(bot, rows);
    if ((rows.get(key)?.at ?? 0) > Date.now() - 600_000) return false;
    rows.set(key, { guild, action: "ownerDmCooldown", target: owner, reason: null, n: 0, done: true, at: Date.now() });
    return true;
  }

  async refusedDm(bot: string, key: string, message: string) {
    const row = this.actions.get(bot)?.get(key);
    if (row && !row.done) Object.assign(row, { action: "dmRefused", reason: message, camelLimited: false, done: true });
  }

  async finishAction(bot: string, key: string) {
    const row = this.actions.get(bot)?.get(key);
    if (row) row.done = true;
  }

  async abortAction(bot: string, key: string) {
    if (this.actions.get(bot)?.get(key)?.done === false) this.actions.get(bot)!.delete(key);
  }

  async destroyed(bot: string, actions: string[], windowMs: number, guild?: string) {
    const lifted = this.breakers.get(guild ? `${bot}:${guild}` : bot)?.until.getTime() ?? 0;
    const since = Math.max(Date.now() - windowMs, lifted <= Date.now() ? lifted : 0);
    return [...(this.actions.get(bot)?.values() ?? [])].filter(row => actions.includes(row.action) && row.at > since && (guild ? row.guild === guild && row.publicServer : !row.publicServer)).reduce((sum, row) => sum + (row.n ?? 1), 0);
  }

  async breaker(bot: string, guild?: string) {
    const trip = this.breakers.get(guild ? `${bot}:${guild}` : bot);
    return trip && trip.until.getTime() > Date.now() ? trip : null;
  }

  async tripBreaker(bot: string, trip: Omit<BreakerTrip, "until">, cooloffMs: number, guild?: string) {
    const open = await this.breaker(bot, guild);
    if (open) return open;
    const tripped = { ...trip, ...(guild ? { scope: guild } : {}), until: new Date(Date.now() + cooloffMs) };
    this.breakers.set(guild ? `${bot}:${guild}` : bot, tripped);
    return tripped;
  }

  async safetyLimits(bot: string) {
    return this.safety.get(bot) ?? null;
  }
}
