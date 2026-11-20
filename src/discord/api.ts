/**
 * The slice of the Discord API (v10) the edge uses: constants, limits and the raw payload shapes we read. Only fields
 * we touch are typed; everything else Discord sends is ignored.
 */

import type { ServerTag, Snowflake } from "../types.ts";

export const API_VERSION = 10;
export const DEFAULT_API_BASE = `https://discord.com/api/v${API_VERSION}`;

/** Gateway intents (https://discord.com/developers/docs/events/gateway#gateway-intents). */
export const Intents = {
  GUILDS: 1 << 0,
  /** Privileged: members joining and leaving (GUILD_MEMBER_ADD, _REMOVE), for bots with `members`. */
  GUILD_MEMBERS: 1 << 1,
  GUILD_MESSAGES: 1 << 9,
  /** Bans, and audit log entries (GUILD_AUDIT_LOG_ENTRY_CREATE, where the app has View Audit Log), for bots with `audit`. */
  GUILD_MODERATION: 1 << 2,
  /** Members joining, leaving and moving between voice channels, for bots with `voice`. */
  GUILD_VOICE_STATES: 1 << 7,
  /**
   * Privileged: members' statuses and activities (PRESENCE_UPDATE, GUILD_CREATE's presences), for bots with `presence`.
   * The busiest intent by far: an own app asks for it only while its bot's manifest does (appIntents).
   */
  GUILD_PRESENCES: 1 << 8,
  /** Reactions added and removed on guild messages, for bots with `reactions`. */
  GUILD_MESSAGE_REACTIONS: 1 << 10,
  DIRECT_MESSAGES: 1 << 12,
  /** Privileged: without it, guild message content is empty unless the message mentions the app's user. */
  MESSAGE_CONTENT: 1 << 15,
} as const;

/**
 * GUILDS for install tracking, guild and DM messages, and their content (see PLAN.md, section 3), reactions, voice
 * states and audit log entries (neither privileged). The shared gateway adds GUILD_MEMBERS when the app's flags say
 * Discord allows it (sharedIntents).
 */
export const EDGE_INTENTS = Intents.GUILDS | Intents.GUILD_MESSAGES | Intents.DIRECT_MESSAGES | Intents.MESSAGE_CONTENT | Intents.GUILD_MESSAGE_REACTIONS
  | Intents.GUILD_VOICE_STATES | Intents.GUILD_MODERATION;

/** Bot permissions (https://discord.com/developers/docs/topics/permissions). Bigint: some bits are above 2^31. */
export const Permissions = {
  CREATE_INSTANT_INVITE: 1n << 0n,
  KICK_MEMBERS: 1n << 1n,
  BAN_MEMBERS: 1n << 2n,
  ADMINISTRATOR: 1n << 3n,
  MANAGE_CHANNELS: 1n << 4n,
  MANAGE_GUILD: 1n << 5n,
  ADD_REACTIONS: 1n << 6n,
  VIEW_AUDIT_LOG: 1n << 7n,
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  MANAGE_MESSAGES: 1n << 13n,
  EMBED_LINKS: 1n << 14n,
  ATTACH_FILES: 1n << 15n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  MENTION_EVERYONE: 1n << 17n,
  USE_EXTERNAL_EMOJIS: 1n << 18n,
  CONNECT: 1n << 20n,
  SPEAK: 1n << 21n,
  MOVE_MEMBERS: 1n << 24n,
  CHANGE_NICKNAME: 1n << 26n,
  MANAGE_NICKNAMES: 1n << 27n,
  MANAGE_ROLES: 1n << 28n,
  MANAGE_WEBHOOKS: 1n << 29n,
  MANAGE_GUILD_EXPRESSIONS: 1n << 30n,
  USE_APPLICATION_COMMANDS: 1n << 31n,
  MANAGE_EVENTS: 1n << 33n,
  MANAGE_THREADS: 1n << 34n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
  CREATE_PRIVATE_THREADS: 1n << 36n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
  MODERATE_MEMBERS: 1n << 40n,
  CREATE_GUILD_EXPRESSIONS: 1n << 43n,
  CREATE_EVENTS: 1n << 44n,
  PIN_MESSAGES: 1n << 51n,
} as const;

export const InteractionType = { PING: 1, APPLICATION_COMMAND: 2, MESSAGE_COMPONENT: 3, AUTOCOMPLETE: 4, MODAL_SUBMIT: 5 } as const;

export const ResponseType = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  DEFERRED_UPDATE_MESSAGE: 6,
  /** A component's answer that edits its message. */
  UPDATE_MESSAGE: 7,
  AUTOCOMPLETE_RESULT: 8,
  MODAL: 9,
  /** Open the app's Activity inside Discord. */
  LAUNCH_ACTIVITY: 12,
} as const;

export const OptionType = { SUB_COMMAND: 1, SUB_COMMAND_GROUP: 2, STRING: 3, INTEGER: 4, BOOLEAN: 5, USER: 6, CHANNEL: 7, ROLE: 8, MENTIONABLE: 9, NUMBER: 10, ATTACHMENT: 11 } as const;

export const ComponentType = {
  ACTION_ROW: 1, BUTTON: 2, STRING_SELECT: 3, TEXT_INPUT: 4, SECTION: 9, TEXT_DISPLAY: 10, THUMBNAIL: 11, MEDIA_GALLERY: 12, FILE: 13, SEPARATOR: 14,
  CONTAINER: 17, LABEL: 18,
  /** Filled by Discord with the server's members, roles, both, or channels. */
  USER_SELECT: 5, ROLE_SELECT: 6, MENTIONABLE_SELECT: 7, CHANNEL_SELECT: 8,
  /** Modals only. */
  FILE_UPLOAD: 19, RADIO_GROUP: 21, CHECKBOX_GROUP: 22, CHECKBOX: 23,
} as const;

/** The channel kinds a channel select may offer, as Discord's channel types. */
export const CHANNEL_KINDS = {
  text: [0], voice: [2], category: [4], announcement: [5], thread: [10, 11, 12], stage: [13], forum: [15], media: [16],
} as const satisfies Record<string, readonly number[]>;

/** Channel types that are threads (their messages carry the thread's id, not the channel's). */
export const THREAD_TYPES = new Set([10, 11, 12]);

/**
 * A channel the app can't view, as the gateway sends it (mandatory for every bot from 2026-11-16): only `id`, `type`,
 * `position` and `parent_id` are real; its name is `___hidden___` and its overwrites a lone @everyone deny of View
 * Channel. REST never sends one: GET /guilds/{id}/channels leaves such channels out, and GET /channels/{id} is 403
 * (https://docs.discord.com/developers/resources/channel, CHANNEL_OBFUSCATED).
 */
export const CHANNEL_OBFUSCATED = 1 << 17;
export const HIDDEN_CHANNEL_NAME = "___hidden___";

/** Discord sent this channel obfuscated (by its flag, or, should the flag be missing, by its placeholder name). */
export function isObfuscated(channel: { flags?: number | null; name?: string | null } | null | undefined): boolean {
  return !!channel && ((((channel.flags ?? 0) & CHANNEL_OBFUSCATED) !== 0) || channel.name === HIDDEN_CHANNEL_NAME);
}

export const ButtonStyle = { primary: 1, secondary: 2, success: 3, danger: 4, link: 5 } as const;

/**
 * IS_COMPONENTS_V2: the message is its components only (no content, embeds, stickers or poll; files show only where a
 * component names them), and once set the flag can't be removed: such a message is edited with components only.
 */
export const MessageFlags = { SUPPRESS_EMBEDS: 1 << 2, EPHEMERAL: 1 << 6, IS_COMPONENTS_V2: 1 << 15 } as const;

/** Discord's documented limits that the host validates against before a request is made. */
export const Limits = {
  content: 2000,
  embeds: 10,
  embedTitle: 256,
  embedDescription: 4096,
  embedFields: 25,
  embedFieldName: 256,
  embedFieldValue: 1024,
  embedFooter: 2048,
  /** The sum of every embed's title, description, field names and values and footer text. */
  embedTotal: 6000,
  url: 2048,
  buttonUrl: 512,
  actionRows: 5,
  buttonsPerRow: 5,
  buttonLabel: 80,
  customId: 100,
  selectOptions: 25,
  selectOptionText: 100,
  selectPlaceholder: 150,
  /** A select's min and max values (a member, role or channel select's), and its defaults. */
  selectValues: 25,
  /** A layout message (IS_COMPONENTS_V2): its components, nested ones included, and its text displays' characters. */
  layoutComponents: 40,
  layoutText: 4000,
  sectionTexts: 3,
  galleryItems: 10,
  mediaDescription: 1024,
  /** Chat-input commands per guild, per application. */
  guildCommands: 100,
  /** Subcommands (or options) per command, options per subcommand, choices per option. */
  commandOptions: 25,
  choices: 25,
  commandName: 32,
  commandDescription: 100,
  choiceName: 100,
  choiceValue: 100,
  /** Every name, description and value of a command, its subcommands, options and choices, added up. */
  commandTotal: 8000,
  /** An attachment option's file types. */
  fileTypes: 10,
  /** A manifest's named modals (ours, not Discord's: they ride in every release's manifest). */
  modals: 25,
  modalTitle: 45,
  modalFields: 5,
  modalLabel: 45,
  textInputPlaceholder: 100,
  textInputValue: 4000,
  /** A modal field's description (under its label). */
  modalDescription: 100,
  /** A radio group's options (2 at least), a checkbox group's, and a file upload's files. */
  radioOptions: 10,
  checkboxOptions: 10,
  uploadFiles: 10,
} as const;

/** Discord's epoch, for the time inside a snowflake. */
export const DISCORD_EPOCH = 1420070400000n;

export function snowflakeTime(id: Snowflake): number {
  try {
    return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
  } catch {
    return Date.now();
  }
}

export const SNOWFLAKE = /^\d{15,21}$/;
export const isSnowflake = (v: unknown): v is Snowflake => typeof v === "string" && SNOWFLAKE.test(v);

export interface RawUser {
  id: Snowflake;
  username: string;
  global_name?: string | null;
  avatar?: string | null;
  bot?: boolean;
  /** Their server tag, as their profile shows it: shown only while `identity_enabled`. */
  primary_guild?: { identity_guild_id?: Snowflake | null; identity_enabled?: boolean | null; tag?: string | null; badge?: string | null } | null;
}

export interface RawMember {
  user?: RawUser;
  nick?: string | null;
  /** Their avatar in this server, over their own. */
  avatar?: string | null;
  /** In an interaction: the member's permissions in its channel, overwrites included. */
  permissions?: string;
}

export interface RawMessage {
  mention_everyone?: boolean;
  id: Snowflake;
  channel_id: Snowflake;
  guild_id?: Snowflake;
  author: RawUser;
  member?: RawMember;
  content: string;
  /** 0 a message, 19 a reply; 8-11 Discord's boost messages (server-events.ts). */
  type?: number;
  /** IS_VOICE_MESSAGE (8192) among them: its one attachment is the recording. */
  flags?: number;
  attachments?: RawAttachment[];
  embeds?: RawEmbed[];
  /** Its stickers: `format_type` 1 PNG, 2 APNG, 3 Lottie, 4 GIF. */
  sticker_items?: Array<{ id: Snowflake; name: string; format_type: number }>;
  webhook_id?: Snowflake;
  mentions?: RawUser[];
  mention_roles?: Snowflake[];
  /** What it replies to (type 0, or none), or what it forwards (type 1). */
  message_reference?: { type?: number; message_id?: Snowflake; channel_id?: Snowflake };
  referenced_message?: { id: Snowflake; author?: RawUser } | null;
}

export interface RawEmbed {
  type?: string;
  title?: string;
  description?: string;
  url?: string;
  color?: number;
  timestamp?: string;
  fields?: Array<{ name?: string; value?: string; inline?: boolean }>;
  footer?: { text?: string };
  image?: { url?: string };
  thumbnail?: { url?: string };
  author?: { name?: string; url?: string };
}

export interface RawAttachment {
  id: Snowflake;
  filename: string;
  url: string;
  content_type?: string;
  size: number;
  duration_secs?: number;
}

export interface RawCommandOption {
  name: string;
  type: number;
  value?: string | number | boolean;
  options?: RawCommandOption[];
  /** In an autocomplete interaction: the option being typed. */
  focused?: boolean;
}

export interface RawComponent {
  type: number;
  custom_id?: string;
  /** A text input's text, a radio group's choice (null: none), a checkbox's state. */
  value?: string | boolean | null;
  values?: string[];
  components?: RawComponent[];
  component?: RawComponent;
}

export interface RawInteraction {
  id: Snowflake;
  application_id: Snowflake;
  type: number;
  token: string;
  guild_id?: Snowflake;
  channel_id?: Snowflake;
  channel?: { id: Snowflake; type?: number; parent_id?: Snowflake | null; name?: string };
  member?: RawMember;
  /** The app's own permissions in the channel, overwrites included (absent in DMs). */
  app_permissions?: string;
  user?: RawUser;
  /** The language of the invoking user's Discord app (en-US, pt-BR): on every interaction but a ping. */
  locale?: string;
  /** Where it was run: 0, a server; 1, a DM with the app's bot; 2, another DM or a group DM. */
  context?: number;
  /**
   * The installs that let it run, by integration type: "0" (the server's id, or "0" in a DM with the bot) when the app
   * is installed where it ran; "1" (the user's id) when through their own install of the app.
   */
  authorizing_integration_owners?: Record<string, string>;
  /** A component's message: its components, as Discord has them now (dm-chat.ts takes its button off). */
  message?: { id: Snowflake; author?: RawUser; content?: string; flags?: number; components?: unknown[] };
  data?: {
    id?: Snowflake;
    name?: string;
    type?: number;
    /** A command's: the server it is registered in (a guild command), absent for a global command. */
    guild_id?: Snowflake;
    options?: RawCommandOption[];
    custom_id?: string;
    component_type?: number;
    values?: string[];
    components?: RawComponent[];
    /** What option (and select) values name: an attachment option's file, a user, role or channel, by id. */
    resolved?: RawResolved;
  };
}

/** An interaction's resolved ids: only the fields we read. */
export interface RawResolved {
  attachments?: Record<Snowflake, RawAttachment>;
  users?: Record<Snowflake, RawUser>;
  /** Members of `users` in the guild, without their `user`. */
  members?: Record<Snowflake, Omit<RawMember, "user">>;
  roles?: Record<Snowflake, { id: Snowflake; name: string }>;
  channels?: Record<Snowflake, { id: Snowflake; name?: string; type?: number }>;
}

/** Application command types (https://discord.com/developers/docs/interactions/application-commands). */
export const CommandType = {
  CHAT_INPUT: 1,
  /** An app's Activity entry point, which Discord makes when Activities are switched on; a bulk overwrite must keep it. */
  PRIMARY_ENTRY_POINT: 4,
} as const;

export interface RawApplicationCommand {
  id: Snowflake;
  name: string;
  description: string;
  type?: number;
  options?: RawCommandOptionDef[];
  default_member_permissions?: string | null;
  contexts?: number[] | null;
  integration_types?: number[] | null;
}

export interface RawCommandOptionDef {
  type: number;
  name: string;
  description: string;
  required?: boolean;
  choices?: Array<{ name: string; value: string | number }>;
  options?: RawCommandOptionDef[];
  autocomplete?: boolean;
  /** Attachment options: the file types the picker offers (Discord's groups, or dot-prefixed extensions). */
  file_types?: string[];
  /** Channel options: the channel types the picker offers (Discord's numbers; all when absent). */
  channel_types?: number[];
  /** String options: their length limits. */
  min_length?: number;
  max_length?: number;
}

export function displayName(user: RawUser, member?: RawMember): string {
  return member?.nick || user.global_name || user.username;
}

const CDN = "https://cdn.discordapp.com";

/**
 * Someone's avatar as a PNG on Discord's CDN (256 px; `?size=` takes 16 to 4096, powers of 2): their avatar in the
 * server (`guild`'s) when they set one, else their own, else Discord's default for them. Anyone in the server sees it.
 */
export function avatarUrl(user: Pick<RawUser, "id" | "avatar">, member?: Pick<RawMember, "avatar"> | null, guild?: Snowflake | null): string {
  if (member?.avatar && guild) return `${CDN}/guilds/${guild}/users/${user.id}/avatars/${member.avatar}.png?size=256`;
  if (user.avatar) return `${CDN}/avatars/${user.id}/${user.avatar}.png?size=256`;
  let index = 0;
  try { index = Number((BigInt(user.id) >> 22n) % 6n); } catch { /* not a snowflake: the first */ }
  return `${CDN}/embed/avatars/${index}.png`;
}

/**
 * Someone's server tag (Discord's "primary guild"), as their profile shows it: its text, the server it stands for and
 * its badge (a PNG on Discord's CDN), or undefined when they show none.
 */
export function serverTag(user: Pick<RawUser, "primary_guild">): ServerTag | undefined {
  const tag = user.primary_guild;
  if (!tag?.identity_enabled || !tag.tag || !tag.identity_guild_id) return undefined;
  return { text: tag.tag, guild: tag.identity_guild_id, ...(tag.badge ? { badge: `${CDN}/guild-tag-badges/${tag.identity_guild_id}/${tag.badge}.png?size=64` } : {}) };
}

/** Who did something, as events carry them: their id, name in the server, avatar, and server tag when they show one. */
export function person(user: RawUser, member: RawMember | undefined | null, guild: Snowflake | null | undefined): { id: Snowflake; name: string; avatar: string; serverTag?: ServerTag; bot: boolean } {
  const tag = serverTag(user);
  return { id: user.id, bot: user.bot === true, name: displayName(user, member ?? undefined), avatar: avatarUrl(user, member, guild), ...(tag ? { serverTag: tag } : {}) };
}
